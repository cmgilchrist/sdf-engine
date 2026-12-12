// New code (not part of the port): Copyright (c) 2026 Colin M. Gilchrist, MIT (see /LICENSE).
// It extends earthtojake's ported sandworm (sandworm.implicit.js, MIT, see ./NOTICE) without changing the port.
// LONG WORM: an optional full-length worm with a tail, built from earthtojake's straight
// worm (wormStraight / hideParts / spines ... in ./sandworm.implicit.js, unchanged) laid along a spline.
//
// Every point is mapped to the spine frame (engine/core/sdfkit.glsl.js: kit_splineClosest, rotation-minimising frames):
// u = arc length, (x, y) = offset in the normal plane. His straight-worm coordinates are then
//   x = along the binormal, y = along the normal (the "outside of the bend" at the head), z = wormLen - (u - uMaw)
// i.e. z is the arc length measured back from the maw: his head / maw / bend sit at exactly his z, and his radius
// profile is extended past z = 0 with a long body and a tapered tail (swF_profileR). Segment rings shrink toward
// the tail (swF_ringPhase), and the relief scales with the radius. The straight distance is corrected by the
// spine's curvature (his foldScale generalised: 1 - dot(offset, curvature vector)).
//
// Params (all default 0 = off: the field is then exactly the verified port):
//   wormLength 0..1  0 = his sculpture; > 0 = long-worm mode, head-to-tail length (400 + 2600 * wormLength) mm * height/180.
//                    (The id cannot be `length`: a uniform of that name hides GLSL's length(), so it would not compile.)
//   wave       0..1  lateral travelling wave amplitude (slither).
//   surfacing  0..1  0 = the long worm lies coiled on the black stage floor, head reared like his sculpture;
//                    > 0 = open desert: sand plane, warm sky, and the value is the phase of one breach / arc / dive
//                    cycle (the body follows the head's path through the sand; mound + crater where it breaks through).
// Motion (onFrame, deterministic in t and the params): the head steers along a path, every body point sits on the
// path where the head was (arc length behind it), plus a lateral travelling wave. Uploaded as kitCtrl / kitAux /
// kitCount (kitSplinePack, his Z-up millimetre frame) + kitBnd (per-chunk tube spheres) + swLong / swLong2.
import { kitSplinePack } from '../../core/index.js';

const MAXC = 24;
const PI = Math.PI;
const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
const easeBand = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

export const LONG_PARAMS = {
  wormLength: { type: 'number', label: 'Length (0 = sculpture; long worm)', min: 0, max: 1, step: 0.01, default: 0 },
  wave: { type: 'number', label: 'Wave (lateral slither)', min: 0, max: 1, step: 0.01, default: 0 },
  surfacing: { type: 'number', label: 'Surfacing (desert; breach phase)', min: 0, max: 1, step: 0.001, default: 0 },
};

export const LONG_UNIFORMS = {
  kitCtrl: { type: 'vec4', count: MAXC },   // spine control points, his frame (mm): xyz + radius bound
  kitAux: { type: 'vec4', count: MAXC },    // RMF normal + cumulative arc length
  kitCount: { type: 'int' },                // 0 = long mode off
  kitBnd: { type: 'vec4', count: 24 },      // bounding sphere of each spline segment's tube (xyz centre, w radius), his Z-up millimetres. A pixel tests these before any Catmull-Rom work.
  swLong: { type: 'vec4' },                 // (arc of the maw from ctrl[0], maw-to-tail length, lift 0..1, plinth sink mm)
  swLong2: { type: 'vec4' },                // (stage-glow centre x, y (his mm), glow radius mm, 0)
};

// ---------------------------------------------------------------- his globals (build finished), mirrored from sw_globals()
function hisGlobals(P) {
  const s = (P.height ?? 180) / 180, tilt = (P.headTilt ?? 90) * PI / 180;
  const bodyR = 49 * s, headR = 55 * s, bendR = 94 * s, z0 = 33 * s, headLen = 14 * s;
  return { s, tilt, bodyR, headR, bendR, z0, headLen, wormLen: z0 + bendR * tilt + headLen, lean: (P.lean ?? 5) * PI / 180 };
}
export const longLengthMM = (len, s) => (400 + 2600 * len) * s;

// radius at distance d back from the maw (mirror of swF_profileR, L = maw-to-tail length)
function profile(d, G, L) {
  const z = G.wormLen - d;
  const t = easeBand(G.wormLen - 66 * G.s, G.wormLen - 12 * G.s, z);
  // full body until the last quarter, then a tail that thins to a point (the cone past L)
  const d0 = Math.max(0.76 * L, G.wormLen + 90 * G.s);
  const tp = Math.pow(easeBand(d0, L, d), 1.05);
  return G.bodyR * (1 - 0.72 * tp) + (G.headR - G.bodyR) * t - Math.max(d - L, 0);
}

// his straight -> bent pose (base frame (y, z), x = 0) at distance d back from the maw: head run, bend, column
// (exactly his unbend() inverted), continued below the base by a second bend of radius R2 onto the floor.
function frontPose(d, G, R2) {
  const zs = G.wormLen - d, arcEnd = G.z0 + G.bendR * G.tilt;
  if (zs >= arcEnd) {
    const a = zs - arcEnd;
    return [G.bendR * Math.cos(G.tilt) - G.bendR - Math.sin(G.tilt) * a, G.z0 + G.bendR * Math.sin(G.tilt) + Math.cos(G.tilt) * a];
  }
  if (zs >= G.z0) { const th = (zs - G.z0) / G.bendR; return [G.bendR * Math.cos(th) - G.bendR, G.z0 + G.bendR * Math.sin(th)]; }
  if (zs >= 0) return [0, zs];
  const a = -zs, q = R2 * PI / 2;
  if (a <= q) { const ph = a / R2; return [R2 * (1 - Math.cos(ph)), -R2 * Math.sin(ph)]; }
  return [R2 + (a - q), -R2];
}

// ---------------------------------------------------------------- paths (arc-length tables, cached)
function arcTable(f, t0, t1, n) {
  const P = [], S = [];
  let s = 0, prev = null;
  for (let i = 0; i <= n; i++) {
    const p = f(t0 + (t1 - t0) * i / n);
    if (prev) s += Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]);
    P.push(p); S.push(s); prev = p;
  }
  return { P, S, total: s };
}
function tableAt(tb, sig, periodic) {
  const L = tb.total;
  if (periodic) sig = ((sig % L) + L) % L; else sig = clamp(sig, 0, L);
  let lo = 0, hi = tb.S.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (tb.S[m] <= sig) lo = m; else hi = m; }
  const f = (sig - tb.S[lo]) / Math.max(tb.S[hi] - tb.S[lo], 1e-9);
  const a = tb.P[lo], b = tb.P[hi];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}
function tangentAt(tb, sig, periodic) {
  const h = 2;
  const a = tableAt(tb, sig - h, periodic), b = tableAt(tb, sig + h, periodic);
  const l = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) || 1;
  return [(b[0] - a[0]) / l, (b[1] - a[1]) / l, (b[2] - a[2]) / l];
}
const cache = new Map();
function cached(key, mk) { if (!cache.has(key)) { if (cache.size > 64) cache.clear(); cache.set(key, mk()); } return cache.get(key); }

// stage floor: a meandering circle (counter-clockwise), starting at his worm's foot heading toward the viewer (-Y)
function stagePath(G, L) {
  const R0 = Math.max(300 * G.s, L / (1.7 * PI));
  const cx = R0, cy = 26 * G.s + 90 * G.s;
  const key = `stage:${R0.toFixed(3)}:${cy.toFixed(3)}`;
  const tb = cached(key, () => arcTable((ph) => {
    const r = R0 * (1 + 0.07 * Math.sin(3 * ph));
    return [cx + r * Math.cos(PI + ph), cy + r * Math.sin(PI + ph), 0];
  }, 0, 2 * PI, 4096));
  return { tb, periodic: true, cx, cy, R0 };
}
// desert: a gentle meander along +X; one Gaussian arch out of the sand at x = 0 (sand level z = 0)
const ARCH = { H: 250, D: 230, w: 470, X: 1100 };
function desertPath(G) {
  const s = G.s;
  return cached(`desert:${s.toFixed(4)}`, () => {
    const tb = arcTable((x) => [x, 70 * s * Math.sin(x / (520 * s)), -ARCH.D * s + (ARCH.H + ARCH.D) * s * Math.exp(-((x / (ARCH.w * s)) ** 2))],
      -9000 * s, 9000 * s, 9000);
    const sigAt = (x) => { const i = Math.round((x + 9000 * s) / (18000 * s) * 9000); return tb.S[clamp(i, 0, 9000)]; };
    return { tb, periodic: false, sigAt };
  });
}

// ---------------------------------------------------------------- the spine at time t
// Returns { points: [[x,y,z,rBound]...], swLong, swLong2 } in his Z-up millimetre frame, or null when off.
export function longSpine(t, P) {
  const len = +P.wormLength || 0, surf = +P.surfacing || 0, wave = +P.wave || 0;
  if (!(len > 0) && !(surf > 0)) return null;
  const G = hisGlobals(P), s = G.s;
  const L = longLengthMM(len > 0 ? len : 0.3, s);
  const ext = 20 * s, margin = 30 * s;
  const A = 70 * s * wave, lam = 760 * s, om = 2 * PI * 0.55;
  const waveAt = (u, env) => A * env * Math.sin(2 * PI * u / lam - om * t);
  const pts = [];
  const push = (p, d) => pts.push([p[0], p[1], p[2], Math.max(profile(Math.max(d, 0), G, L), 0) + margin]);
  if (surf > 0) {
    // ---- desert: the whole worm follows the head's path (phase = surfacing)
    const D = desertPath(G);
    const s0 = D.sigAt(-1100 * s), s1 = D.sigAt(1100 * s) + L;
    const sigH = s0 + clamp(surf, 0, 1) * (s1 - s0);
    const at = (d) => {
      const sig = sigH - d, p = tableAt(D.tb, sig, false), tg = tangentAt(D.tb, sig, false);
      const lh = Math.hypot(tg[0], tg[1]) || 1, lat = [-tg[1] / lh, tg[0] / lh, 0];
      const w = waveAt(d, easeBand(0, 300 * s, d));
      return [p[0] + lat[0] * w, p[1] + lat[1] * w, p[2]];
    };
    push(at(-ext), -ext);
    for (let i = 0; i < MAXC - 1; i++) { const d = L * i / (MAXC - 2); push(at(d), d); }
    const pk = kitSplinePack(pts, MAXC, [0, 0, 1]);
    const sHead = pk.aux[7];
    return { pk, swLong: [sHead, pk.length - sHead, 1, 0], swLong2: [0, 0, 0, 1] };
  }
  // ---- stage floor: his reared head and neck on a long body lying on the floor.
  // The shoulder that lays the body on the sand. Wide enough that the neck is his bend
  // continued, not a kink under the head.
  const R2 = 105 * s;
  const dFront = G.wormLen + R2 * PI / 2;
  const k = easeBand(0, 0.12, len);                  // lift: 0 = his pose on his plinth, 1 = lying on the floor
  const S = stagePath(G, L);
  const sigE = 80 * s * t;                           // the neck's foot travels along the path
  const pE = tableAt(S.tb, sigE, true), tE = tangentAt(S.tb, sigE, true);
  const angPath = Math.atan2(tE[1], tE[0]), angHis = -PI / 2;
  let dAng = angPath - angHis; dAng -= 2 * PI * Math.round(dAng / (2 * PI));
  const ang = angHis + k * dAng;
  const hdg = [Math.cos(ang), Math.sin(ang), 0], side = [-hdg[1], hdg[0], 0];
  const rE = profile(dFront, G, L);
  const Ehis = [0, 26 * s, -4];
  const Opath = [pE[0] + R2 * tE[0], pE[1] + R2 * tE[1], rE + R2];
  const O = [0, 1, 2].map((i) => Ehis[i] + (Opath[i] - Ehis[i]) * k);
  const la = G.lean * (1 - k), cl = Math.cos(la), sl = Math.sin(la);
  const world = (b) => {   // base frame (x, y, z) -> his world; lean about the base's Y axis as his rotateY
    const wx = b[0] * cl + b[2] * sl, wz = -b[0] * sl + b[2] * cl;
    return [O[0] + wx * side[0] - b[1] * hdg[0], O[1] + wx * side[1] - b[1] * hdg[1], O[2] + wz];
  };
  const front = (d) => { const yz = frontPose(d, G, R2); return world([0, yz[0], yz[1]]); };
  const E = front(dFront);
  const rot = k * dAng - dAng, cr = Math.cos(rot), sr = Math.sin(rot);   // the body turned with the head
  const body = (d) => {
    const u = d - dFront, sig = sigE - u;
    const p = tableAt(S.tb, sig, true), tg = tangentAt(S.tb, sig, true);
    const rx = p[0] - pE[0], ry = p[1] - pE[1];
    const tx = tg[0] * cr - tg[1] * sr, ty = tg[0] * sr + tg[1] * cr;
    const w = waveAt(u, easeBand(0, 260 * s, u));
    return [E[0] + rx * cr - ry * sr - ty * w, E[1] + rx * sr + ry * cr + tx * w, E[2] + profile(d, G, L) - rE];
  };
  const bendL = G.bendR * G.tilt;
  const dF = [-ext, 0, G.headLen, G.headLen + bendL / 3, G.headLen + 2 * bendL / 3, G.headLen + bendL, G.wormLen,
    G.wormLen + R2 * PI / 6, G.wormLen + R2 * PI / 3, dFront];
  for (const d of dF) push(front(d), d);
  const nB = MAXC - dF.length;
  for (let i = 1; i <= nB; i++) { const d = dFront + (L - dFront) * i / nB; push(body(d), d); }
  const pk = kitSplinePack(pts, MAXC, [0, 0, 1]);
  const sHead = pk.aux[7];
  const sink = 75 * s * easeBand(0, 0.08, len);
  return { pk, swLong: [sHead, pk.length - sHead, k, sink], swLong2: [S.cx, S.cy, 170 + (S.R0 + 350 * s - 170) * k, 0] };
}

// Per-segment tube sphere. Same centripetal Catmull-Rom (alpha 0.5, phantom ends 2*P1-P2) as kitSplinePack,
// then the shader hull B0 = a, B1 = a+b/3, B2 = a+b+c+d-(b+2*c+3*d)/3, B3 = a+b+c+d. Sphere = AABB mid,
// radius = half the space diagonal + max(0, max of the four .w). Slots past the last segment stay 0.
function chunkSpheres(ctrl, count, maxCtrl) {
  const out = new Float32Array(4 * maxCtrl);
  const at = (i) => [ctrl[4 * i], ctrl[4 * i + 1], ctrl[4 * i + 2], ctrl[4 * i + 3]];
  const sub = (u, v) => [u[0] - v[0], u[1] - v[1], u[2] - v[2], u[3] - v[3]];
  const add = (u, v) => [u[0] + v[0], u[1] + v[1], u[2] + v[2], u[3] + v[3]];
  const mul = (u, s) => [u[0] * s, u[1] * s, u[2] * s, u[3] * s];
  const len3 = (u) => Math.hypot(u[0], u[1], u[2]);
  const n = count | 0;
  for (let i = 0; i < n - 1 && i < maxCtrl; i++) {
    const P1 = at(i), P2 = at(i + 1);
    const P0 = i > 0 ? at(i - 1) : sub(mul(P1, 2), P2);
    const P3 = i + 2 < n ? at(i + 2) : sub(mul(P2, 2), P1);
    const t01 = Math.sqrt(Math.max(len3(sub(P1, P0)), 1e-6));
    const t12 = Math.sqrt(Math.max(len3(sub(P2, P1)), 1e-6));
    const t23 = Math.sqrt(Math.max(len3(sub(P3, P2)), 1e-6));
    const m1 = add(sub(P2, P1), mul(sub(mul(sub(P1, P0), 1 / t01), mul(sub(P2, P0), 1 / (t01 + t12))), t12));
    const m2 = add(sub(P2, P1), mul(sub(mul(sub(P3, P2), 1 / t23), mul(sub(P3, P1), 1 / (t12 + t23))), t12));
    const a = P1, b = m1;
    const c = sub(sub(add(mul(P1, -3), mul(P2, 3)), mul(m1, 2)), m2);
    const d = add(add(sub(mul(P1, 2), mul(P2, 2)), m1), m2);
    const B0 = a;
    const B1 = add(a, mul(b, 1 / 3));
    const B3 = add(add(a, b), add(c, d));
    const B2 = sub(B3, mul(add(b, add(mul(c, 2), mul(d, 3))), 1 / 3));
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity, mw = -Infinity;
    for (const B of [B0, B1, B2, B3]) {
      x0 = Math.min(x0, B[0]); y0 = Math.min(y0, B[1]); z0 = Math.min(z0, B[2]);
      x1 = Math.max(x1, B[0]); y1 = Math.max(y1, B[1]); z1 = Math.max(z1, B[2]);
      mw = Math.max(mw, B[3]);
    }
    out[4 * i] = 0.5 * (x0 + x1);
    out[4 * i + 1] = 0.5 * (y0 + y1);
    out[4 * i + 2] = 0.5 * (z0 + z1);
    out[4 * i + 3] = 0.5 * Math.hypot(x1 - x0, y1 - y0, z1 - z0) + Math.max(0, mw);
  }
  return out;
}

export function onFrameLong(ctx) {
  const r = longSpine(ctx.t || 0, ctx.params || {});
  if (!r) {
    ctx.setUniform('kitCount', 0);
    ctx.setUniform('swLong', [0, 0, 0, 0]);
    ctx.setUniform('kitBnd', new Float32Array(96));
    return;
  }
  ctx.setUniform('kitCtrl', r.pk.ctrl);
  ctx.setUniform('kitAux', r.pk.aux);
  ctx.setUniform('kitCount', r.pk.count);
  ctx.setUniform('kitBnd', chunkSpheres(r.pk.ctrl, r.pk.count, 24));
  ctx.setUniform('swLong', r.swLong);
  ctx.setUniform('swLong2', r.swLong2);
}

// ---------------------------------------------------------------- demos
export const LONG_ANIMATIONS = {
  length: {
    label: 'Length demo: the sculpture grows into a long worm and slithers', duration: 10, loop: true,
    update({ elapsed, set }) {
      const t = elapsed;
      set('wormLength', t < 0.8 ? 0 : 0.62 * easeBand(0.8, 6.0, t));
      set('wave', 0.5 * easeBand(2.0, 5.0, t));
      set('surfacing', 0);
    },
  },
  surfacing: {
    label: 'Surfacing demo: breach, arc, dive', duration: 10, loop: true,
    update({ elapsed, set }) {
      set('wormLength', 0.3);
      set('wave', 0.35);
      // t = 4.2 s lands on phase 0.50: the arch is centred, both ends under the sand
      set('surfacing', clamp(0.152 + 0.828 * elapsed / 10, 0.001, 1));
    },
  },
};

// ---------------------------------------------------------------- GLSL
// Part A: declarations, placed in the model GLSL right after his globals (before sw_globals()).
export const LONG_GLSL_DECL = /* glsl */ `
// ================================================================ long worm (phase 2) — declarations (sandworm/longworm.js)
#ifndef ENGINE_QUALITY
// stand-alone compile (the verification harness declares only his sliders): the phase-2 params are off
const float wormLength = 0.0, wave = 0.0, surfacing = 0.0;
vec4 kitCtrl[KIT_MAX_CTRL]; vec4 kitBnd[24]; vec4 kitAux[KIT_MAX_CTRL]; int kitCount; vec4 swLong, swLong2;
#endif
bool gLong, gSurf;                      // long-worm mode / desert (set by swF_globals from sw_globals)
float swSHead, swLtot, swLift, swSink, swD0, swRing0;
float gSwFloor;                         // paint -> material: 1 on the bare stage floor
float gSwMound;                         // sand: weight of the disturbed sand round a breach
void swF_globals();
float swF_profileR(float z);
float swF_ringPhase(float d);
float swF_reliefK(float z);
struct SwF { vec3 w; float fold; float lb; bool hit; vec3 c; vec3 T; };
SwF gSwFrame;                           // spine frame of the point sculpture() is shading
SwF swF_spine(vec3 p, float maxD);
float swF_ground(vec3 p, out SwF sw);
bool swF_baseNear(vec3 pb);
bool swF_wormFar(SwF sw);
float swF_post(float ground, float base, float worm);
vec3 swF_straightW(vec3 q);
vec3 swF_paintGround(vec3 q, vec3 wormCol, float dSkin);
`;

// Part B: definitions, placed after his sculpture() (uses wormStraight, outcrops, paint pieces ...).
export const LONG_GLSL = /* glsl */ `
// ================================================================ long worm (phase 2) — sandworm/longworm.js
bool swF_on() { return (wormLength > 0.0 || surfacing > 0.0) && kitCount >= 2 && swLong.y > 0.0; }
void swF_globals() {
  gLong = swF_on();
  gSurf = gLong && surfacing > 0.0;
  swSHead = swLong.x; swLtot = swLong.y; swLift = swLong.z; swSink = swLong.w;
  swD0 = max(0.76 * swLtot, wormLen + 90.0 * s);   // tail taper starts in the last quarter (from the maw)
  swRing0 = 0.40 * swLtot;                          // his spacing through the neck, then tighter toward the tail
}
// his profileR extended: his head swell, a long body, a tail that thins over the last quarter and closes as a cone past the tip
float swF_profileR(float z) {
  float d = wormLen - z;
  float t = easeBand(wormLen - 66.0 * s, wormLen - 12.0 * s, z);
  float tp = pow(easeBand(swD0, swLtot, d), 1.05);
  return bodyR * (1.0 - 0.72 * tp) + (headR - bodyR) * t - max(d - swLtot, 0.0);
}
// Ring spacing (mm) at distance d from the maw. His 11.5 through the head and the neck, then
// wider on the long body so a shingle is a plate and not a corduroy ridge, then tighter at the tail.
float swF_ringSpacing(float d) {
  float c0 = 11.5 * s, cB = 40.0 * s, cT = 16.0 * s;
  float d0 = wormLen, d1 = wormLen + 120.0 * s;
  float d2 = max(0.78 * swLtot, d1 + 1.0);
  if (d <= d0) return c0;
  if (d < d1) return mix(c0, cB, (d - d0) / max(d1 - d0, 1.0));
  if (d < d2) return cB;
  return mix(cB, cT, clamp((d - d2) / max(swLtot - d2, 1.0), 0.0, 1.0));
}
// phase = integral dd / spacing, so creases stay continuous where the spacing changes
float swF_ringPhase(float d) {
  float c0 = 11.5 * s, cB = 40.0 * s, cT = 16.0 * s;
  float d0 = wormLen, d1 = wormLen + 120.0 * s;
  float d2 = max(0.78 * swLtot, d1 + 1.0);
  float Ltot = max(swLtot, d2 + 1.0);
  float ph = min(d, d0) / c0;
  if (d > d0) {
    float x1 = min(d, d1);
    float span = max(d1 - d0, 1.0), dc = cB - c0;
    float cAt = c0 + dc * (x1 - d0) / span;
    ph += span / dc * log(cAt / c0);
  }
  if (d > d1) ph += (min(d, d2) - d1) / cB;
  if (d > d2) {
    float span = max(Ltot - d2, 1.0), dc = cT - cB;
    float x3 = min(d, Ltot);
    float cAt = cB + dc * (x3 - d2) / span;
    ph += span / dc * log(max(cAt, 1.0) / cB);
    if (d > Ltot) ph += (d - Ltot) / cT;
  }
  return ph;
}
// Same relief as the head, shrinking only as the tail thins. A boost here turned the slump into
// cobbles; swF_macroHide is what deepens the rings.
float swF_reliefK(float z) {
  return clamp(swF_profileR(z) / bodyR, 0.15, 1.15);
}

// ---- the spine frame (struct SwF { w, fold, lb, hit, c } is declared with the prototypes)
// p (his mm) -> his straight-worm coordinates w, the curvature step factor, and a lower bound of the distance to
// the worm (centreline distance - radius bound). Chunks whose bound exceeds maxD are skipped (hit = false).
SwF swF_spine(vec3 p, float maxD) {
  // chunk spheres in kitBnd; far chunks never build their cubic
  KitSpine sp = kit_splineClosestB(p, kitCtrl, kitAux, kitBnd, kitCount, maxD);
  SwF r;
  r.lb = sp.d - sp.r; r.hit = sp.seg >= 0; r.c = sp.c; r.fold = 1.0; r.w = vec3(0.0, 0.0, -1e5);
  r.T = vec3(0.0, 0.0, 1.0);
  if (!r.hit) return r;
  vec3 q = p - sp.c;
  float along = dot(q, sp.T);           // non-zero only past the two ends
  vec4 a, b, c, d;
  kit_crSeg(kitCtrl, kitCount, sp.seg, a, b, c, d);
  vec3 v1 = kit_crTan(b, c, d, sp.t).xyz, a2 = kit_crAcc(c, d, sp.t).xyz;
  float vv = max(dot(v1, v1), 1e-9);
  vec3 kap = (a2 - v1 * (dot(v1, a2) / vv)) / vv;   // curvature vector
  // his foldScale generalised: the straight domain is stretched on the inside of every bend
  r.fold = clamp(1.0 - dot(q - along * sp.T, kap), 0.3, 1.0);
  float z = wormLen - (sp.s - swSHead) - along;
  // his sideways S in the rising body, faded out as the worm leaves the plinth
  float x = dot(q, sp.B) - (1.0 - swLift) * 6.0 * s * sin(pi * clamp(z / z0, 0.0, 1.3));
  r.w = vec3(x, dot(q, sp.N), z);
  r.T = sp.T;
  return r;
}
vec3 swF_straightW(vec3 q) { return swF_spine(q, 1e20).w; }

// ---- desert floor: long low dunes and his wind ripples (scaled x8), mound + crater where the body breaks through
float swF_rip(vec3 p) {                 // his ripples() without the plinth's worm-foot fade
  float warp = 2.6 * wf(p, 24.0) + 1.2 * wf(p + vec3(5, 2, 8), 9.0);
  float u = (p.x * 0.42 + p.y * 0.91 + warp) / 5.2;
  float f = fract(u);
  float tri = f < 0.72 ? f / 0.72 : (1.0 - f) / 0.28;
  float ripOn = 0.55 + 0.45 * easeBand(-0.4, 0.4, wf(p + vec3(9, 1, 4), 40.0));
  return 0.85 * ripOn * easeBand(0.0, 1.0, tri);
}
float swF_dunes(vec2 xy) { return 16.0 * s * wf(vec3(xy, 0.0), 1500.0 * s); }
// low sand on the stage, so the length view is not a flat disc
float swF_stageH(vec2 xy) {
  return 1.6 * s * swF_rip(vec3(xy, 0.0) / (4.5 * s)) + 1.1 * s * wf(vec3(xy, 0.0), 70.0 * s);
}
// Heap, slide and crater where the spine crosses the dune. The heap sits just outside the hide;
// sand in the hole is pushed down. Both crossings of an arch get one, because each is the closest
// spine point for the sand around it.
float swF_sand(vec3 p, SwF sw) {
  float dun = swF_dunes(p.xy);
  float m = 0.0; gSwMound = 0.0;
  if (sw.hit) {
    float rad = max(swF_profileR(sw.w.z), 8.0 * s);
    float depth = dun - sw.c.z;                         // > 0: spine buried under the dune
    float cross = exp(-square(depth / (1.05 * rad)));   // on only at a breach
    float dt = length(sw.w.xy);
    float ring = exp(-square((dt - 1.45 * rad) / (0.85 * rad)));
    float hole = exp(-square(dt / (0.62 * rad)));
    vec2 th = sw.T.xy;
    float tl = length(th);
    th = tl > 1e-3 ? th / tl : vec2(1.0, 0.0);
    vec2 rel = (p.xy - sw.c.xy) / rad;
    float slide = exp(-square((dot(rel, th) - 1.15) / 1.35)) * exp(-square(dot(rel, vec2(-th.y, th.x)) / 1.15));
    float grain = 1.0 + 0.22 * wf(p, 26.0 * s);
    m = cross * rad * (2.0 * ring * grain + 1.3 * slide - 0.55 * hole);
    gSwMound = cross * (0.55 * ring + 0.85 * exp(-square(max(dt - 0.4 * rad, 0.0) / (1.9 * rad))));
  }
  float h = dun + (1.0 - 0.75 * gSwMound) * 7.0 * s * swF_rip(vec3(p.xy, 0.0) / (8.0 * s));
  return (p.z - h - m) * 0.28;          // heap slopes ~2.5: keep the returned gradient under 1
}

// The long-mode scene (his frame, mm), in three steps around his sculpture() (which keeps ONE wormStraight /
// outcrops call site, so the shader does not grow): the floor or sand + the spine lookup; whether his sinking
// plinth is near; the union. The worm is his wormStraight(sw.w) * sw.fold, or the chunk bound sw.lb when far
// (lb carries a 30 s margin over the profile).
float swF_ground(vec3 p, out SwF sw) {
  sw = swF_spine(p, 260.0 * s);
  gSwFrame = sw;
  // stage ripples are gentle (slope < 0.5); 0.9 keeps the march inside the true distance
  return gSurf ? swF_sand(p, sw) : (p.z - swF_stageH(p.xy)) * 0.9;
}
bool swF_baseNear(vec3 pb) {           // his plinth + hoodoos, sinking into the stage as the worm leaves them
  return swLift < 1.0 && length(max(abs(pb - vec3(0.0, -4.0, 25.0)) - vec3(112.0, 112.0, 25.0), 0.0)) < 8.0;
}
bool swF_wormFar(SwF sw) { return !sw.hit || sw.lb >= 14.0 * s + 2.0 * gFoot; }

// Same hide as the sculpture, continued by arc length. His shingle() is the ring: tucked under the
// ring above, a proud lip, then the crease. Each ring is 13 flat plates with a crack at the seam
// (hideParts' phase, without the grit warp — that warp is what read as cobbles). Zero on the lip,
// full by the end of the neck, then shrinking with the radius. Ring spacing still closes toward
// the tail, so the plates overlap more there.
// Displacement is true millimetres. The field is ~0.25 per mm and these slopes stay under ~2,
// so subtracting 0.25 * disp does not overstep.
float swF_macroHide(vec3 w) {
  float d = wormLen - w.z;
  float spacing = swF_ringSpacing(d);
  // his own shingle is ~4.2 mm. Add the rest so a wider ring keeps the same overlap ratio,
  // and add nothing on the head where the spacing is still his.
  float extra = max(0.34 * spacing - 4.4 * s, 0.0);
  float rad = clamp(swF_profileR(w.z) / bodyR, 0.18, 1.0);
  if (extra * rad <= 0.001) return 0.0;
  float phase = ringPhase(w);
  float f = fract(phase);
  float ringN = floor(phase);
  float ang = atan(w.y, w.x);
  float u = ang / tau * 13.0 + 7.0 * hash1(ringN, 9.0) + 0.22 * sin(3.0 * ang + 1.7 * ringN);
  float fu = fract(u);
  float plateW = tau * max(swF_profileR(w.z), 8.0 * s) / 13.0;
  float seamD = min(fu, 1.0 - fu) * plateW;
  float bevel = clamp(seamD / (0.18 * plateW + 0.4 * s), 0.0, 1.0);
  float ringEdge = clamp(min(f, 1.0 - f) / 0.22, 0.0, 1.0);
  float hp = hash1(floor(u) + 3.0, ringN * 7.0 + 1.0);
  float facet = (hp - 0.5) * 0.16 * extra;                         // flat step, wide bevel
  float bed = (hash1(ringN, 4.0) - 0.4) * 0.22 * extra;
  return (extra * shingle(f) + (facet + bed) * bevel * ringEdge) * rad;
}
float swF_post(float ground, float base, float worm) {
  float wrm = worm;
  // only the real hide (not the far chunk bound, which must stay a lower bound)
  if (gSwFrame.hit && worm < 8.0 * s && worm > -24.0 * s) {
    wrm = worm - 0.25 * swF_macroHide(gSwFrame.w) * max(gSwFrame.fold, 0.35);
  }
  return unionRound(min(ground, base), wrm, gSurf ? 5.0 * s : 3.0 * s);
}

// Body colour past the lip: his paint, with the shingle lit and the ring crease / plate crack darkened
// the way paint() does it (sandstone * (0.6 + 0.3 * shingle) * (1 - 0.4 * crack)). The lip stays his.
vec3 swF_bodyColour(vec3 col, vec3 q) {
  SwF sw = swF_spine(q, 40.0 * s);
  if (!sw.hit || sw.lb > 3.0 * s) return col;
  float d = wormLen - sw.w.z;
  float k = easeBand(wormLen * 0.05, wormLen * 0.28, d);
  if (k <= 0.001) return col;
  float phase = ringPhase(sw.w);
  float f = fract(phase);
  float ringN = floor(phase);
  float ang = atan(sw.w.y, sw.w.x);
  float u = ang / tau * 13.0 + 7.0 * hash1(ringN, 9.0) + 0.22 * sin(3.0 * ang + 1.7 * ringN);
  float fu = fract(u);
  float sh = shingle(f);
  float crease = smoothstep(0.34, 0.02, min(f, 1.0 - f));
  float seam = smoothstep(0.18, 0.0, min(fu, 1.0 - fu));
  vec3 hide = col * (0.68 + 0.52 * sh) * (1.0 - 0.74 * max(crease, 0.7 * seam));
  hide *= 0.88 + 0.20 * hash1(ringN, 4.0);          // one sandstone step per ring, not a blotch
  return mix(col, hide, k);
}
// ground colours: his plinth while it is still up, a large sand stage, or desert sand
vec3 swF_paintGround(vec3 q, vec3 wormCol, float dSkin) {
  float onWorm = 1.0 - easeBand(4.0 * s, 9.0 * s, dSkin);
  vec3 groundCol;
  gSwFloor = 0.0;
  wormCol = swF_bodyColour(wormCol, q);
  if (gSurf) {
    SwF sw = swF_spine(q, 260.0 * s);
    swF_sand(q, sw);                    // -> gSwMound
    float rip = swF_rip(vec3(q.xy, 0.0) / (8.0 * s));
    groundCol = duneSand * (0.9 + 0.06 * wf(vec3(q.xy, 0.0), 300.0 * s) + 0.05 * easeBand(0.2, 0.6, rip) * (1.0 - gSwMound));
    // disturbed sand: darker, slightly redder, heaped round each breach
    vec3 disturbed = duneSand * vec3(0.62, 0.54, 0.44) * (0.9 + 0.12 * wf(q, 14.0 * s));
    groundCol = mix(groundCol, disturbed, clamp(gSwMound, 0.0, 1.0));
    onWorm *= easeBand(-2.0 * s, 2.0 * s, q.z - swF_dunes(q.xy) + 2.0 * s * (1.0 - onWorm));
  } else {
    vec3 qb = q + vec3(0.0, 0.0, swSink);
    if (swLift < 1.0 && q.z > 0.3 && length(max(abs(qb - vec3(0.0, -4.0, 25.0)) - vec3(112.0, 112.0, 25.0), 0.0)) < 2.0) {
      // his plinth colours (paint(), the base part)
      vec3 ground = duneSand * (0.92 + 0.05 * wf(qb, 40.0) + 0.03 * sGround * easeBand(0.2, 0.6, ripples(qb)));
      vec3 rockCol = rockBase * (0.82 + 0.18 * (0.5 + 0.5 * wf(vec3(qb.x, qb.y, qb.z * 3.0), 5.0)));
      float rim = easeBand(-0.6, 0.6, length(vec2(qb.x / 98.0, (qb.y + 4.0) / 90.0)) * 90.0 - 87.0);
      vec3 strata = strataBase * (0.85 + 0.15 * sin(qb.z * 2.4 + 1.5 * wf(qb, 30.0)));
      groundCol = mix(mix(ground, rockCol, easeBand(2.0, -1.0, outcropShapesLod(qb, gLod).x)), strata, rim * easeBand(groundZ - 1.0, groundZ - 3.0, qb.z));
    } else {
      // large sand stage. Distance fade is the fog in swF_env, not a hard disc.
      float rip = swF_rip(vec3(q.xy, 0.0) / (5.0 * s));
      groundCol = duneSand * (0.50 + 0.08 * wf(vec3(q.xy, 0.0), 140.0 * s) + 0.06 * rip);
      SwF sw = swF_spine(q, 180.0 * s);
      if (sw.hit) {
        float gap = length(sw.w.xy) - swF_profileR(sw.w.z);
        groundCol *= 1.0 - 0.18 * exp(-square(max(gap, 0.0) / (26.0 * s)));
      }
    }
  }
  return mix(groundCol, wormCol, onWorm);
}
// material extras: the stage glow on the floor (his atmosphere() pool, which a solid floor would hide)
void swF_material(vec3 q, inout Mat m) {
  if (gSurf || gSwFloor <= 0.0) return;
  float r = length(q.xy - swLong2.xy) / max(swLong2.z, 1.0);
  m.emissive = vec3(1.0, 0.72, 0.42) * 0.045 * exp(-r * r) * gSwFloor;
}
// clip range in our frame (metres, Y up). The floor is much larger than the frame; fog eats the horizon.
bool swF_bounds(vec3 ro, vec3 rd, out float t0, out float t1) {
  if (surfacing > 0.0) return engineBoxClip(ro, rd, vec3(-80.0, -1.2, -80.0), vec3(80.0, 4.0, 80.0), t0, t1);
  return engineBoxClip(ro, rd, vec3(-80.0, -0.08, -80.0), vec3(80.0, 1.4, 80.0), t0, t1);
}
// Stage: studio key kept, fog dissolves the sand into the void. Desert: low sun, dim fill, a readable shadow.
void swF_env(inout Env e) {
  if (!gSurf) {
    // the desert shot's haze, over the studio key: the floor fades into a sky instead of a black void
    e.fogColor = vec3(0.80, 0.71, 0.58);
    e.fogDensity = 0.045;
    e.fogHeight = 0.0;
    e.fogFalloff = 0.6;
    e.sunScatter = 0.22;
    e.vignette = 0.12;
    return;
  }
  e.sunColor = vec3(3.2, 2.55, 1.85);
  e.skyColor = vec3(0.16, 0.20, 0.28);             // dim fill: the cast shadow stays a dark shape
  e.bounceColor = vec3(0.40, 0.30, 0.18) * 0.20;
  e.fogColor = vec3(0.80, 0.71, 0.58);
  e.fogDensity = 0.028; e.fogHeight = 0.0; e.fogFalloff = 0.6;
  e.sunScatter = 0.28; e.vignette = 0.12;
  e.shadowSoftness = 42.0;                         // k ~ 168, a hard enough edge to read at 1080p
}
vec4 swF_atmos(vec3 ro, vec3 rd, float tHit, Env e) {
  if (tHit < 1e8) return vec4(0.0);
  float h = max(rd.y, 0.0);
  vec3 sky = mix(vec3(0.86, 0.74, 0.58), vec3(0.28, 0.43, 0.66), pow(h, 0.5));
  sky += e.sunColor * 0.2 * pow(max(dot(rd, normalize(e.sunDir)), 0.0), 32.0);
  return vec4(sky, 1.0);
}
`;
