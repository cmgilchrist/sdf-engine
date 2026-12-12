// World layer GLSL generator (chase-engine system 1): N moving SDF objects over an optional terrain, one raymarched field.
//
// Used through src/world.js (createWorld), which calls worldGlsl() and exposes the result as world.glsl / world.glslHead.
// Generated GLSL (GLSL ES 3.00, for vendor/implicitjs scene models):
//   world.glslHead (optional, put BEFORE the object functions when they need the helpers or terrainSDF):
//     the terrain GLSL (terrain.glsl, if a terrain was given), TERRAIN_MAT_ID, worldQuatRot / worldQuatInvRot,
//     worldToLocal(i, p), WORLD_OBJ_<id> index defines. Guarded, so world.glsl may repeat it safely.
//   world.glsl (put AFTER the object functions):
//     float worldMap(vec3 p, out float matId)   terrain min objects (each: bound early-out, inverse transform, fn, * scale)
//     vec2  worldMapV(vec3 p)                    (dist, matId): `vec2 map(vec3 p) { return worldMapV(p); }`
//     float worldMapShadow(vec3 p)               only when an object has shadowFn (conservative float proxy, for mapShadow())
//     void  worldSceneRay(ro, rd, tmin, tmax, kind)   per-ray bound-sphere ranges (per-ray culling)
//     plus the engine's per-ray hook calling worldSceneRay, unless `#define WORLD_NO_SCENE_RAY` precedes world.glsl or the
//     world was created with { sceneRay: false } (the engine detects the hook by text, so { sceneRay: false } is the way to
//     build a model without any per-ray hook at all).
// The per-object uniforms (objPosScale / objQuat / objBound [N] vec4, objCount int) are declared by the engine from
// world.uniforms (merged into model.scene.uniforms); this GLSL does not redeclare them.
//
// Correctness (every value is a lower bound of the true distance, so sphere tracing never oversteps):
//   * Euclidean early-out: outside the object's world bound sphere by more than a margin m, the sphere distance is used
//     instead of the object (the object lies inside the sphere). m keeps the bound from ever being a hit or a normal
//     tap value (m >= 4 px footprint, > hit eps and normal tap offsets); AO taps use m >= 1.4 aoRadius; shadow rays
//     without the per-ray hook m >= WORLD_SHADOW_ANGLE_NOHOOK * gRayS (see worldSkip on the soft-shadow estimator).
//   * Per-ray culling (after worldSceneRay): primary (gPass 0), shadow and bounce rays (gPass 2) and the AO ray
//     (gPass 3 after a kind-3 ray) skip objects whose inflated ray/sphere range does not contain gRayS: behind / missed
//     -> no contribution (the ray cannot reach it); ahead -> the distance along the ray to the true sphere entry
//     (a lower bound of the ray's hit distance, larger than the Euclidean bound, so grazing rays do not crawl).
//     Shadow-ray ranges are inflated by WORLD_SHADOW_ANGLE (seen from the ray origin) and are evaluated exactly inside,
//     so penumbrae are exact up to that angle (the sun disc default is ~0.04 rad).
//     Normal taps (gPass 1) and AO taps (gPass 3 after the primary ray) are point queries: Euclidean early-out only.
//   * Objects use rigid transforms + uniform scale: d_world = scale * fn(R^-1 (p - pos) / scale).

const ident = (s) => String(s).replace(/[^A-Za-z0-9_]/g, '_');

/**
 * @param {{ maxObjects: number, objects: { id: string, fn: string, shadowFn?: string, cut?: boolean }[], terrainGlsl?: string|null,
 *           sceneRay?: boolean, shadowEnd?: boolean }} o
 * @returns {{ head: string, body: string }}
 */
export function worldGlsl({ maxObjects, objects, terrainGlsl = null, sceneRay = true, shadowEnd = false }) {
  const N = maxObjects;
  const hasTerrain = !!terrainGlsl;
  const anyShadowFn = objects.some((ob) => ob.shadowFn);

  const head = /* glsl */ `
// ---------------------------------------------------------------- world layer: head (src/world.glsl.js)
#ifndef WORLD_HEAD_DONE
#define WORLD_HEAD_DONE 1
#ifndef TERRAIN_MAT_ID
#define TERRAIN_MAT_ID 0.0
#endif
#define WORLD_N ${N}
${objects.map((ob, i) => `#define WORLD_OBJ_${ident(ob.id)} ${i}`).join('\n')}
${hasTerrain ? `// ---- terrain\n${terrainGlsl}\n#define WORLD_HAS_TERRAIN 1` : '// (no terrain)'}
// rotate v by the unit quaternion q (x, y, z, w) / by its inverse
vec3 worldQuatRot(vec4 q, vec3 v) { vec3 t = 2.0 * cross(q.xyz, v); return v + q.w * t + cross(q.xyz, t); }
vec3 worldQuatInvRot(vec4 q, vec3 v) { vec3 t = 2.0 * cross(-q.xyz, v); return v + q.w * t + cross(-q.xyz, t); }
// world point -> object i's local frame (metres of the unscaled object)
vec3 worldToLocal(int i, vec3 p) { vec4 ps = objPosScale[i]; return worldQuatInvRot(objQuat[i], p - ps.xyz) / ps.w; }
vec3 worldDirToLocal(int i, vec3 d) { return worldQuatInvRot(objQuat[i], d); }
#endif
`;

  // one straight-line block per object (each object is its own function: no loop, no dynamic dispatch)
  const objBlock = (ob, i, shadow) => {
    // cut objects also get the distance the world holds so far (local units): see createWorld, objects[].cut
    const cut = ob.cut ? `, d / objPosScale[${i}].w` : '';
    const call = shadow
      ? (ob.shadowFn ? `${ob.shadowFn}(worldToLocal(${i}, p)${cut})` : `${ob.fn}(worldToLocal(${i}, p)${cut}).x`)
      : `${ob.fn}(worldToLocal(${i}, p)${cut})`;
    return shadow
      ? `  { float s = worldSkip(${i}, p); if (s < 0.0) s = ${call} * objPosScale[${i}].w; d = min(d, s); }   // ${ob.id}`
      : `  { float s = worldSkip(${i}, p);   // ${ob.id}
    if (s < 0.0) { vec2 h = ${call}; s = h.x * objPosScale[${i}].w; if (s < d) { d = s; matId = h.y; } }
    else d = min(d, s); }`;
  };

  const body = /* glsl */ `${head}
// ---------------------------------------------------------------- world layer: worldMap + per-ray culling (src/world.glsl.js)
#ifndef WORLD_SHADOW_ANGLE
#define WORLD_SHADOW_ANGLE 0.1    // rad: shadow rays evaluate objects exactly within this angle of their bound sphere
#endif
#ifndef WORLD_SHADOW_ANGLE_NOHOOK
#define WORLD_SHADOW_ANGLE_NOHOOK 0.5   // same, without the per-ray hook (sphere distance used beyond it; slower)
#endif
#ifndef WORLD_BOUND_MARGIN
#define WORLD_BOUND_MARGIN 0.05   // fraction of the bound radius: the early-out sphere is never a surface
#endif
#ifndef WORLD_CULL_PRIMARY
#define WORLD_CULL_PRIMARY 1      // 0: primary / bounce / AO rays ignore the per-ray ranges (Euclidean early-out only)
#endif
#ifndef WORLD_CULL_SHADOW
#define WORLD_CULL_SHADOW 1       // 0: shadow rays ignore the per-ray ranges (Euclidean early-out, NOHOOK margin)
#endif
#define WORLD_FAR 1e5
vec3 gWorldRange[WORLD_N];   // per object, current ray: (t entry, t exit, inflation) of the inflated bound sphere
int gWorldKind = -1;         // kind of the last ray started (-1: no per-ray hook ran -> Euclidean early-out only)
${shadowEnd ? `float gWorldShEnd = -1e9;  // shadow ray started last: exit t of the last object range (worldShadowEnd)
float gWorldShRo = 0.0;     // its origin height and (rd.y, |rd.xz|, |rd|)
vec3 gWorldShRd = vec3(0.0, 1.0, 1.0);\n` : ''}
// Ray / bound-sphere ranges for the ray that starts now (kind 0 primary, 1 bounce, 2 shadow, 3 AO ray).
// The sphere is inflated by a margin (radius fraction + 8 px footprint) and, for shadow rays, by WORLD_SHADOW_ANGLE
// as seen from the ray origin, so rays that miss it keep a clearance outside any penumbra.
void worldSceneRay(vec3 ro, vec3 rd, float tmin, float tmax, int kind) {
  gWorldKind = kind;
${shadowEnd ? '  gWorldShEnd = -1e9;\n' : ''}  float camOff = length(ro - uCamPos);
  float ia = 1.0 / max(dot(rd, rd), 1e-12);
  for (int i = ENGINE_ZERO; i < WORLD_N; i++) {
    vec4 bs = objBound[i];
    vec3 r = vec3(1e9, -1e9, 0.0);
    if (bs.w > 0.0) {
      vec3 oc = ro - bs.xyz;
      float dc = length(oc);
      float infl = WORLD_BOUND_MARGIN * bs.w + (dc + camOff) * gPixel * 8.0;
      if (kind == 2) infl += WORLD_SHADOW_ANGLE * dc;
      float R = bs.w + infl;
      float b = dot(oc, rd) * ia, c = (dot(oc, oc) - R * R) * ia;
      float disc = b * b - c;
      if (disc >= 0.0) { float sq = sqrt(disc); r = vec3(-b - sq, -b + sq, infl); }
    }
    gWorldRange[i] = r;
${shadowEnd ? '    if (kind == 2) gWorldShEnd = max(gWorldShEnd, r.y);\n' : ''}  }
${shadowEnd ? `  gWorldShRo = ro.y; gWorldShRd = vec3(rd.y, length(rd.xz), length(rd));\n` : ''}}
${shadowEnd ? `// The engine's optional shadow-ray end (render/shader.js, sceneShadowEnd): a model opts in with
//   float sceneShadowEnd(float ang) { return worldShadowEnd(ang); }
// when its map() / mapShadow() is the world alone. Past the returned t (along the shadow ray started last):
//   * objects: t is past the exit of every inflated bound-sphere range, where worldSkip() returns WORLD_FAR for each of
//     them (same test, same numbers: gRayS > r.y), so no object is in the field any more;
//   * terrain: f = terrainSDF >= y - maxHeight, and y only rises (rd.y > 0). The estimator's angle for a sample h after a
//     sample ph is >= h * c / t, c = sqrt(1 - (g / 2)^2), g = h / ph <= 1 + q, q = the most f can grow per metre of ray
//     (max of rd.y for the plane term and k (rd.y + s |rd.xz|) for the height term, s = the slope bound, k = terrainK();
//     steps are <= ph). t is where (y - maxHeight) c / t reaches ang; it stays above it from there on.
// So every later sample has an angle >= ang. Valid for ang <= WORLD_SHADOW_ANGLE only (the ranges are inflated by that
// angle; above it 1e20 = no early end), and 1e20 without the per-ray ranges or when the ray does not clear the terrain.
// Not covered: the one sample whose previous sample was still an object's value (g is then not bounded by q).
float worldShadowEnd(float ang) {
  if (gWorldKind != 2 || WORLD_CULL_SHADOW == 0 || ang > WORLD_SHADOW_ANGLE) return 1e20;
  float tE = gWorldShEnd;
#ifdef WORLD_HAS_TERRAIN
  float sl = terrainSlope(), q = max(gWorldShRd.x, (gWorldShRd.x + sl * gWorldShRd.y) * terrainK()) / max(gWorldShRd.z, 1e-6);
  float g = 0.5 * (1.0 + clamp(q, 0.0, 1.0));
  float den = gWorldShRd.x - ang * gWorldShRd.z * inversesqrt(max(1.0 - g * g, 1e-6));
  if (den <= 1e-4) return 1e20;
  tE = max(tE, (terrainRange().y - gWorldShRo) / den);
#endif
  return tE;
}` : ''}
${sceneRay ? `#ifndef WORLD_NO_SCENE_RAY
void sceneRay(vec3 ro, vec3 rd, float tmin, float tmax, int kind) { worldSceneRay(ro, rd, tmin, tmax, kind); }
#endif` : '// (world created with sceneRay: false: no per-ray hook emitted)'}

// < 0: evaluate object i exactly at p. Otherwise a lower bound to use instead (WORLD_FAR: no contribution).
// Shadow rays never see a bound-sphere value inside their range: the engine's soft-shadow estimator (Quilez 2018,
// y = h^2 / 2ph) reads a field that drops (exact -> sphere distance) and then grows as a near-zero clearance, which
// prints dark patches; so: ahead -> along-ray distance (decreasing), in range -> exact (sphere distance allowed only before
// the closest approach, where the field rises into the exact region), behind / missed -> dropped.
float worldSkip(int i, vec3 p) {
  vec4 bs = objBound[i];
  if (bs.w <= 0.0) return WORLD_FAR;   // object off
  float dS = length(p - bs.xyz) - bs.w;
  bool shadowRay = gPass == 2 && gWorldKind != 1;   // shadow ray (or a bounce ray when no per-ray hook ran)
  bool useRange = gWorldKind >= 0 && (gPass == 0 || gPass == 2 || (gPass == 3 && gWorldKind == 3));
  if (shadowRay) useRange = useRange && WORLD_CULL_SHADOW != 0; else useRange = useRange && WORLD_CULL_PRIMARY != 0;
  if (useRange) {
    vec3 r = gWorldRange[i];
    if (gRayS > r.y) return WORLD_FAR;   // behind / missed: this ray never reaches the object
    float ahead = r.x - gRayS + r.z;     // <= along-ray distance to the true bound sphere
    // the primary march multiplies steps by uRelax (over-relaxation); an exact along-ray distance would then land past
    // the entry, where the overshoot test cannot see it (grazing rays skipped thin objects / crests): pre-divide it
    if (gPass == 0) ahead /= max(uRelax, 1.0);
    if (gRayS < r.x) return shadowRay ? ahead : max(dS, ahead);
    // shadow ray in range: the sphere distance only on the approach half (the field then rises into the exact
    // region: estimator-safe), with an angular margin; exact from the closest approach on (no drop-then-grow)
    if (shadowRay) return gRayS < 0.5 * (r.x + r.y) && dS > max(WORLD_BOUND_MARGIN * bs.w + gRayT * gPixel * 4.0, WORLD_SHADOW_ANGLE * gRayS) ? dS : -1.0;
  }
  float m = WORLD_BOUND_MARGIN * bs.w + gRayT * gPixel * 4.0;
  if (gPass == 3) m = max(m, uAoRadius * 1.4);
  else if (shadowRay) m = max(m, WORLD_SHADOW_ANGLE_NOHOOK * gRayS);   // (no hook, or WORLD_CULL_SHADOW 0)
  return dS > m ? dS : -1.0;
}

float worldMap(vec3 p, out float matId) {
#ifdef WORLD_HAS_TERRAIN
  float d = terrainSDF(p);
  matId = TERRAIN_MAT_ID;
#else
  float d = WORLD_FAR;
  matId = -1.0;
#endif
${objects.map((ob, i) => objBlock(ob, i, false)).join('\n')}
  return d;
}
vec2 worldMapV(vec3 p) { float id; float d = worldMap(p, id); return vec2(d, id); }
${anyShadowFn ? `// conservative proxy (shadowFn where given, else the object's distance): for a model's shadow proxy hook
float worldMapShadow(vec3 p) {
#ifdef WORLD_HAS_TERRAIN
  float d = terrainSDF(p);
#else
  float d = WORLD_FAR;
#endif
${objects.map((ob, i) => objBlock(ob, i, true)).join('\n')}
  return d;
}` : ''}
`;
  return { head, body };
}
