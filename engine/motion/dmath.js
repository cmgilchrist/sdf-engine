// Portable deterministic math (engine/motion). JS engines may implement Math.sin / cos / exp / log / atan2 ... with
// different libms (measured: node 24 / V8 13.6 vs Chrome 157 differ in all of them; sqrt, hypot, pow agreed), so a sim
// that must give the same bits in node AND a browser uses these instead. Built only from IEEE-exact operations
// (+ - * /, sqrt, floor, abs, float64 bit edits), so every engine gives identical results. Accuracy: exp / log / atan*
// ~1-3 ulp; sin / cos / tan ~1e-16 absolute (more ulps only next to their zeros); tanh ~1e-16 absolute (cancellation at |x| << 1).
//   import { dmath } from './dmath.js';  dmath.sin(x) ...      createSim passes it to specs as ctx.math.

const PIO2_HI = 1.5707963267341256, PIO2_LO = 6.077100506506192e-11, PIO2_LO2 = 2.0222662487959506e-21;
const INV_PIO2 = 0.6366197723675814;
const LN2_HI = 0.6931471803691238, LN2_LO = 1.9082149292705877e-10;
const PI = 3.141592653589793, PI_2 = 1.5707963267948966;
const f64 = new Float64Array(1), u32 = new Uint32Array(f64.buffer);   // little-endian: u32[1] = high word

// fdlibm kernel polynomials on |r| <= pi/4
function ksin(x, y) {
  const z = x * x, v = z * x;
  const r = 8.33333333332248946124e-03 + z * (-1.98412698298579493134e-04 + z * (2.75573137070700676789e-06 + z * (-2.50507602534068634195e-08 + z * 1.58969099521155010221e-10)));
  return x - ((z * (0.5 * y - v * r) - y) - v * -1.66666666666666324348e-01);
}
function kcos(x, y) {
  const z = x * x;
  const r = z * (4.16666666666666019037e-02 + z * (-1.38888888888741095749e-03 + z * (2.48015872894767294178e-05 + z * (-2.75573143513906633035e-07 + z * (2.08757232129817482790e-09 + z * -1.13596475577881948265e-11)))));
  const hz = 0.5 * z, w = 1 - hz;
  return w + (((1 - w) - hz) + (z * r - x * y));
}
// Cody-Waite reduction (3-part pi/2): exact enough for |x| < ~1e5 (sims); larger inputs lose accuracy but stay portable
function reduce(x) {
  const k = Math.round(x * INV_PIO2);
  const a = x - k * PIO2_HI, b = k * PIO2_LO;
  const hi = a - b, lo = (a - hi) - b - k * PIO2_LO2;
  return [k, hi, lo];
}
function sin(x) {
  if (!Number.isFinite(x)) return NaN;
  if (Math.abs(x) < 0.7853981633974483) return ksin(x, 0);
  const [k, r, y] = reduce(x);
  switch (((k % 4) + 4) % 4) { case 0: return ksin(r, y); case 1: return kcos(r, y); case 2: return -ksin(r, y); default: return -kcos(r, y); }
}
function cos(x) {
  if (!Number.isFinite(x)) return NaN;
  if (Math.abs(x) < 0.7853981633974483) return kcos(x, 0);
  const [k, r, y] = reduce(x);
  switch (((k % 4) + 4) % 4) { case 0: return kcos(r, y); case 1: return -ksin(r, y); case 2: return -kcos(r, y); default: return ksin(r, y); }
}
const tan = (x) => sin(x) / cos(x);

function pow2(k) {                      // 2^k exactly (normal range)
  f64[0] = 0; u32[1] = (k + 1023) << 20; return f64[0];
}
function exp(x) {
  if (x !== x) return NaN;
  if (x > 709.782712893384) return Infinity;
  if (x < -745.1332191019411) return 0;
  const k = Math.round(x / 0.6931471805599453);
  const hi = x - k * LN2_HI, lo = k * LN2_LO, r = hi - lo;
  // fdlibm exp kernel
  const t = r * r;
  const c = r - t * (1.66666666666666019037e-01 + t * (-2.77777777770155933842e-03 + t * (6.61375632143793436117e-05 + t * (-1.65339022054652515390e-06 + t * 4.13813679705723846039e-08))));
  const y = 1 - ((lo - (r * c) / (2 - c)) - hi);
  if (k > 1023) return y * pow2(1023) * pow2(k - 1023);
  if (k < -1022) return y * pow2(k + 1000) * pow2(-1000);
  return y * pow2(k);
}
function log(x) {
  if (x !== x || x < 0) return NaN;
  if (x === 0) return -Infinity;
  if (x === Infinity) return Infinity;
  let e = 0;
  if (x < 2.2250738585072014e-308) { x *= 18014398509481984; e = -54; }   // subnormal: scale by 2^54
  f64[0] = x;
  e += ((u32[1] >>> 20) & 0x7ff) - 1023;
  u32[1] = (u32[1] & 0x000fffff) | 0x3ff00000;   // mantissa in [1, 2)
  let m = f64[0];
  if (m > 1.4142135623730951) { m *= 0.5; e += 1; }
  // log(m) = 2 atanh(s), s = (m - 1) / (m + 1), |s| <= 0.1716
  const s = (m - 1) / (m + 1), z = s * s;
  const R = z * (0.6666666666666735130 + z * (0.3999999999940941908 + z * (0.2857142874366239149 + z * (0.2222219843214978396 + z * (0.1818357216161805012 + z * (0.1531383769920937332 + z * 0.1479819860511658591))))));
  const f = m - 1, hfsq = 0.5 * f * f;
  return e * LN2_HI - ((hfsq - (s * (hfsq + R) + e * LN2_LO)) - f);
}
function atan(x) {
  if (x !== x) return NaN;
  const neg = x < 0; let a = Math.abs(x), off = 0;
  if (a > 1) { a = 1 / a; off = 1; }            // atan(x) = pi/2 - atan(1/x)
  // two half-angle steps: atan(a) = 4 atan(a / ((1 + sqrt(1 + a^2)) ...)), |t| <= tan(pi/16)
  let t = a / (1 + Math.sqrt(1 + a * a));
  t = t / (1 + Math.sqrt(1 + t * t));
  const z = t * t;
  let p = 0;
  for (let k = 21; k >= 1; k -= 2) p = 1 / k - z * p;   // t - t^3/3 + ... (|t| <= 0.199, 11 terms: < 1e-17)
  let r = 4 * t * p;
  if (off) r = PI_2 - r;
  return neg ? -r : r;
}
function atan2(y, x) {
  if (x !== x || y !== y) return NaN;
  if (x === 0 && y === 0) return (1 / x < 0) ? (1 / y < 0 ? -PI : PI) : y;
  if (x === 0) return y > 0 ? PI_2 : -PI_2;
  const a = atan(y / x);
  if (x > 0) return a;
  return (y < 0 || (y === 0 && 1 / y < 0)) ? a - PI : a + PI;
}
const asin = (x) => (Math.abs(x) > 1 ? NaN : atan2(x, Math.sqrt((1 - x) * (1 + x))));
const acos = (x) => (Math.abs(x) > 1 ? NaN : atan2(Math.sqrt((1 - x) * (1 + x)), x));
const tanh = (x) => { if (x > 20) return 1; if (x < -20) return -1; const e = exp(2 * x); return (e - 1) / (e + 1); };

// sqrt / hypot / pow / floor / ... are IEEE-exact or agreed across engines: pass through
export const dmath = Object.freeze({
  sin, cos, tan, exp, log, atan, atan2, asin, acos, tanh,
  sqrt: Math.sqrt, hypot: Math.hypot, abs: Math.abs, floor: Math.floor, ceil: Math.ceil, round: Math.round, trunc: Math.trunc,
  min: Math.min, max: Math.max, sign: Math.sign, imul: Math.imul, fround: Math.fround, PI, E: Math.E,
  pow: Math.pow,
});
export { sin as dsin, cos as dcos, exp as dexp, log as dlog, atan2 as datan2 };
