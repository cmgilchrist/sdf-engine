// Detailed worm kit (GLSL side). See wormkit.js for the JS packing and README.md (this folder).
//
// One spine, the whole sculpture hide along it, at a cost that does not depend on how many components there are:
//   1. Bounds, coarse to fine. The world's bound sphere (engine/scene world.glsl.js) rejects rays that miss the worm. Each spine segment
//      then has a capsule (its chord, padded by the curve's deviation from the chord, its largest radius and the relief), so a
//      point near the worm costs one capsule test per segment and only the segments it can touch build their cubic.
//   2. Spine space. The closest spine point gives (s arc, a angle round the spine, h height above the tube). The ring phase is
//      the material ring count (uploaded per spine point, interpolated by arc), so the rings ride with the skin.
//   3. Domain repetition. A point evaluates its own plate (ring floor(phase), plate floor(angle * n / tau)) and the plate of the
//      nearer neighbouring ring, nothing else. Each plate is a rounded slab on the tube, pitched so its tail-ward lip stands
//      proud over the root of the ring behind; per-cell size, in-plane tilt, offset and wear, plus pitch, roll and a split crack, are hashed from its ids.
//   4. Footprint LOD (worldFade by pixel size, relative to the local radius). Close: the slabs. Then a continuous heightfield
//      with the shingle lips and the seam grooves. Then the ring silhouette only. Then the plain tube. Shadow and AO rays
//      (gPass >= 2) never see the slabs; past scene.shadowProxyStart they use wkWormShadow (the capsule chain) only.
//   5. The maw (wormkit.maw.glsl.js) at the head end of the same spine: lip-relative coordinates, the rim, the tooth and
//      needle rings and the gape. Breath swell and the swallow bulge are in the uploaded radii, so they deform this same spine.
// Needs before it: SDFKIT_CORE, SDFKIT_BOUNDS, SDFKIT_SPLINE (kit_segArc), DEFORM_BREATHE_GLSL (df_br_*), WORLDPERF_HELPERS
// (worldFootprint), world.glslHead (WORLD_OBJ_<obj>). Uniforms (wk*) are declared by the engine from wk.uniforms.
import { WK_MAW_GLSL } from './wormkit.maw.glsl.js';

export function wormKitGlsl({ obj = 'worm' } = {}) {
  return /* glsl */ `
// ================================================================ detailed worm kit (examples/wormkit/wormkit.glsl.js)
#ifndef WK_DONE
#define WK_DONE 1
#define WK_OBJ WORLD_OBJ_${obj}
#define WK_MAXC 24
#define WK_NEWTON 3
const float WK_TAU = 6.28318530718;
const float WK_OV = 0.30;                     // a plate runs 30 % of a ring past its own cell, under / over its neighbour
// the sculpture's palette (sRGB, its paint() constants)
const vec3 WK_SANDSTONE = vec3(0.78, 0.61, 0.41);
const vec3 WK_PALESPINE = vec3(0.92, 0.81, 0.63);
const vec3 WK_THROAT = vec3(0.12, 0.07, 0.04);
const vec3 WK_DUNE = vec3(0.85, 0.70, 0.50);
float wk_hash(float a, float b) { return fract(sin(a * 12.9898 + b * 78.233) * 43758.5453); }
// the sculpture's cosine wavefield (|wf| <= 2.5, features size across)
float wk_wf(vec3 q, float size) {
  float k = WK_TAU / size;
  return (cos(k * dot(q, vec3(0.802, 0.267, 0.535)) + 0.3) + cos(k * dot(q, vec3(-0.282, 0.845, 0.454)) + 1.9)
        + cos(k * dot(q, vec3(0.371, -0.557, 0.743)) + 4.1) + cos(k * dot(q, vec3(-0.640, -0.320, 0.698)) + 2.6)
        + cos(k * dot(q, vec3(0.913, -0.365, -0.183)) + 5.3) + cos(k * dot(q, vec3(0.124, 0.620, -0.775)) + 0.9)) / 2.4;
}
// pixel footprint (local metres) at the point being evaluated; 0 = full detail (LOD toggle off)
float wk_fp() { return wkShape.w > 0.5 ? worldFootprint(WK_OBJ) : 0.0; }
// 1 while a detail is resolved, 0 once the footprint (in local radii) passes b; 0 on shadow / AO rays (LOD on)
float wk_fade(float fpR, float a, float b) {
  if (gPass >= 2 && wkShape.w > 0.5) return 0.0;
  return 1.0 - smoothstep(a, b, fpR);
}

// ---------------------------------------------------------------- per-ray segment culling
// Once per primary and shadow ray (the engine's sceneRay hook: call wkSceneRay from it, e.g. worldPerfGlsl({ extraSceneRay:
// 'wkSceneRay' })), every segment capsule is tested against the ray. While that ray marches, wk_spine / wkWormShadow visit only
// the segments it can touch: a capsule the ray never enters can never decide a step along it. Normals, AO and other rays
// see every segment. Without the hook the mask stays full.
int gWkMask = -1;
int gWkKind = -1;
// squared distance between segment [p0, p1] and segment [q0, q1]
float wk_segSeg2(vec3 p0, vec3 p1, vec3 q0, vec3 q1) {
  vec3 d1 = p1 - p0, d2 = q1 - q0, r = p0 - q0;
  float a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, r);
  float c = dot(d1, r), b = dot(d1, d2), den = a * e - b * b;
  float s = den > 1e-9 ? clamp((b * f - c * e) / den, 0.0, 1.0) : 0.0;
  float t = (b * s + f) / max(e, 1e-12);
  if (t < 0.0) { t = 0.0; s = clamp(-c / max(a, 1e-12), 0.0, 1.0); }
  else if (t > 1.0) { t = 1.0; s = clamp((b - c) / max(a, 1e-12), 0.0, 1.0); }
  vec3 w = r + d1 * s - d2 * t;
  return dot(w, w);
}
void wkSceneRay(vec3 ro, vec3 rd, float tmin, float tmax, int kind) {
  gWkKind = kind;
  gWkMask = -1;
  if ((kind != 0 && kind != 2) || wkBreath.w < 0.5) return;
  float t1 = min(tmax, 400.0);
  vec3 r0 = ro + rd * max(tmin, 0.0), r1 = ro + rd * t1;
  int m = 0;
  vec3 rv = r1 - r0;
  float rvi = 1.0 / max(dot(rv, rv), 1e-12);
  for (int i = ENGINE_ZERO; i < WK_MAXC - 1; i++) {
    if (i >= wkCount - 1) break;
    float cr = wkSeg[i].x + wkSeg[i].y + 0.02;
    // cheap reject first: the capsule lies inside the sphere round its chord's midpoint (radius half the chord + cr); a ray
    // that clears that sphere (with a margin for rounding) clears the capsule, so the mask is the exact test's
    vec3 A = wkCtrl[i].xyz, B = wkCtrl[i + 1].xyz, mc = 0.5 * (A + B) - r0;
    float sr = (0.5 * length(B - A) + cr) * 1.001 + 1e-3;
    vec3 w = mc - rv * clamp(dot(mc, rv) * rvi, 0.0, 1.0);
    if (dot(w, w) > sr * sr) continue;
    if (wk_segSeg2(r0, r1, A, B) <= cr * cr) m |= (1 << i);
  }
  gWkMask = m;
}
bool wk_segOn(int i) {
  bool masked = (gPass == 0 && gWkKind == 0) || (gPass == 2 && gWkKind == 2);
  return !masked || (gWkMask & (1 << i)) != 0;
}

// ---------------------------------------------------------------- spine (capsule-culled closest point)
struct WkSpine {
  float s;      // arc length at the closest point
  float d;      // distance to the centreline (seg < 0: lb holds a lower bound of the surface distance)
  vec3 c; vec3 T; vec3 N; vec3 B;
  float r;      // deformed radius
  float rest;   // rest radius (no breath swell / bulge)
  float ph;     // ring phase (material rings from the tail)
  float dph;    // rings per metre of arc here
  float fold;   // < 1 on the inside of a bend: arc lengths there are shorter by this factor
  float lip;    // 1 / sqrt(1 + (dr/ds)^2): where the radius changes fast (head swell, tail taper) radial offsets overstate distance
  int seg;
  float t;     // segment parameter
  float lb;     // lower bound of the worm surface distance over all segments (capsules)
};
void wk_crSeg(int i, out vec4 a, out vec4 b, out vec4 c, out vec4 d) {
  vec4 P1 = wkCtrl[i], P2 = wkCtrl[i + 1];
  vec4 P0 = i > 0 ? wkCtrl[i - 1] : 2.0 * P1 - P2;
  vec4 P3 = i + 2 < wkCount ? wkCtrl[i + 2] : 2.0 * P2 - P1;
  float t01 = sqrt(max(length(P1.xyz - P0.xyz), 1e-6));
  float t12 = sqrt(max(length(P2.xyz - P1.xyz), 1e-6));
  float t23 = sqrt(max(length(P3.xyz - P2.xyz), 1e-6));
  vec4 m1 = (P2 - P1) + t12 * ((P1 - P0) / t01 - (P2 - P0) / (t01 + t12));
  vec4 m2 = (P2 - P1) + t12 * ((P3 - P2) / t23 - (P3 - P1) / (t12 + t23));
  a = P1; b = m1; c = -3.0 * P1 + 3.0 * P2 - 2.0 * m1 - m2; d = 2.0 * P1 - 2.0 * P2 + m1 + m2;
}
// rings per metre of arc at spine point i (central difference)
float wk_phSlope(int i) {
  int a = max(i - 1, 0), b = min(i + 1, wkCount - 1);
  return max((wkSeg[b].z - wkSeg[a].z) / max(wkAux[b].w - wkAux[a].w, 1e-5), 1e-3);
}
// Nearest spine sample in the swept-sphere sense: the t that minimises |p - c(t)| - r(t), the distance to the union of the
// balls along the spine. On a fat worm whose radius changes fast (head swell, tail taper) the nearest CENTRELINE point is
// far from the nearest SURFACE point and can jump between two minima; this one does not. A segment builds its cubic only
// when its capsule can hold a surface nearer than maxD and nearer than the best so far. The chord projection seeds Newton.
WkSpine wk_spine(vec3 p, float maxD) {
  float bestF = 1e30, best2 = 1e30, bestT = 0.0, lowB = 1e20; int bestI = -1;
  vec4 ba = vec4(0.0), bb = vec4(0.0), bc = vec4(0.0), bd = vec4(0.0);
  for (int i = ENGINE_ZERO; i < WK_MAXC - 1; i++) {
    if (i >= wkCount - 1) break;
    if (!wk_segOn(i)) continue;
    vec3 A = wkCtrl[i].xyz, AB = wkCtrl[i + 1].xyz - A, pa = p - A;
    float h = clamp(dot(pa, AB) / max(dot(AB, AB), 1e-12), 0.0, 1.0);
    float cl = max(length(pa - AB * h) - wkSeg[i].x, 0.0);   // the curve stays within .x of its chord
    float surf = cl - wkSeg[i].y;                             // capsule: + largest radius and relief
    lowB = min(lowB, surf);
    if (surf > maxD || surf >= bestF) continue;
    vec4 a, b, c, d;
    wk_crSeg(i, a, b, c, d);
    // coarse: the chord projection and t = 0, 0.5, 1; every f(t) is an upper value of the distance, so keep the smallest seen
    // (Newton then stays within 0.25 of the best sample)
    float t = h, fBest = 1e30, tBest = h;
    for (int k = ENGINE_ZERO; k < 4; k++) {
      float tk = k == 0 ? h : float(k - 1) * 0.5;
      vec4 ck = kit_crEval(a, b, c, d, tk);
      float fk = length(ck.xyz - p) - ck.w;
      if (fk < fBest) { fBest = fk; tBest = tk; }
    }
    t = tBest;
    for (int k = ENGINE_ZERO; k < WK_NEWTON; k++) {
      // f(t) = |q| - r, q = c(t) - p: Newton on f'(t) = dot(q, c')/|q| - r' (a plain gradient step where f is not convex)
      vec4 c0 = kit_crEval(a, b, c, d, t), c1 = kit_crTan(b, c, d, t), c2 = kit_crAcc(c, d, t);
      vec3 q = c0.xyz - p;
      float L = max(length(q), 1e-5), qc = dot(q, c1.xyz), cc = dot(c1.xyz, c1.xyz);
      float g = qc / L - c1.w;
      float gp = (cc + dot(q, c2.xyz)) / L - qc * qc / (L * L * L) - c2.w;
      float tn = clamp(t - g / (gp > 1e-3 * cc / L ? gp : cc / L), max(tBest - 0.25, 0.0), min(tBest + 0.25, 1.0));
      vec4 cn = kit_crEval(a, b, c, d, tn);
      float fn = length(cn.xyz - p) - cn.w;
      if (fn < fBest) { fBest = fn; tBest = tn; }
      t = tn;
    }
    t = tBest;
    vec4 ce = kit_crEval(a, b, c, d, t);
    vec3 q = ce.xyz - p;
    float q2 = dot(q, q), f = fBest;
    if (f < bestF) { bestF = f; best2 = q2; bestT = t; bestI = i; ba = a; bb = b; bc = c; bd = d; }
  }
  WkSpine sp;
  sp.seg = bestI; sp.t = bestT; sp.lb = lowB; sp.fold = 1.0; sp.lip = 1.0;
  if (bestI < 0) {
    sp.s = 0.0; sp.d = max(lowB, 0.0); sp.r = 0.0; sp.rest = 0.0; sp.ph = 0.0; sp.dph = 1.0; sp.c = wkCtrl[0].xyz;
    sp.T = vec3(1, 0, 0); sp.N = vec3(0, 1, 0); sp.B = vec3(0, 0, 1);
    return sp;
  }
  vec4 cp = kit_crEval(ba, bb, bc, bd, bestT);
  sp.c = cp.xyz; sp.r = cp.w; sp.d = sqrt(best2);
  vec4 v4 = kit_crTan(bb, bc, bd, bestT);
  vec3 v1 = v4.xyz;
  sp.T = normalize(v1);
  // the swept-sphere distance is already a true distance: no radius-slope correction
  sp.lip = 1.0;
  vec4 A0 = wkAux[bestI], A1 = wkAux[bestI + 1];
  vec3 N = mix(A0.xyz, A1.xyz, bestT);
  N = N - sp.T * dot(N, sp.T);
  sp.N = normalize(dot(N, N) > 1e-10 ? N : A0.xyz);
  sp.B = cross(sp.T, sp.N);
  sp.s = A0.w + kit_segArc(bb, bc, bd, bestT);
  float ds = max(A1.w - A0.w, 1e-5);
  float u = clamp((sp.s - A0.w) / ds, 0.0, 1.0);
  vec4 S0 = wkSeg[bestI], S1 = wkSeg[bestI + 1];
  // ring phase: a C1 Hermite in arc through the per-point phases, slopes from the neighbours, so the ring spacing changes
  // smoothly along the body (a spacing step at a spine point would cut the plates that straddle it)
  float m0 = wk_phSlope(bestI) * ds, m1 = wk_phSlope(bestI + 1) * ds, u2 = u * u, u3 = u2 * u;
  sp.ph = (2.0 * u3 - 3.0 * u2 + 1.0) * S0.z + (u3 - 2.0 * u2 + u) * m0 + (3.0 * u2 - 2.0 * u3) * S1.z + (u3 - u2) * m1;
  sp.dph = max(((6.0 * u2 - 6.0 * u) * (S0.z - S1.z) + (3.0 * u2 - 4.0 * u + 1.0) * m0 + (3.0 * u2 - 2.0 * u) * m1) / ds, 1e-3);
  sp.rest = mix(S0.w, S1.w, u);
  // curvature vector: the straight domain is shorter on the inside of the bend (the sculpture's foldScale)
  vec3 kap = mix(wkKap[bestI].xyz, wkKap[bestI + 1].xyz, u);   // continuous across spine points (the cubic's own jumps there)
  vec3 off = (p - sp.c) - sp.T * dot(p - sp.c, sp.T);
  sp.fold = clamp(1.0 - dot(off, kap), 0.5, 1.0);   // (a pose bent tighter than its radius folds through itself)
  return sp;
}

// ---------------------------------------------------------------- the hide
// Shingle across one ring (fs 0 at the root under the ring ahead, 1 at the lip): a softer copy of the sculpture's shingle()
float wk_shingle(float fs) { return (1.0 - pow(1.0 - fs, 1.6)) * (1.0 - pow(fs, 4.0)); }
// plate coordinate round ring kk: n plates, the ring's own seam offset, and the sculpture's wandering seams (0.22 sin(3a + 1.7k))
float wk_plateU(float kk, float a) { return a * (wkShape.y / WK_TAU) + 7.0 * wk_hash(kk, 9.0) + 0.22 * sin(3.0 * a + 1.7 * kk); }
// Plate instance (ring kk, the plate round the ring at angle a). fr = phase - kk: the plate spans fr in [-WK_OV, 1], root at 1
// (head side, tucked under ring kk + 1), lip at -WK_OV (tail side, proud over the root of ring kk - 1).
// pu = the rest ring spacing (m): thickness, lip height, cracks and wear are in these plate units, so a denser or sparser
// layout keeps the sculpture's proportions. x along (m, + toward the head), y round the ring (m at the surface), h height.
// out pl = (wrapped plate index, tone hash, distance to its split crack (m), 0..1 from root to lip)
float wk_plate(float kk, float fr, float a, float h, float R, float rest, float pu, float spc, float open, float fp, out vec4 pl) {
  float n = wkShape.y;
  // seams between the plates of a ring curve a little along the ring (continuous in fr: each plate stays whole)
  float u = wk_plateU(kk, a) + 0.07 * sin(2.3 * fr + 1.3 * kk);
  float j = floor(u);
  float fu = u - j - 0.5;
  float jw = j - n * floor(j / n);              // the same plate on both sides of the angle seam
  float hp = wk_hash(jw + 3.0, kk * 7.0 + 1.0);
  float hq = wk_hash(jw + 11.0, kk * 5.0 + 2.0);
  float hr = wk_hash(jw + 5.0, kk * 3.0 + 7.0);
  float hs = wk_hash(jw + 17.0, kk * 13.0 + 4.0);   // yaw, not locked to size
  float ht = wk_hash(jw + 29.0, kk * 19.0 + 8.0);   // offset, not locked to size
  float plen = spc * (1.0 + WK_OV);
  float x = (fr - 0.5 * (1.0 - WK_OV)) * spc;
  float y = fu * WK_TAU * R / n;
  float halfL = 0.5 * plen * (0.84 + 0.16 * hq);   // ~0.84–1.00 of the cell
  // plates keep their size when the body swells: the seams part (breath: open > 1; bulge: 15 % of the stretch)
  float halfW = 0.5 * WK_TAU * mix(rest, R, 0.85) / n * (0.90 + 0.09 * hp) / open;   // ~0.90–0.99: the hide stays closed, seams stay cracks
  float th = 0.094 * pu;
  float lipH = pu * (0.12 + 0.18 * hp);            // flatter to prouder
  // placement: a true in-plane rotation and a translation, both Lipschitz-neutral (size uses hp/hq, not these)
  float yaw = (hs - 0.5) * 0.26;                   // ±0.13 rad (more pushes plates past their cell, where no neighbour is evaluated)
  float ox = (ht - 0.5) * 0.16 * (2.0 * halfL);    // ±0.08 of the plate length, along the ring
  float oy = (fract(hs * 13.7 + ht * 9.2) - 0.5) * 0.12 * (2.0 * halfW);   // ±0.06 of the plate width, around the ring
  vec2 pxy = vec2(x - ox, y - oy);
  float cy = cos(yaw), sy = sin(yaw);
  vec2 rxy = vec2(cy * pxy.x + sy * pxy.y, -sy * pxy.x + cy * pxy.y);   // plate frame: the slab itself is yawed by +yaw
  float xn = clamp(0.5 - rxy.x / plen, 0.0, 1.0);  // 0 root .. 1 lip, along the plate
  float zc = lipH * xn - 0.3 * th;
  float roll = (hq - 0.5) * 0.20;                  // shear; coefficient kept <= 0.20
  vec3 b = vec3(rxy, h - zc - roll * rxy.y);
  // a slab with rounded corners in its plane (a scale, not a brick), its edges bevelled
  float rc = 0.30 * min(halfL, halfW);
  vec2 q2 = abs(b.xy) - vec2(halfL, halfW) + rc;
  float d2 = length(max(q2, 0.0)) + min(max(q2.x, q2.y), 0.0) - rc;
  vec2 w2 = vec2(d2 + 0.5 * th, abs(b.z) - 0.5 * th);
  float d = length(max(w2, 0.0)) + min(max(w2.x, w2.y), 0.0) - 0.5 * th;
  // weathered face (fades by footprint)
  float kWear = 1.0 - smoothstep(0.0125, 0.028, fp / pu);
  if (kWear > 0.0 && d < 0.06 * pu) d -= kWear * 0.012 * pu * clamp(wk_wf(vec3(b.x, b.y, kk * 1.7 + jw * 3.3 * pu) / pu, 0.8), -1.0, 1.0);
  // about a third of the plates are split by a crack (a groove through the slab), at a hashed angle and offset
  float crack = 1e3;
  if (hr > 0.62) {
    float ang = (hr - 0.75) * 3.2 + (hp > 0.5 ? 1.5708 : 0.0);
    vec2 dir = vec2(cos(ang), sin(ang));
    crack = abs(dot(b.xy, dir) - (hq - 0.5) * 0.6 * min(halfL, halfW));
    float cw = 0.019 * pu;
    if (cw > 0.6 * fp) d = max(d, cw - crack);
  }
  pl = vec4(jw, hp, crack, xn);
  return d;
}
// Far hide: one continuous heightfield (shingle lips, seam grooves), weighted out by footprint. Lipschitz <= ~1.3 -> * 0.75.
float wk_hideFar(float ph, float a, float h, float pu, float R, float kSeam, float kRing) {
  float k = floor(ph), f = ph - k;
  float lip = pu * 0.27 * wk_shingle(1.0 - f) * kRing;
  float groove = 0.0;
  if (kSeam > 0.0) {
    float fu = fract(wk_plateU(k, a));
    float seamD = min(fu, 1.0 - fu) * WK_TAU * R / wkShape.y;
    groove = 0.08 * pu * (1.0 - smoothstep(0.0, 0.11 * pu, seamD)) * kSeam;
  }
  return (h - lip + groove + 0.03 * pu) * 0.75;
}
// largest outward relief (m) for a given plate unit (lip + slab + wear)
float wk_reliefMax(float pu) { return 0.5 * pu; }
// The whole hide at a spine sample. pid (out) = which part won: 0 body under the plates, 1 / 2 the two plate candidates.
float wk_hide(WkSpine sp, float a, float h, float fp, out vec4 plA, out vec4 plB, out float pid) {
  float rest = max(sp.rest, 1e-3);
  float R = sp.r;
  float pu = 1.0 / sp.dph;                         // rest ring spacing (m): the plate unit
  float fpU = fp / pu;
  float kBox = wk_fade(fpU, 0.05, 0.10);
  float kSeam = wk_fade(fpU, 0.09, 0.25);
  float kRing = wk_fade(fpU, 0.25, 0.62);
  plA = vec4(0.0); plB = vec4(0.0); pid = 0.0;
  float dFar = kBox < 1.0 ? wk_hideFar(sp.ph, a, h, pu, R, kSeam, kRing) : 0.0;   // (unused once the slabs are whole)
  if (kBox <= 0.0) return dFar;
  float spc = sp.fold * pu;                        // ring spacing (m) along the skin at this height
  float arc01 = sp.s / max(wkShape.x, 1e-3);
  // the breath parts the seams (df_br_plate); with dozens of plates round a ring a third of that stretch reads clearly
  float open = 1.0 + 0.35 * (df_br_plate(df_br_swell01(arc01, smoothstep(0.03, 0.18, arc01), wkBreath.x, wkBreath.y, wkBreath.z)) - 1.0);
  float k = floor(sp.ph), f = sp.ph - k;
  float k2 = f > 0.5 ? k + 1.0 : k - 1.0;          // the nearer neighbouring ring (its lip or its root overlaps this cell)
  float d1 = wk_plate(k, f, a, h, R, rest, pu, spc, open, fp, plA);
  float d2 = wk_plate(k2, sp.ph - k2, a, h, R, rest, pu, spc, open, fp, plB);
  float body = h + 0.14 * pu;                      // the ring stratum under the plates (dark in the seams)
  float dn = min(body, min(d1, d2));
  pid = dn == body ? 0.0 : (dn == d1 ? 1.0 : 2.0);
  // Lipschitz of the slab field in spine space: wandering seams (du/da, 0.07 sin along the ring) ~1.15, pitch / roll ~1.04,
  // the angle measured at R while the slab stands up to 0.1 R proud ~1.1, wear ~0.24 close up. Per-cell yaw and offset
  // are a rotation and a translation (Lipschitz-neutral). x 0.70 keeps every step short
  return mix(dFar, dn * 0.70, kBox);
}

${WK_MAW_GLSL}

// ---------------------------------------------------------------- the worm object
// Straight head coordinates: w.xy in the cross-section, w.z arc relative to the lip plane (the spline's head end).
struct WkLocal { WkSpine sp; vec2 xy; float h; float zl; float a; };
WkLocal wk_local(vec3 p, float maxD) {
  WkLocal L;
  L.sp = wk_spine(p, maxD);
  vec3 q = p - L.sp.c;
  float along = dot(q, L.sp.T);
  vec3 qp = q - along * L.sp.T;
  L.xy = vec2(dot(qp, L.sp.B), dot(qp, L.sp.N));
  // the maw's axial coordinate: arc + the offset along the tangent (the nearest-centreline arc to first order; the swept-sphere
  // sample slides along the spine where the radius changes). Past the head end the body runs on as a straight tube for the maw
  // to cap; everywhere else the hide uses the swept-sphere distance.
  bool past = L.sp.seg == wkCount - 2 && L.sp.t > 0.9999 && along > 0.0;
  L.zl = L.sp.s + along - wkShape.x;
  L.h = past ? length(L.xy) - L.sp.r : L.sp.d - L.sp.r;
  L.a = atan(L.xy.x, L.xy.y);
  return L;
}
float wk_headR() { return wkCtrl[wkCount - 1].w; }
vec2 wkWorm(vec3 p) {
  WkLocal L = wk_local(p, wkShape.z);
  if (L.sp.seg < 0) return vec2(L.sp.lb, 10.0);    // capsules: nothing within the near distance
  float headR = wk_headR();
  bool head = L.zl > -1.7 * headR;
  float relief = wk_reliefMax(1.0 / L.sp.dph) + 0.01;
  float lk = L.sp.lip;
  if (!head && L.h > relief + 0.05) return vec2((L.h - relief) * 0.95 * lk, 10.0);
  vec3 w = vec3(L.xy, L.zl);
  if (head && L.h > relief + 0.05 && wk_mawZone(w, headR) > 0.05) return vec2(min((L.h - relief) * lk, wk_mawZone(w, headR)) * 0.95, 10.0);
  vec4 plA, plB; float pid;
  float skin = wk_hide(L.sp, L.a, L.h, wk_fp(), plA, plB, pid) * lk;
  // AO taps compare the field with their step: the maw's conservatively scaled fields (rim, mouth, needles) read as near-total
  // occlusion on a large head. They see the hide capped at the lip plane instead (an open throat still reads as occluded).
  if (head && gPass == 3) return vec2(max(skin, L.zl), 10.0);
  if (head) return wk_maw(skin, w, headR);
  return vec2(skin, 10.0);
}
// shadow / AO proxy: the chain of chord capsules, kept inside the true surface (radius - the curve's chord deviation,
// 0.92 of the interpolated radius: where the radius swells fast the straight interpolation overshoots), so the hide never
// shadows itself through the proxy
float wkWormShadow(vec3 p) {
  float d = 1e5;
  for (int i = ENGINE_ZERO; i < WK_MAXC - 1; i++) {
    if (i >= wkCount - 1) break;
    if (!wk_segOn(i)) continue;
    vec3 A = wkCtrl[i].xyz, AB = wkCtrl[i + 1].xyz - A, pa = p - A;
    float h = clamp(dot(pa, AB) / max(dot(AB, AB), 1e-12), 0.0, 1.0);
    float r = 0.92 * mix(wkCtrl[i].w, wkCtrl[i + 1].w, h) - wkSeg[i].x;
    float dc = length(pa - AB * h) - max(r, 0.0);
    // the head end is cut flat 0.3 R behind the lip: the mouth face takes its shadows from the real field
    if (i == wkCount - 2) dc = max(dc, dot(p - wkCtrl[i + 1].xyz, normalize(AB)) + 0.3 * wkCtrl[i + 1].w);
    d = min(d, dc);
  }
  return d * 0.9;
}

// ---------------------------------------------------------------- paint (the sculpture's hide colours, the crack network)
vec3 wk_toLinear(vec3 c) { return pow(max(c, 0.0), vec3(2.2)); }
vec3 wk_hideColour(WkLocal L, vec3 pos, vec3 nrm, float fp) {
  WkSpine sp = L.sp;
  float rest = max(sp.rest, 1e-3);
  // the plate under this point (slab pattern while the geometry has slabs, the heightfield pattern beyond, same fade)
  vec4 plA, plB;
  float pu0 = 1.0 / sp.dph;
  float kBoxP = 1.0 - smoothstep(0.05, 0.10, fp * sp.dph);
  float k = floor(sp.ph), fk = sp.ph - k;
  float k2 = fk > 0.5 ? k + 1.0 : k - 1.0;
  float d1 = wk_plate(k, fk, L.a, L.h, sp.r, rest, pu0, sp.fold * pu0, 1.0, 0.0, plA);
  float d2 = wk_plate(k2, sp.ph - k2, L.a, L.h, sp.r, rest, pu0, sp.fold * pu0, 1.0, 0.0, plB);
  float body = L.h + 0.14 * pu0;
  float dn = min(body, min(d1, d2));
  float pid = dn == body ? 0.0 : (dn == d1 ? 1.0 : 2.0);
  vec4 pl = pid > 1.5 ? plB : plA;
  float f = fract(sp.ph);
  float blotch = 0.5 + 0.5 * wk_wf(pos / rest, 0.9);   // broad blotches follow the body, not the plates
  // shingle light: the plate brightens toward its proud lip
  float lipK = mix(wk_shingle(1.0 - f), pid > 0.5 ? pl.w : wk_shingle(1.0 - f), kBoxP);
  float tone = 0.62 + 0.55 * mix(wk_hash(floor(sp.ph), 4.0), pid > 0.5 ? pl.y : wk_hash(floor(sp.ph), 4.0), kBoxP);
  // worn plates darker (hr, same seeds as the slab): up to 0.25 off the albedo multiplier. Paint only.
  if (pid > 0.5) tone -= 0.25 * kBoxP * wk_hash(pl.x + 5.0, (pid > 1.5 ? k2 : k) * 3.0 + 7.0);
  // the crack network: the seams (body stratum showing), each plate's split, and fine crazing in patches (paint only)
  float pu = 1.0 / sp.dph;
  float fuF = fract(wk_plateU(k, L.a));
  float seamFar = max(1.0 - smoothstep(0.0, 0.11 * pu, min(fuF, 1.0 - fuF) * WK_TAU * sp.r / wkShape.y),
                      0.8 * (1.0 - smoothstep(0.0, 0.15, min(f, 1.0 - f))));
  float seam = mix(seamFar, pid < 0.5 ? 1.0 : 0.0, kBoxP);
  float split = pid > 0.5 ? (1.0 - smoothstep(0.012, 0.035, pl.z / pu)) * kBoxP : 0.0;
  float crazeOn = smoothstep(0.35, 0.75, wk_wf(pos / pu + vec3(11, 2, 7), 7.0));
  float craze = 0.0;
  if (crazeOn > 0.0 && fp < 0.06 * pu) {
    // fine crazing: the walls of a jittered cell network (F2 - F1), paint only
    vec2 g = vec2(L.a * rest, sp.s) / (0.24 * pu);
    vec2 cb = floor(g);
    float f1 = 9.0, f2 = 9.0;
    for (int i = ENGINE_ZERO; i < 9; i++) {
      vec2 c = cb + vec2(float(i % 3) - 1.0, float(i / 3) - 1.0);
      vec2 o = c + 0.5 + 0.8 * (vec2(wk_hash(c.x, c.y + 3.0), wk_hash(c.y + 17.0, c.x + 5.0)) - 0.5);
      float dd = length(g - o);
      if (dd < f1) { f2 = f1; f1 = dd; } else if (dd < f2) f2 = dd;
    }
    craze = crazeOn * (1.0 - smoothstep(0.02, 0.09, f2 - f1)) * (1.0 - smoothstep(0.03, 0.06, fp / pu));
  }
  float crease = pid > 0.5 ? (1.0 - smoothstep(0.04, 0.3, pl.w)) * kBoxP : 0.0;   // the root, tucked under the lip of the ring ahead
  float crackMask = max(max(seam, split), max(0.45 * craze, 0.8 * crease));
  vec3 col = WK_SANDSTONE * (0.6 + 0.3 * lipK + 0.1 * blotch) * (1.0 - 0.45 * crackMask) * tone;
  // far away the seams average into the plates (no shimmer)
  float kFar = 1.0 - smoothstep(0.15, 0.5, fp / pu);
  col = mix(WK_SANDSTONE * (0.68 + 0.1 * blotch) * (0.95 + 0.1 * wk_shingle(1.0 - f)) * (1.0 - 0.45 * 0.3), col, kFar);
  // dust on the belly
  col = mix(col, WK_DUNE * 0.95, 0.35 * smoothstep(-0.1, -0.7, nrm.y));
  return col;
}
void wkMaterial(float id, vec3 pos, vec3 nrm, inout Mat m) {
  // pos is on the worm's surface, at most ~0.45 head radii outside the swept tube (the flared rim at full gape and breath;
  // the hide's relief is ~0.05 R), so the nearest segment lies within one head radius: the same spine sample as with no
  // limit, without building every segment from the tail up to it (wk_spine visits tail -> head and builds any segment
  // whose capsule beats the best so far: with no limit that is every segment before the nearest one)
  WkLocal L = wk_local(pos, wk_headR());
  float fp = wk_fp();
  vec3 hideCol = wk_hideColour(L, pos, nrm, fp);
  m.metal = 0.0; m.spec = 0.04; m.sss = 0.0; m.emissive = vec3(0.0);
  m.roughness = 0.92;
  vec3 col = hideCol;
  if (id > 10.5) {
    float rough = 0.92;
    col = wk_mawPaint(vec3(L.xy, L.zl), wk_headR(), id, hideCol, rough);
    m.roughness = rough;
    // needles and teeth: the AO estimate reads the packed rings as near-total occlusion; keep it for real crevices only
    if (id > 11.5 && id < 13.5) m.occ = max(m.occ, 0.95);
  }
  m.albedo = wk_toLinear(clamp(col, 0.0, 1.0));
}
#endif
`;
}
