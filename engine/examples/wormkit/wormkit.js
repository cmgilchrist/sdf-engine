// Detailed worm kit (JS side). A worm is one spine (a centripetal Catmull-Rom spline through up to 24 points, tail -> head)
// that carries the sandworm sculpture's hide along its whole length: ring strata, shingled plates (each its own instance
// with hashed size, tilt, wear and crack), and at the head the sculpture's maw: rim blocks, tooth rings and needle rings.
// All of it is domain repetition in spine space, so the shader cost does not grow with the number of components.
// GLSL: wormkit.glsl.js (wormKitGlsl) + wormkit.maw.glsl.js, in this folder. README.md here is the cold-read guide.
//
//   const wk = createWormKit({ obj: 'worm' });                  // world object id (its worldFade / footprint index)
//   createWorld({ objects: [{ id: 'worm', fn: wk.fn, shadowFn: wk.shadowFn, bound: wk.initialBound }] })
//   glsl: ... SDFKIT_CORE, SDFKIT_BOUNDS, SDFKIT_SPLINE, DEFORM_BREATHE_GLSL, WORLDPERF_HELPERS, ${wk.glsl} ...
//   material(): if (id >= 10.0 && id < 20.0) { wkMaterial(id, pos, n, m); return; }
//   scene.uniforms: { ...wk.uniforms }
//   per frame: const w = wk.update(points, { gape, breaths, breathWeight, breathDepth });
//              world.set('worm', { pos: [0, 0, 0], quat: quat.identity(), bound: w.bound }); wk.upload(ctx.setUniform);
// points: [{ x, y, z, r, arc, rest? }] tail -> head (2..24). r is the deformed radius (breath swell and swallow bulge baked in);
// rest is the radius without them (the plates part by r / rest); arc is 0 at the tail, 1 at the head (material position).
// The head end of the spline is the lip plane of the maw.
import { breathMaw, breathRim01 } from '../../motion/index.js';
import { wormKitGlsl } from './wormkit.glsl.js';
import { wkMawCounts } from './wormkit.maw.glsl.js';

const MAXC = 24;

const DEFAULTS = {
  obj: 'worm',            // world object id (WORLD_OBJ_<obj>)
  prefix: 'wk',           // uniform / function prefix is fixed to wk (one detailed worm per shader)
  platesAround: 13,       // plates per ring (the sculpture's 13)
  ringBody: 0.32,         // ring spacing on the body, in rest radii
  ringHead: 0.21,         // ring spacing behind the lip (the sculpture's 11.5 mm on a 55 mm head)
  headRun: 3.0,           // the spacing blends from head to body over this many head radii
  ringScale: 1,           // ring-count multiplier (scaling tests); update({ ringScale }) multiplies it
  needleScale: 1,         // needle count multiplier (1 = the sculpture's 104)
  ray: 1,                 // 1 per-ray segment culling (needs wkSceneRay in the sceneRay hook), 0 off (A/B)
  lod: 1,                 // 1 footprint LOD on, 0 full detail at every distance (A/B); update({ lod: 0 }) also turns it off
  length: null,           // material length of the body (m); default: the polyline length of the first update
};

const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

// Allocation-free spline packing (runs every frame; no garbage, so no collector pauses). Same maths as kitSplinePack in
// engine/core (sdfkit.glsl.js): centripetal Catmull-Rom in power form, double-reflection rotation-minimising frames, Gauss arc length.
// P: Float64Array(4 * n) (xyz, radius). S: Float64Array(16) scratch = a, b, c, d (vec4 each) of segment i.
function crSeg(P, n, i, S) {
  const i1 = 4 * i, i2 = 4 * (i + 1);
  for (let k = 0; k < 4; k++) {
    const p1 = P[i1 + k], p2 = P[i2 + k];
    S[k] = i > 0 ? P[i1 - 4 + k] : 2 * p1 - p2;            // P0 (phantom at the tail)
    S[4 + k] = i + 2 < n ? P[i2 + 4 + k] : 2 * p2 - p1;     // P3 (phantom at the head)
  }
  const t01 = Math.sqrt(Math.max(Math.hypot(P[i1] - S[0], P[i1 + 1] - S[1], P[i1 + 2] - S[2]), 1e-6));
  const t12 = Math.sqrt(Math.max(Math.hypot(P[i2] - P[i1], P[i2 + 1] - P[i1 + 1], P[i2 + 2] - P[i1 + 2]), 1e-6));
  const t23 = Math.sqrt(Math.max(Math.hypot(S[4] - P[i2], S[5] - P[i2 + 1], S[6] - P[i2 + 2]), 1e-6));
  for (let k = 0; k < 4; k++) {
    const p0 = S[k], p1 = P[i1 + k], p2 = P[i2 + k], p3 = S[4 + k];
    const m1 = (p2 - p1) + t12 * ((p1 - p0) / t01 - (p2 - p0) / (t01 + t12));
    const m2 = (p2 - p1) + t12 * ((p3 - p2) / t23 - (p3 - p1) / (t12 + t23));
    S[8 + k] = -3 * p1 + 3 * p2 - 2 * m1 - m2;   // c
    S[12 + k] = 2 * p1 - 2 * p2 + m1 + m2;       // d
    S[k] = p1;                                   // a
    S[4 + k] = m1;                               // b
  }
}
// End tangents of segment i for the shader (wk_spine builds the cubic from them with mul / add only). Same formula as crSeg,
// but from the uploaded float32 points C and rounded to float32 at every step, the way the shader used to compute it.
function crTan(C, n, i, TA, TB) {
  const f = Math.fround, i1 = 4 * i, i2 = 4 * (i + 1);
  const p0 = (k) => i > 0 ? C[i1 - 4 + k] : f(f(2 * C[i1 + k]) - C[i2 + k]);
  const p3 = (k) => i + 2 < n ? C[i2 + 4 + k] : f(f(2 * C[i2 + k]) - C[i1 + k]);
  const len = (x, y, z) => f(Math.sqrt(f(f(f(x * x) + f(y * y)) + f(z * z))));
  const knot = (l) => f(Math.sqrt(Math.max(l, f(1e-6))));
  const t01 = knot(len(f(C[i1] - p0(0)), f(C[i1 + 1] - p0(1)), f(C[i1 + 2] - p0(2))));
  const t12 = knot(len(f(C[i2] - C[i1]), f(C[i2 + 1] - C[i1 + 1]), f(C[i2 + 2] - C[i1 + 2])));
  const t23 = knot(len(f(p3(0) - C[i2]), f(p3(1) - C[i2 + 1]), f(p3(2) - C[i2 + 2])));
  const t02 = f(t01 + t12), t13 = f(t12 + t23);
  for (let k = 0; k < 4; k++) {
    const q0 = p0(k), q1 = C[i1 + k], q2 = C[i2 + k], q3 = p3(k), e = f(q2 - q1);
    TA[i1 + k] = f(e + f(t12 * f(f(f(q1 - q0) / t01) - f(f(q2 - q0) / t02))));
    TB[i1 + k] = f(e + f(t12 * f(f(f(q3 - q2) / t23) - f(f(q3 - q1) / t13))));
  }
}
const ev = (S, k, t) => S[k] + t * (S[4 + k] + t * (S[8 + k] + t * S[12 + k]));
const tan = (S, k, t) => S[4 + k] + t * (2 * S[8 + k] + 3 * t * S[12 + k]);
const speed = (S, t) => Math.hypot(tan(S, 0, t), tan(S, 1, t), tan(S, 2, t));
function segArc(S) { const g = 0.7745966692; return 0.5 * (0.5555555556 * (speed(S, 0.5 * (1 - g)) + speed(S, 0.5 * (1 + g))) + 0.8888888889 * speed(S, 0.5)); }
// distance from hull point (x, y, z) to the chord P[i]..P[i+1]
function chordDist(P, i, x, y, z) {
  const ax = P[4 * i], ay = P[4 * i + 1], az = P[4 * i + 2];
  const bx = P[4 * i + 4] - ax, by = P[4 * i + 5] - ay, bz = P[4 * i + 6] - az;
  const px = x - ax, py = y - ay, pz = z - az, L2 = bx * bx + by * by + bz * bz;
  const h = L2 > 1e-12 ? clamp((px * bx + py * by + pz * bz) / L2, 0, 1) : 0;
  return Math.hypot(px - bx * h, py - by * h, pz - bz * h);
}

/** Run-time switches from the page URL (scaling / A-B probes, no recompile): ?wkRings=<ring multiplier> ?wkLod=0 ?wkPlates=<n>. */
export function wormKitUrlOptions() {
  const q = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
  const o = {};
  if (+q.get('wkRings') > 0) o.ringScale = +q.get('wkRings');
  if (q.get('wkLod') === '0') o.lod = 0;
  if (q.get('wkRay') === '0') o.ray = 0;
  if (q.get('wkHide') === '1') o.hide = 1;
  if (+q.get('wkPlates') > 2) o.platesAround = Math.round(+q.get('wkPlates'));
  return o;
}

export function createWormKit(opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const ctrl = new Float32Array(4 * MAXC), aux = new Float32Array(4 * MAXC), seg = new Float32Array(4 * MAXC), kap = new Float32Array(4 * MAXC);
  const tanA = new Float32Array(4 * MAXC), tanB = new Float32Array(4 * MAXC);
  const vals = {
    wkCtrl: ctrl, wkAux: aux, wkSeg: seg, wkKap: kap, wkTanA: tanA, wkTanB: tanB, wkCount: 0,
    wkShape: [1, o.platesAround, 0.3, o.lod], wkMaw: [0.5, 1, 0, o.needleScale], wkBreath: [0, 0, 0, 0],
  };
  let matLen = o.length;
  let last = { rings: 0, headR: 0.5 };
  const P = new Float64Array(4 * MAXC), S = new Float64Array(16);
  const arc = new Float64Array(MAXC), rest = new Float64Array(MAXC), ph = new Float64Array(MAXC);
  const bound = { center: [0, 0, 0], radius: 1 }, result = { bound, rings: 0, headR: 0, length: 0 };

  /** Pack one frame. Returns { bound: { center, radius }, rings, headR, length }. */
  function update(points, inp = {}) {
    const n = points.length;
    if (n < 2 || n > MAXC) throw new Error(`wormkit: need 2..${MAXC} spine points, got ${n}`);
    ctrl.fill(0); aux.fill(0); kap.fill(0); tanA.fill(0); tanB.fill(0);
    let poly = 0;
    for (let i = 0; i < n; i++) {
      const q = points[i];
      P[4 * i] = q.x; P[4 * i + 1] = q.y; P[4 * i + 2] = q.z; P[4 * i + 3] = Math.max(q.r, 1e-3);
      for (let k = 0; k < 4; k++) ctrl[4 * i + k] = P[4 * i + k];
      if (i) poly += Math.hypot(P[4 * i] - P[4 * i - 4], P[4 * i + 1] - P[4 * i - 3], P[4 * i + 2] - P[4 * i - 2]);
    }
    // material arc (m from the tail) of every point: the rings ride on the material, not on the stretched curve
    if (!matLen) matLen = poly;
    const Lm = inp.length || matLen;
    let bodyR = 0;
    for (let i = 0; i < n; i++) {
      const q = points[i];
      arc[i] = (q.arc != null ? q.arc : i / (n - 1)) * Lm;
      rest[i] = Math.max(q.rest != null ? q.rest : q.r, 1e-3);
      bodyR = Math.max(bodyR, rest[i]);
    }
    const headR = rest[n - 1];
    const ringScale = (o.ringScale || 1) * (inp.ringScale || 1);
    // ring spacing (m) at material position m: the sculpture's tight rings behind the lip, wider plates on the body
    const spacing = (m, r) => {
      const fromHead = arc[n - 1] - m;
      const k = o.ringHead + (o.ringBody - o.ringHead) * smooth(0.4 * headR, o.headRun * headR, fromHead);
      // toward the thin tail the rings close up, but not below 0.45 of the body radius (they would be sub-pixel)
      return Math.max(k * Math.max(r, 0.45 * bodyR) / ringScale, 1e-3);
    };
    // ring phase: integral of dm / spacing (4 sub-steps per span), 0 at the tail, rising to the head
    ph[0] = 0;
    for (let i = 1; i < n; i++) {
      let acc = 0;
      for (let k = 0; k < 4; k++) {
        const u = (k + 0.5) / 4;
        acc += 1 / spacing(arc[i - 1] + (arc[i] - arc[i - 1]) * u, rest[i - 1] + (rest[i] - rest[i - 1]) * u);
      }
      ph[i] = ph[i - 1] + acc * (arc[i] - arc[i - 1]) / 4;
    }
    // per segment: chord deviation of the curve (Bezier hull), the largest radius on it plus the relief / maw pad
    seg.fill(0);
    let cx = 0, cy = 0, cz = 0;
    for (let i = 0; i < n; i++) { cx += P[4 * i]; cy += P[4 * i + 1]; cz += P[4 * i + 2]; }
    cx /= n; cy /= n; cz /= n;
    let rad = 0, len = 0;
    // rotation-minimising normal at the tail: up (0, 1, 0) without its tangent part
    crSeg(P, n, 0, S);
    let tx = S[4], ty = S[5], tz = S[6], tl = Math.hypot(tx, ty, tz) || 1;
    tx /= tl; ty /= tl; tz /= tl;
    let nx = -ty * tx, ny = 1 - ty * ty, nz = -ty * tz, nl = Math.hypot(nx, ny, nz);
    if (nl < 1e-4) { nx = 1; ny = 0; nz = 0; nl = 1; }
    nx /= nl; ny /= nl; nz /= nl;
    aux[0] = nx; aux[1] = ny; aux[2] = nz; aux[3] = 0;
    for (let i = 0; i < n; i++) {
      let dev = 0, rmax = P[4 * i + 3];
      if (i < n - 1) {
        crSeg(P, n, i, S);
        crTan(ctrl, n, i, tanA, tanB);
        // Bezier hull B1 = a + b/3, B2 = B3 - (b + 2c + 3d)/3: the curve and its radius stay inside it
        for (let h = 0; h < 2; h++) {
          const B = (k) => h === 0 ? S[k] + S[4 + k] / 3
            : S[k] + S[4 + k] + S[8 + k] + S[12 + k] - (S[4 + k] + 2 * S[8 + k] + 3 * S[12 + k]) / 3;
          dev = Math.max(dev, chordDist(P, i, B(0), B(1), B(2)));
          rmax = Math.max(rmax, B(3));
        }
        rmax = Math.max(rmax, P[4 * i + 7]);
        // transport the normal across the segment (8 sub-steps) and accumulate arc length
        let x0 = S[0], y0 = S[1], z0 = S[2];
        let t0x = tan(S, 0, 0), t0y = tan(S, 1, 0), t0z = tan(S, 2, 0), l0 = Math.hypot(t0x, t0y, t0z) || 1;
        t0x /= l0; t0y /= l0; t0z /= l0;
        for (let k = 1; k <= 8; k++) {
          const tt = k / 8;
          const x1 = ev(S, 0, tt), y1 = ev(S, 1, tt), z1 = ev(S, 2, tt);
          let t1x = tan(S, 0, tt), t1y = tan(S, 1, tt), t1z = tan(S, 2, tt);
          const l1 = Math.hypot(t1x, t1y, t1z) || 1; t1x /= l1; t1y /= l1; t1z /= l1;
          const vx = x1 - x0, vy = y1 - y0, vz = z1 - z0, c1 = vx * vx + vy * vy + vz * vz;
          if (c1 > 1e-12) {
            const kn = (2 / c1) * (vx * nx + vy * ny + vz * nz), kt = (2 / c1) * (vx * t0x + vy * t0y + vz * t0z);
            const rx = nx - kn * vx, ry = ny - kn * vy, rz = nz - kn * vz;
            const wx = t1x - (t0x - kt * vx), wy = t1y - (t0y - kt * vy), wz = t1z - (t0z - kt * vz), c2 = wx * wx + wy * wy + wz * wz;
            if (c2 > 1e-12) { const k2 = (2 / c2) * (wx * rx + wy * ry + wz * rz); nx = rx - k2 * wx; ny = ry - k2 * wy; nz = rz - k2 * wz; }
            else { nx = rx; ny = ry; nz = rz; }
          }
          const dn = nx * t1x + ny * t1y + nz * t1z;
          nx -= dn * t1x; ny -= dn * t1y; nz -= dn * t1z;
          const ln = Math.hypot(nx, ny, nz) || 1; nx /= ln; ny /= ln; nz /= ln;
          x0 = x1; y0 = y1; z0 = z1; t0x = t1x; t0y = t1y; t0z = t1z;
        }
        len += segArc(S);
        // curvature vector at both ends of the segment; each spine point keeps the mean of its two sides (continuous in the shader)
        for (let e = 0; e < 2; e++) {
          const vx = tan(S, 0, e), vy = tan(S, 1, e), vz = tan(S, 2, e);
          const ax = 2 * S[8] + 6 * e * S[12], ay = 2 * S[9] + 6 * e * S[13], az = 2 * S[10] + 6 * e * S[14];
          const vv = Math.max(vx * vx + vy * vy + vz * vz, 1e-9), va = (vx * ax + vy * ay + vz * az) / vv;
          const j = 4 * (i + e), w = (i + e === 0 || i + e === n - 1) ? 1 : 0.5;
          kap[j] += w * (ax - vx * va) / vv; kap[j + 1] += w * (ay - vy * va) / vv; kap[j + 2] += w * (az - vz * va) / vv;
        }
        aux[4 * i + 4] = nx; aux[4 * i + 5] = ny; aux[4 * i + 6] = nz; aux[4 * i + 7] = len;
        // plates and lips stand up to half a plate unit proud (wk_reliefMax); the head segments carry the rim flare at full gape
        const pu = Math.max(spacing(arc[i], rest[i]), spacing(arc[i + 1], rest[i + 1]));
        const nearHead = arc[n - 1] - arc[i + 1] < 1.2 * headR + 1e-6;
        rmax = rmax + 0.55 * pu + (nearHead ? 0.22 * headR : 0) + 0.01;
      }
      seg[4 * i] = dev; seg[4 * i + 1] = rmax; seg[4 * i + 2] = ph[i]; seg[4 * i + 3] = rest[i];
      rad = Math.max(rad, Math.hypot(P[4 * i] - cx, P[4 * i + 1] - cy, P[4 * i + 2] - cz) + (i < n - 1 ? rmax + dev : P[4 * i + 3] * 1.3));
    }
    vals.wkCount = o.hide ? 0 : n;   // hide: no segments, the worm is never hit (baseline probes)
    const W = vals.wkShape, M = vals.wkMaw, Br = vals.wkBreath;
    W[0] = len || 1; W[1] = o.platesAround; W[2] = 0.18 * headR; W[3] = (o.lod ? 1 : 0) * (inp.lod ?? 1);
    const bw = inp.breathWeight || 0, bd = inp.breathDepth || 0, br = inp.breaths || 0;
    M[0] = clamp(inp.gape ?? 0.5, 0, 1); M[1] = breathMaw(br, bw, bd); M[2] = bd > 1e-4 ? breathRim01(br, bw, bd) / bd : 0; M[3] = inp.needleScale ?? o.needleScale;
    Br[0] = br; Br[1] = bw; Br[2] = bd; Br[3] = o.ray ? 1 : 0;
    last.rings = ph[n - 1]; last.headR = headR; last.length = len;
    bound.center[0] = cx; bound.center[1] = cy; bound.center[2] = cz; bound.radius = rad + 0.05;
    result.rings = ph[n - 1]; result.headR = headR; result.length = len;
    return result;
  }

  function upload(set) { for (const k in vals) set(k, vals[k]); }

  /** Distinct components instanced along the length at the last update (ring phase is fractional: whole rings). */
  function counts() {
    const rings = Math.floor(last.rings);
    const plates = rings * o.platesAround;
    const maw = wkMawCounts({ needleScale: vals.wkMaw[3] });
    const { rings: mawRings, total: mawTotal, ...mawCounts } = maw;
    return { rings, platesAround: o.platesAround, plates, ...mawCounts, mawRings, total: rings + plates + mawTotal + (maw.rimBlocks || 0) };
  }

  return {
    fn: 'wkWorm', shadowFn: 'wkWormShadow', sceneRay: 'wkSceneRay',   // per-ray segment culling: call from the engine's sceneRay hook
    initialBound: { center: [0, 0.4, 0], radius: 8 },
    glsl: wormKitGlsl({ obj: o.obj }),
    uniforms: {
      wkCtrl: { type: 'vec4', count: MAXC },   // spine points: xyz, deformed radius
      wkAux: { type: 'vec4', count: MAXC },    // rotation-minimising normal, arc length (kitSplinePack)
      wkSeg: { type: 'vec4', count: MAXC },
      wkKap: { type: 'vec4', count: MAXC },    // curvature vector at each spine point (mean of both sides, continuous)    // per point: chord deviation of segment i, its capsule radius, ring phase, rest radius
      wkTanA: { type: 'vec4', count: MAXC },   // Catmull-Rom tangent of segment i at its start (the cubic's b) ...
      wkTanB: { type: 'vec4', count: MAXC },   // ... and at its end: the shader builds the segment cubic from the two
      wkCount: { type: 'int' },
      wkShape: { type: 'vec4' },               // spline length, plates per ring, near distance (m), lod on
      wkMaw: { type: 'vec4' },                 // gape 0..1, maw pulse, rim pulse 0..1, needle count scale
      wkBreath: { type: 'vec4' },              // breaths, weight, depth, per-ray culling on
    },
    update, upload, counts, values: vals, options: o,
  };
}
