// New code (not part of the port): Copyright (c) 2026 Colin M. Gilchrist, MIT (see /LICENSE).
// It extends earthtojake's ported sandworm (sandworm.implicit.js, MIT, see ./NOTICE) without changing the port.
// Sandworm model performance: bounds, early-outs, footprint LOD, shadow / AO proxy, parts table.
// Everything here is active only at lod > 0.5 (gLod); lod = 0 is his exact field (verified by the harness).
// All SDF: proxies and bounds are cheaper fields, never meshes.
//
// GLSL is spliced into sandworm.implicit.js in two blocks:
//   PERF_GLSL_FADE   before hideParts() (ENGINE_ZERO / SW_BREATHE_PAD fallbacks, footprint fade)
//   PERF_GLSL_EARLY  after needleSlope() (needs the globals, profileR, hideDetailMax, funnelR, needleDrop)
//   PERF_GLSL_LATE   before sceneBounds() (sw_mapProxy(): the shadow / AO proxy map() switches to; sceneRay())
// JS: PARTS (static part table, metres, Y-up), partsFor(params) (param-dependent bounds), see bottom.

// ---------------------------------------------------------------- hoodoo table (mirrors spire() calls in outcropShapesLod)
// [x, y, r, h] his mm; spire i pops with popK(build, 0.8 + 0.12 i, 1.6 + 0.12 i) <= POPK_MAX
export const HOODOOS = [
  [-86, 2, 8, 34], [-70, 44, 6, 22], [-44, 72, 7, 27], [52, 70, 7.5, 25], [76, 30, 7.5, 38],
  [72, -12, 5, 18], [-66, -42, 9, 15], [-52, -60, 5, 9], [68, -38, 8, 14], [32, -78, 4.5, 7],
];
// hoodoo lean vectors (mirrors the spire() calls)
const SPIRE_LEAN = [[0.02, -0.02], [0.05, 0.02], [-0.02, 0.04], [0.02, 0.03], [-0.04, 0.01], [0.03, -0.03], [0.02, -0.02], [0.0, 0.0], [-0.03, -0.02], [0.0, 0.0]];
const GROUND_Z = 6;
const POPK_MAX = 1.06;           // max of popK's overshoot (1.0529) + margin
const hood = HOODOOS.map(([x, y, r, h]) => ({ c: [x, y, GROUND_Z + 0.5 * h], R: (0.6 * h + 2 * r) * POPK_MAX, rho: Math.hypot(x, y) }));
// popBound(p, c, k, R0) = |p - c| - k R0 + (>= 0) >= max(p.z - c.z, rho - |p.xy|) - k R0, so for the group:
const HOOD_ZTOP = Math.max(...hood.map((o) => o.c[2] + o.R));      // above every hoodoo's pop sphere
const HOOD_RIN = Math.min(...hood.map((o) => o.rho - o.R));        // inside the ring of pop spheres
const f = (x) => x.toFixed(3);

// PERF_GLSL_FADE: before hideParts() (defines + the footprint fade)
export const PERF_GLSL_FADE = /* glsl */ `
// ================================================================ model perf (sandworm/perf.js; gLod only)
#ifndef ENGINE_ZERO
#define ENGINE_ZERO 0
#endif
// lod > 0.9: these optimizations; 0.5 < lod <= 0.9: only the port's own lod (A/B on the GPU: ?lod=0.7); lod 0: exact
#define gLodE (lod > 0.9)
#ifndef SW_BREATHE_PAD
#define SW_BREATHE_PAD 0.0              // breathing swell (mm), defined by breathe.js when present
#endif
// kind of the ray being marched (engine sceneRay(): 0 primary, 1 bounce, 2 shadow, 3 AO ray); point queries (normals,
// AO taps) keep the primary ray's 0. map() switches to the proxy sw_mapProxy() on shadow / AO rays past SW_NEAR.
int gRayKind = 0;
const float SW_NEAR = 0.008;            // m along a shadow / AO ray before the proxy takes over (no self-shadowing)
float sw_mapProxy(vec3 pos);
// mid-bound cache (lod): sw_hideMidLB() leaves its smooth-relief terms here; hideParts() / hideRelief() reuse them at the
// same point instead of recomputing (identical formulas, so identical values)
vec3 gMidP = vec3(1e9), gMidQ = vec3(1e9);
float gMidPhase = 0.0, gMidSlump = 0.0, gMidAmpW = 0.0;
// footprint fade (lod): 1 while a detail term is resolved, 0 once the pixel footprint gFoot (mm) passes it; exact 1
// at lod 0 and for the paint. a, b in mm of footprint. Smooth in gFoot, so detail fades with distance, never pops.
// shadowDrop: also 0 on shadow / AO / bounce rays (sub-millimetre detail they cannot see)
float sw_fade(bool geom, float a, float b, bool shadowDrop) {
  if (!geom || !gLodE) return 1.0;
  if (shadowDrop && gPass >= 2) return 0.0;
  return 1.0 - easeBand(a, b, gFoot);
}
`;

// PERF_GLSL_EARLY: after needleSlope() (bounds: hoodoo group, straight worm, needle layers)
export const PERF_GLSL_EARLY = /* glsl */ `
// lower bound of every hoodoo's pop-bound sphere (the far stand-in of spire()): above the tallest, or inside the ring
float sw_hoodooGroupLB(vec3 p) {
  return max(p.z - ${f(HOOD_ZTOP)}, ${f(HOOD_RIN)} - length(p.xy));
}
// Lower bounds on the straight worm (hide + rim + needles) at straight point p (lod; his mm, straight frame):
//   x: a lower bound of the true distance, tight far away: the smooth body (rr - rad) is ~1-Lipschitz, the relief
//      is bounded by reliefMax; 0.66 = 1 / (1.1 profile slope * 1.33 sway shear of unbend)
//   y: a lower bound of his field value (the same bounds with his 0.25 / 0.2 scales), for the blend tests
vec2 sw_wormFastLB(vec3 p) {
  float rr = length(p.xy);
  float rad = profileR(p.z);
  float lipT = (headR - mawR) * 0.5 + 4.4 * s;
  float lipR = mawR + lipT - 0.5 * s;
  float lipZ = wormLen - 6.0 * s;
  float cellU = tau * lipR / 15.0, cellV = tau * lipT / 6.0;
  float dMax = hideDetailMax();
  float reliefMax = (7.5 + 8.19) * s * hRings + roughness * dMax + SW_BREATHE_PAD;
  float chunkMax = (3.5 * s + 0.165 * (cellU + cellV)) * hPlate + 2.0 * s * hCrack + 0.35 * dMax + 0.75 * s * hGrain;
  float skin = rr - rad - reliefMax;
  float lip = length(vec2(rr - lipR, (p.z - lipZ) * 1.05)) - lipT * kRim + (1.0 - kRim) * 6.0 * s - roughness * chunkMax - SW_BREATHE_PAD;
  float zone = max(max(rr - mawR - 3.0 * s, p.z - wormLen - 2.0 * s), wormLen - mawDepth - 10.0 * s - p.z) - SW_BREATHE_PAD;
  return vec2(min(min(skin, lip), zone) * 0.66, min(min(skin * 0.25, lip * 0.2), zone));
}
// Mid-level hide bound (lod): his skin field with the smooth relief (slump + shingled rings: 5 noise calls) exact
// and only the plates / cracks / grain bounded by dMax: a lower bound of (rr - rad - hideRelief) * 0.25 at a third of
// the cost of hideParts() + hideRelief(). Same formulas as hideRelief(); the breathing point transform as hideParts().
const float SW_MID_T = 1.0;             // use it once it is past max(tSkip, SW_MID_T * s) (field units)
float sw_hideMidLB(vec3 p, float rr, float rad, float dMax) {
  vec3 qb = p;
  if (breathe > 0.0) br_skin(qb);
  float phase = ringPhase(qb);
  float ringN = floor(phase), f = fract(phase);
  float slump = 3.0 * s * fbmW(p, 46.0 * s);
  float ampW = wf(p + vec3(3, 9, 1), 30.0 * s);
  gMidP = p; gMidQ = qb; gMidPhase = phase; gMidSlump = slump; gMidAmpW = ampW;
  float ringAmp = 4.2 * s * (0.7 + 0.5 * hash1(ringN, 3.0)) * (0.75 + 0.35 * ampW);
  float bendOn = easeBand(z0 - 10.0 * s, z0 + 5.0 * s, p.z) * (1.0 - easeBand(z0 + bendR * tiltRad - 5.0 * s, z0 + bendR * tiltRad + 10.0 * s, p.z));
  float squeezeK = 1.0 - bendOn * (1.0 - clamp((bendR + p.y) / bendR, 0.3, 1.0));
  float rings = ringAmp * shingle(f) * squeezeK;
  return (rr - rad - (slump + rings) * hRings - roughness * squeezeK * (dMax + 0.1 * SW_BREATHE_PAD)) * 0.25;
}
// needle layer i: a lower bound of needleLayer(i, ...) from the point's distance to the layer's sheet
// (|perp| <= the needle's length(); hook in [0, 2.6 s]; radius <= 0.03 s + 0.375 step rw * 1.3 taper)
float sw_needleLayerLB(float i, float sheetZ, float slopeK) {
  float zr = wormLen - (0.8 * s + i * 3.7 * s);
  float fz = funnelR(zr);
  float rw = fz + 1.2 * s;
  float count = roundEven(spineCount * (0.3 + 0.7 * fz / mawR));
  float dz = sheetZ - (zr - needleDrop(rw));
  float pmin = max(max(dz, -dz - 2.6 * s), 0.0) * slopeK;
  return (pmin - 0.03 * s - 0.4875 * tau / count * rw - SW_BREATHE_PAD) * 0.8;
}
`;

// ---------------------------------------------------------------- shadow / AO proxy
// sw_mapProxy(p): what map() returns on shadow / AO rays (engine sceneRay() kinds 2, 3) past SW_NEAR m from their origin
// (nearer, and for normals / AO taps, map() is exact, so a surface never shadows itself through a proxy mismatch):
// smooth stand-ins: the hide as its mean-relief tube with no
// plates / cracks / grain, the rim as a plain torus, the needles as the cone sheet they lie on, hoodoos as smooth
// fluted-free columns, the plinth exact. Lipschitz ~1 (not his 0.25), so shadow rays take ~3x fewer steps.
export const PERF_GLSL_LATE = /* glsl */ `
// ================================================================ shadow / AO proxy (sandworm/perf.js)
#ifdef ENGINE_QUALITY
const vec4 SW_HOOD[10] = vec4[10](${HOODOOS.map(([x, y, r, h]) => `vec4(${x.toFixed(1)}, ${y.toFixed(1)}, ${r.toFixed(1)}, ${h.toFixed(1)})`).join(', ')});
const vec2 SW_LEAN[10] = vec2[10](${SPIRE_LEAN.map(([a, b]) => `vec2(${a.toFixed(2)}, ${b.toFixed(2)})`).join(', ')});
float sw_spireProxy(vec3 p, vec2 xy, float r, float h, vec2 lean2, float i) {
  float k = popK(build, 0.8 + 0.12 * i, 1.6 + 0.12 * i);
  vec3 c = vec3(xy.x, xy.y, groundZ + 0.5 * h);
  float bound = popBound(p, c, k, 0.6 * h + 2.0 * r);
  if (bound > 6.0) return bound;
  vec3 P = c + (p - c) / k;
  vec3 q = P - vec3(xy.x + lean2.x * (P.z - groundZ), xy.y + lean2.y * (P.z - groundZ), 0.0);
  float t = clamp((P.z - groundZ) / h, 0.0, 1.0);
  float capOn = easeBand(0.80, 0.86, t);
  float waist = 0.24 * exp(-square((t - 0.72) / 0.09));
  float rz = r * (1.0 - 0.30 * t) * (1.0 - waist) + 0.38 * r * exp(-square(t / 0.13)) + 0.22 * r * capOn;
  float side = (length(q.xy) - rz) * 0.8;
  return max(intersectRound(side, P.z - groundZ - h, 0.18 * r) * k, bound);
}
float sw_baseProxy(vec3 p) {
  vec3 slabC = vec3(0, -4, 3);
  vec3 sq = slabC + (p - slabC) / kPlinth;
  float slab = max(intersectRound3(sq.z - groundZ, (length(vec2(sq.x / 98.0, (sq.y + 4.0) / 90.0)) - 1.0) * 90.0, -sq.z, 2.0) * kPlinth, popBound(p, slabC, kPlinth, 105.0));
  float rocks = sw_hoodooGroupLB(p);
  if (rocks < 6.0) {
    rocks = 1e5;
    for (int i = ENGINE_ZERO; i < 10; i++) rocks = min(rocks, sw_spireProxy(p, SW_HOOD[i].xy, SW_HOOD[i].z, SW_HOOD[i].w, SW_LEAN[i], float(i)));
    rocks -= 0.4 * sGround;             // his weathering: mean recess ~ -0.4 mm
  }
  return min(slab, rocks);
}
// straight worm proxy: mean-relief tube, plain rim torus, the maw carved, needles as their cone sheet
float sw_wormProxy(vec3 p) {
  float rr = length(p.xy);
  float rad = profileR(p.z) + 2.5 * s * hRings;   // mean of slump + shingled rings
  float lipT = (headR - mawR) * 0.5 + 4.4 * s;
  float lipR = mawR + lipT - 0.5 * s;
  float lip = length(vec2(rr - lipR, (p.z - wormLen + 6.0 * s) * 1.05)) - lipT * kRim + (1.0 - kRim) * 6.0 * s - 1.5 * s * roughness * hPlate;
  float body = min(max(rr - rad, p.z - wormLen + 3.0 * s), lip);
  float mouth = max(rr - funnelR(p.z) * sMaw, wormLen - (mawDepth + 34.0 * s) * sMaw - p.z);
  body = max(body, -mouth);
  // needles: a sheet of half their stack's thickness on the mid layer's drop curve, inside the funnel
  float sheet = abs(p.z - needleDrop(rr) - (wormLen - 12.0 * s)) - 10.0 * s;
  float cone = max(max(sheet, spinesZone(p)), max(mawClip(p), 0.35 * mawR - rr));
  return min(body, cone * 0.8);
}
// the engine's per-ray hook: remember the ray kind (map() reads it)
void sceneRay(vec3 ro, vec3 rd, float tmin, float tmax, int kind) { gRayKind = kind; }
// the proxy itself (called from map(), which has run sw_globals(); never calls map(): one copy of the scene per shader)
float sw_mapProxy(vec3 pos) {
  vec3 p = sw_his(pos);
  float baseAll = (build >= 5.6 && swBaseTexReady > 0.5) ? sw_baseBakedPure(p) : sw_baseProxy(p);   // baked base when loaded
  vec3 bodyC = vec3(0, -25, 100);
  vec3 bq = bodyC + (p - bodyC) / kBody;
  vec3 wq = bq - wormBase;
  float la = radians(lean);
  vec3 rq = vec3(wq.x * cos(la) - wq.z * sin(la), wq.y, wq.z * cos(la) + wq.x * sin(la));
  vec3 sq = unbend(rq);
  float inBend = sq.z > z0 && sq.z < z0 + bendR * tiltRad ? 1.0 : 0.0;
  float fold = inBend > 0.0 ? clamp((bendR + sq.y) / bendR, 0.3, 1.0) : 1.0;
  float worm = max(max(sw_wormProxy(sq) * fold * 0.75, -bq.z) * kBody, popBound(p, bodyC, kBody, 185.0));
  float d = max(min(baseAll, worm), -p.z);
  return d / 1000.0;
}
#endif
// ---- per-part fields (parts table, perf.js PARTS / partsFor): our frame, metres in / out; each is that part alone
// (blends with the other parts left out), for engines that cull parts per tile and min() the survivors
float part_plinth(vec3 pos) {
  sw_globals(); vec3 p = sw_his(pos); vec3 slabC = vec3(0, -4, 3); vec3 sq = slabC + (p - slabC) / kPlinth;
  return max(intersectRound3(sq.z - groundZ, (length(vec2(sq.x / 98.0, (sq.y + 4.0) / 90.0)) - 1.0) * 90.0, -sq.z, 2.0) * kPlinth, popBound(p, slabC, kPlinth, 105.0)) / 1000.0;
}
float part_hoodoos(vec3 pos) { sw_globals(); return outcrops(sw_his(pos)) / 1000.0; }
vec3 sw_partStraight(vec3 p, out float fold) {
  vec3 bodyC = vec3(0, -25, 100);
  vec3 wq = bodyC + (p - bodyC) / kBody - wormBase;
  float la = radians(lean);
  vec3 sq = unbend(vec3(wq.x * cos(la) - wq.z * sin(la), wq.y, wq.z * cos(la) + wq.x * sin(la)));
  fold = (sq.z > z0 && sq.z < z0 + bendR * tiltRad) ? clamp((bendR + sq.y) / bendR, 0.3, 1.0) * kBody : kBody;
  return sq;
}
float part_worm(vec3 pos) { sw_globals(); float k; vec3 sq = sw_partStraight(sw_his(pos), k); return wormStraight(sq, 2.0 * gFoot / k) * k / 1000.0; }
float part_needles(vec3 pos) { sw_globals(); float k; vec3 sq = sw_partStraight(sw_his(pos), k); return max(spines(sq), mawClip(sq)) * k / 1000.0; }
`;

// ---------------------------------------------------------------- parts table (for the engine's culling)
// Parts in OUR frame (Y-up metres): ours = (h.x, h.z, -h.y) / 1000. Bounds are conservative for every param in range
// (popK overshoot, breathing swell included). glsl: the part's own field inside the model GLSL (our frame, metres).
const his2ours = ([x, y, z]) => [x / 1000, z / 1000, -y / 1000];
const aabbOurs = (lo, hi) => { const a = his2ours(lo), b = his2ours(hi); return { type: 'aabb', min: a.map((v, i) => Math.min(v, b[i])), max: a.map((v, i) => Math.max(v, b[i])) }; };
export const PARTS = [
  { name: 'plinth', bound: aabbOurs([-104, -100, -0.5], [104, 92, 8.5]), glsl: 'float part_plinth(vec3 pos)' },
  ...hood.map((o, i) => ({ name: `hoodoo${i}`, bound: { type: 'sphere', center: his2ours(o.c), radius: o.R / 1000 }, glsl: 'float part_hoodoos(vec3 pos)', group: 'hoodoos' })),
  // the worm (hide, rim, maw, needles) fills the crop box above the plinth for the extreme sliders; partsFor() is tighter
  { name: 'worm', bound: aabbOurs([-112, -112, 0], [112, 112, 222]), glsl: 'float part_worm(vec3 pos)' },
];
export const PERF_INFO = { HOOD_ZTOP, HOOD_RIN, POPK_MAX };

// partsFor(params): tighter, param-dependent bounds (our frame, metres) for the worm and its needle zone, from a JS
// mirror of the port's bend (sw_globals + unbend inverted): rings of the body's envelope radius (profile + max relief +
// rim + breathing pad) mapped straight -> world and boxed. Conservative for the build pop (kBody <= POPK_MAX).
export function partsFor(P = {}) {
  const g = (k, d) => (P[k] ?? d);
  const s = g('height', 180) / 180, rough = g('roughness', 1), mawOpen = g('mawOpen', 0.78);
  const bodyR = 49 * s, headR = 55 * s, bendR = 94 * s, tilt = (g('headTilt', 90) * Math.PI) / 180, z0 = 33 * s, headLen = 14 * s;
  const wormLen = z0 + bendR * tilt + headLen, mawR = headR * mawOpen, mawDepth = 64 * s, la = (g('lean', 5) * Math.PI) / 180;
  const pad = 6 * s;                                     // breathing (<= 5.444 mm at depth 0.1, height 200) + margin
  const reliefMax = (7.5 + 8.19) * s + rough * 7.75 * s;
  const lipT = (headR - mawR) * 0.5 + 4.4 * s, lipR = mawR + lipT - 0.5 * s;
  const profileR = (z) => { const t = Math.min(Math.max((z - (wormLen - 66 * s)) / (54 * s), 0), 1); return bodyR + (headR - bodyR) * t * t * (3 - 2 * t) + 5 * s * Math.exp(-z / (16 * s)); };
  const tan = [-Math.sin(tilt), Math.cos(tilt)], nrm = [Math.cos(tilt), Math.sin(tilt)], endPt = [bendR * nrm[0], bendR * nrm[1]];
  const toWorld = (sx, sy, sz) => {                     // straight (his mm) -> his world mm
    const bx = sx + 6 * s * Math.sin(Math.PI * Math.min(Math.max(sz / z0, 0), 1.3));
    let q;
    if (sz < z0) q = [bx, sy, sz];
    else if (sz <= z0 + bendR * tilt) { const th = (sz - z0) / bendR, rho = sy + bendR; q = [bx, rho * Math.cos(th) - bendR, rho * Math.sin(th) + z0]; }
    else { const al = sz - z0 - bendR * tilt; const c = [endPt[0] + nrm[0] * sy + tan[0] * al, endPt[1] + nrm[1] * sy + tan[1] * al]; q = [bx, c[0] - bendR, c[1] + z0]; }
    const wq = [q[0] * Math.cos(la) + q[2] * Math.sin(la), q[1], -q[0] * Math.sin(la) + q[2] * Math.cos(la)];
    return [wq[0], wq[1] + 26 * s, wq[2] - 4];
  };
  const box = (zLo, zHi, rOf) => {
    const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    for (let i = 0; i <= 48; i++) {
      const z = zLo + ((zHi - zLo) * i) / 48, r = rOf(z) / Math.cos(Math.PI / 24);
      for (let j = 0; j < 24; j++) { const a = (2 * Math.PI * j) / 24; const w = toWorld(r * Math.cos(a), r * Math.sin(a), z); for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], w[k]); hi[k] = Math.max(hi[k], w[k]); } }
    }
    // sample spacing along z (<= 1/48 of the length) and the arc's chords: pad by the spacing
    const sp = (zHi - zLo) / 48 + 2;
    // build pop: the body swells from bodyC = (0, -25, 100) by kBody <= POPK_MAX
    const C = [0, -25, 100];
    for (let k = 0; k < 3; k++) { const a = C[k] + (lo[k] - sp - C[k]) * POPK_MAX, b = C[k] + (hi[k] + sp - C[k]) * POPK_MAX; lo[k] = Math.max(Math.min(a, C[k]), -112.01); hi[k] = Math.min(Math.max(b, C[k]), k === 2 ? 222.01 : 112.01); }
    lo[2] = Math.max(lo[2], 0);
    return aabbOurs(lo, hi);
  };
  const worm = box(-30, wormLen + 4 * s, (z) => Math.max(profileR(z) + reliefMax, z > wormLen - 30 * s ? lipR + lipT + 6 * s * rough : 0) + pad);
  const needles = box(wormLen - mawDepth - 10 * s, wormLen + 2 * s, () => mawR + 3 * s + pad);
  return [
    PARTS[0], ...PARTS.slice(1, 11),
    { name: 'worm', bound: worm, glsl: 'float part_worm(vec3 pos)' },
    { name: 'needles', bound: needles, glsl: 'float part_needles(vec3 pos)', inside: 'worm' },
  ];
}
