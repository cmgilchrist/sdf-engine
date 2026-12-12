// engine/core JS mirror of the GLSL noise, hashes, Lipschitz-tracked ops and repetition helpers (core/noise.glsl.js,
// core/sdfkit.glsl.js hashes, core/lipschitz.glsl.js, core/repeat.glsl.js). Same formulas in double precision: the
// GPU (float32, fract of large products) differs in the last bits, so compare with a tolerance, never bit-exact.
// Scalar-argument conventions as core/sdf.js; multi-value results go into a caller `out` array.

const fract = (x) => x - Math.floor(x);
const smooth = (f) => f * f * (3 - 2 * f);
const mix = (a, b, t) => a + (b - a) * t;
const _out2 = [0, 0];

// ---------------------------------------------------------------- noise (core/noise.glsl.js: lab_*)
/** lab_hash(vec3): cheap value hash in [0,1). */
export function labHash(x, y, z) {
  x = fract(x * 0.3183099 + 0.1) * 17; y = fract(y * 0.3183099 + 0.1) * 17; z = fract(z * 0.3183099 + 0.1) * 17;
  return fract(x * y * z * (x + y + z));
}
/** lab_noise(vec3): trilinear value noise with smoothstep fade, in [0,1]. Lipschitz <= NOISE_LIP. */
export function labNoise(x, y, z) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = smooth(x - ix), fy = smooth(y - iy), fz = smooth(z - iz);
  const h = (a, b, c) => labHash(ix + a, iy + b, iz + c);
  return mix(mix(mix(h(0, 0, 0), h(1, 0, 0), fx), mix(h(0, 1, 0), h(1, 1, 0), fx), fy),
    mix(mix(h(0, 0, 1), h(1, 0, 1), fx), mix(h(0, 1, 1), h(1, 1, 1), fx), fy), fz);
}
/** lab_fbm(vec3): 4 octaves, lacunarity 2.03, gain 0.5. Lipschitz <= FBM_LIP. */
export function labFbm(x, y, z) {
  let a = 0.5, s = 0;
  for (let i = 0; i < 4; i++) { s += a * labNoise(x, y, z); x *= 2.03; y *= 2.03; z *= 2.03; a *= 0.5; }
  return s;
}
/** lab_hash21(vec2): sine hash (GPU-dependent in the last digits for large arguments). */
export const labHash21 = (x, y) => fract(Math.sin(x * 127.1 + y * 311.7) * 43758.5453);

/** Lipschitz bounds of the noise above (the smoothstep fade has max slope 1.5, value differences <= 1). */
export const NOISE_LIP = 1.5 * Math.sqrt(3);
export const FBM_LIP = NOISE_LIP * [0, 1, 2, 3].reduce((s, i) => s + 0.5 ** (i + 1) * 2.03 ** i, 0);

// ---------------------------------------------------------------- hash without sine (sdfkit kit_hash*)
export function kitHash11(p) { p = fract(p * 0.1031); p *= p + 33.33; p *= p + p; return fract(p); }
export function kitHash12(x, y) {
  let a = fract(x * 0.1031), b = fract(y * 0.1031), c = fract(x * 0.1031);
  const d = a * (b + 33.33) + b * (c + 33.33) + c * (a + 33.33); a += d; b += d; c += d;
  return fract((a + b) * c);
}
export function kitHash13(x, y, z) {
  let a = fract(x * 0.1031), b = fract(y * 0.1031), c = fract(z * 0.1031);
  const d = a * (c + 31.32) + b * (b + 31.32) + c * (a + 31.32); a += d; b += d; c += d;
  return fract((a + b) * c);
}

// ---------------------------------------------------------------- Lipschitz-tracked fields [f, L]
// out = [value, lipschitz]; distance safe for sphere tracing: lDist(t) = f / max(L, 1).
export const lField = (d, out = [0, 1]) => { out[0] = d; out[1] = 1; return out; };
export function lUnion(a, b, out = _out2) { out[0] = Math.min(a[0], b[0]); out[1] = Math.max(a[1], b[1]); return out; }
export function lIntersect(a, b, out = _out2) { out[0] = Math.max(a[0], b[0]); out[1] = Math.max(a[1], b[1]); return out; }
export function lSubtract(a, b, out = _out2) { out[0] = Math.max(a[0], -b[0]); out[1] = Math.max(a[1], b[1]); return out; }
export function lSmin(a, b, k, out = _out2) {
  const h = k > 0 ? Math.max(k - Math.abs(a[0] - b[0]), 0) / k : 0;
  out[0] = Math.min(a[0], b[0]) - h * h * k * 0.25; out[1] = Math.max(a[1], b[1]); return out;
}
export function lDisp(a, g, amp, lipG, out = _out2) { out[0] = a[0] + amp * g; out[1] = a[1] + Math.abs(amp) * lipG; return out; }
export function lScale(a, c, out = _out2) { out[0] = c * a[0]; out[1] = Math.abs(c) * a[1]; return out; }
export function lDeform(a, jac, out = _out2) { out[0] = a[0]; out[1] = a[1] * jac; return out; }
export const lDist = (a) => a[0] / Math.max(a[1], 1);

// ---------------------------------------------------------------- repetition + LOD (core/repeat.glsl.js)
export const REP_LOD_PX = 1.5, REP_NB_PX = 6;
const rnd = (v) => Math.floor(v + 0.5);
/** Infinite repetition along one axis: local coordinate; cell index in id[0] when given. */
export function repCell(p, s, id) { const i = rnd(p / s); if (id) id[0] = i; return p - s * i; }
/** Limited repetition (index clamped to [lo,hi]). */
export function repLim(p, s, lo, hi, id) { const i = Math.min(Math.max(rnd(p / s), lo), hi); if (id) id[0] = i; return p - s * i; }
/** Neighbour cell index on p's side of cell i. */
export const repNb = (p, s, i) => (s === 0 ? i : i + Math.sign(p - s * i));
export function repLod(cell, footprint) {
  const t = Math.min(Math.max((cell / Math.max(footprint, 1e-9) - REP_LOD_PX) / REP_LOD_PX, 0), 1);
  return t * t * (3 - 2 * t);
}
export const repNeedNb = (cell, footprint) => cell >= REP_NB_PX * footprint;
export const repSlab = (y, y0, y1) => Math.abs(y - 0.5 * (y0 + y1)) - 0.5 * (y1 - y0);
export const repShell = (r, r0, r1) => Math.abs(r - 0.5 * (r0 + r1)) - 0.5 * (r1 - r0);

/** Lipschitz estimate of a field over a box by random tetrahedron gradients (max |grad|; a lower estimate of L). */
export function measureLipschitz(sdf, lo, hi, n = 20000, h = 1e-3, rand = Math.random) {
  let L = 0;
  for (let i = 0; i < n; i++) {
    const x = lo[0] + rand() * (hi[0] - lo[0]), y = lo[1] + rand() * (hi[1] - lo[1]), z = lo[2] + rand() * (hi[2] - lo[2]);
    const f0 = sdf(x + h, y - h, z - h), f1 = sdf(x - h, y - h, z + h), f2 = sdf(x - h, y + h, z - h), f3 = sdf(x + h, y + h, z + h);
    const s = 0.25 / h, gx = (f0 - f1 - f2 + f3) * s, gy = (-f0 - f1 + f2 + f3) * s, gz = (-f0 + f1 - f2 + f3) * s;
    L = Math.max(L, Math.hypot(gx, gy, gz));
  }
  return L;
}
