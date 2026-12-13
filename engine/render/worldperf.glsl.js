// World-layer performance helpers (the world "performance" system). Reusable by any world scene built with
// engine/scene/world.js + engine/terrain/terrain.js. Everything stays SDF; every value handed to the sphere tracer is a lower bound of the true
// distance (along the current ray for the per-ray terms), so nothing oversteps.
//
// Usage (model GLSL order):
//   world.glslHead                       terrain + world helpers (C)
//   WORLDPERF_HELPERS                    worldFootprint(), shadow-proxy primitives (objects may use them)
//   <object functions>                   vec2 objFn(vec3 pLocal), optional float objShadow(vec3 pLocal)
//   worldPerfGlsl({ terrain: true })     per-ray terrain march + the engine's sceneRay hook (defines WORLD_NO_SCENE_RAY)
//   world.glsl                           worldMap / worldSceneRay (C)
//   vec2 map(vec3 p) { return worldMapV(p); }
//
// 1. Per-ray terrain march (terrain scenes). The engine calls sceneRay() once at the start of every ray. For primary and
//    bounce rays (and shadow rays) we march the heightfield ALONE there: g(t) = y(t) - h(xz(t)) falls at most
//    (s |rd.xz| - rd.y) per metre of ray, s = the terrain's measured slope bound (terrainSlope()), so t += g / (s |rd.xz| - rd.y) never steps past the surface (bounded by
//    the terrain's height slab and tmax). That loop costs one height fetch per step and no objects, instead of a full
//    worldMap() per engine step. worldMap's terrain term on that ray is then the distance ALONG the ray to the hit
//    (gWpTerT - gRayS, like the world's sphere "ahead" ranges), and the exact terrainSDF() within a few pixels of the hit,
//    for normals, AO taps, the AO ray and shadow rays.
// 2. worldFootprint(i): metres of object i's LOCAL frame per pixel at the point being evaluated (gRayT * gPixel / scale):
//    objects fade / skip sub-pixel detail by it (distance LOD that follows the object's scale and the camera).
// 3. Shadow-proxy primitives for shadowFn's: smooth, cheap, ~1-Lipschitz (wpCapsule, wpEllipsoid).

export const WORLDPERF_HELPERS = /* glsl */ `
// ---------------------------------------------------------------- world perf helpers (engine/render/worldperf.glsl.js)
#ifndef WORLDPERF_HELPERS_DONE
#define WORLDPERF_HELPERS_DONE 1
// local metres per pixel at the point being evaluated, for object i (distance / footprint LOD)
float worldFootprint(int i) { return max(gRayT, 0.0) * gPixel / max(abs(objPosScale[i].w), 1e-6); }
// 1 while a detail of size a..b (local metres) is resolved, fading to 0 as the footprint passes it (no popping);
// 0 on shadow / AO / bounce rays when shadowDrop
float worldFade(int i, float a, float b, bool shadowDrop) {
  if (shadowDrop && gPass >= 2) return 0.0;
  float f = worldFootprint(i);
  return 1.0 - smoothstep(a, b, f);
}
// shadow-proxy primitives (exact or bound-type SDFs)
float wpCapsule(vec3 p, vec3 a, vec3 b, float r) {
  vec3 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-12), 0.0, 1.0);
  return length(pa - ba * h) - r;
}
float wpEllipsoid(vec3 p, vec3 r) {   // Quilez bound (underestimates; never oversteps)
  float k0 = length(p / r), k1 = length(p / (r * r));
  return k0 * (k0 - 1.0) / max(k1, 1e-9);
}
#endif
`;

/**
 * Per-ray terrain march + sceneRay hook. Place after the object functions, before world.glsl.
 * @param {{ terrain?: boolean, toggle?: string|null, budget?: number, nearPx?: number }} o
 *   toggle: name of a float uniform/param; < 0.5 turns the per-ray terrain march off at run time (A/B probes)
 *   extraSceneRay: name of an object's own per-ray hook (same signature) to call too (e.g. an embedded model's sceneRay renamed)
 */
export function worldPerfGlsl({ terrain = true, toggle = null, budget = 160, nearPx = 6, extraSceneRay = null } = {}) {
  const on = toggle ? `(${toggle} > 0.5)` : 'true';
  return /* glsl */ `
// ---------------------------------------------------------------- world perf: per-ray terrain march (engine/render/worldperf.glsl.js)
#define WORLD_NO_SCENE_RAY 1
void worldSceneRay(vec3 ro, vec3 rd, float tmin, float tmax, int kind);   // world.glsl (after the objects)
int   gWpKind = -1;          // kind of the ray started last (-1: none yet)
float gWpTerT = -1.0;        // primary / bounce ray: t of the terrain hit (1e9 = never); < 0 = not computed
// gWpTerClear and minClear (below) feed nothing in the current models. They stay on purpose: removing them made the
// draft and creature scenes 30-50 % slower on an NVIDIA RTX PRO 4000 Blackwell Laptop GPU under ANGLE Vulkan (driver code generation), at identical pixels.
bool  gWpTerClear = false;   // shadow ray: clears the terrain by more than the penumbra angle
${terrain ? `
// the terrain's Lipschitz slope bound: the measured one (engine/terrain/terrain.glsl.js) covers the rows with displacement; everywhere else the
// ground is the bare base, bounded analytically (TERRAIN_BASE_SLOPE), so the max of the two holds over the whole ray
float wpTerrainSlope() { return max(max(terrainSlope(), TERRAIN_BASE_SLOPE), 1e-3); }
// First t in [tmin, tmax] where the ray reaches the heightfield (1e9: never). Conservative: never steps past a crossing.
// minClear (out): min over the march of (vertical clearance * TERRAIN_K) / t (the shadow penumbra measure); 1e9 if unknown.
float wpTerrainRayHit(vec3 ro, vec3 rd, float tmin, float tmax, out float minClear) {
  minClear = 1e9;
  vec2 r = terrainRange();
  float t0 = tmin, t1 = tmax;
  if (abs(rd.y) > 1e-7) {
    float ta = (r.x - ro.y) / rd.y, tb = (r.y - ro.y) / rd.y;
    t0 = max(t0, min(ta, tb)); t1 = min(t1, max(ta, tb));
  } else if (ro.y > r.y) return 1e9;
  if (ro.y < r.x) return tmin;               // starts below every height: under the terrain
  if (t0 > t1) return 1e9;                   // never inside the height slab
  float sl = wpTerrainSlope(), kS = inversesqrt(1.0 + sl * sl);
  float den = sl * length(rd.xz) - rd.y;     // fastest decrease of y - h per metre of ray
  if (den <= 1e-6) {                         // climbs at least as fast as the steepest slope
    vec3 p0 = ro + rd * t0;
    return p0.y - terrainHeight(p0.xz) > 0.0 ? 1e9 : t0;
  }
  float t = t0;
  float eps = max(t0, 1e-3) * gPixel * 0.25;
  for (int i = ENGINE_ZERO; i < ${budget}; i++) {
    vec3 p = ro + rd * t;
    float g = p.y - terrainHeight(p.xz);
    if (g <= eps) return t;
    minClear = min(minClear, g * kS / max(t, 1e-3));
    t += g / den;
    eps = t * gPixel * 0.25;
    if (t > t1) return 1e9;
  }
  minClear = 0.0;                            // budget spent: unknown, treat as close
  return t;                                  // a lower bound of the hit (the engine march continues from here)
}
// the terrain term worldMap() sees (terrainSDF is redirected here below; object fns above still get the real one)
float wpTerrainTerm(vec3 p) {
  if (${on} && gWpKind >= 0 && gWpTerT >= 0.0) {
    bool alongRay = (gPass == 0 && gWpKind == 0) || (gPass == 2 && gWpKind == 1);   // primary / bounce marching
    if (alongRay) {
      if (gWpTerT > 1e8) return 1e5;         // this ray never reaches the terrain
      float band = max(gRayT, 1e-3) * gPixel * ${nearPx.toFixed(1)} + 1e-3;
      float ahead = gWpTerT - gRayS;
      // distance along the ray to the hit, minus a margin, divided by the engine's over-relaxation factor: a relaxed step
      // must not land past the hit (on a grazing ray it could come out beyond a crest, above the sand, and skip it)
      if (ahead > band) return (ahead - 0.5 * band) / max(uRelax, 1.0);
    } else if (gPass == 2 && gWpKind == 2 && gWpTerClear) return 1e5;   // shadow ray clears the dunes: no terrain shade
  }
  return terrainSDF(p);
}
#define terrainSDF(p) wpTerrainTerm(p)
` : ''}
// the engine's per-ray hook: the world's bound-sphere ranges + the terrain march
void sceneRay(vec3 ro, vec3 rd, float tmin, float tmax, int kind) {
  worldSceneRay(ro, rd, tmin, tmax, kind);
${extraSceneRay ? `  ${extraSceneRay}(ro, rd, tmin, tmax, kind);\n` : ''}  gWpKind = kind;
${terrain ? `  gWpTerT = -1.0; gWpTerClear = false;
  // primary and bounce rays only: on shadow rays (low sun, steep stamps -> small slope-bounded steps) the march cost more on the
  // RTX PRO 4000 Blackwell than the terrain evaluations it saved (chase probe E-ch1, High); they keep terrainSDF
  if (${on} && kind <= 1) {
    float mc;
    gWpTerT = wpTerrainRayHit(ro, rd, tmin, tmax, mc);
  }` : ''}
}
`;
}
