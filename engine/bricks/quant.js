// Quantized narrow-band distances and the trilinear error bound.
//
// A field with Lipschitz constant L (a true SDF has L = 1) sampled on a cubic lattice of spacing h,
// then reconstructed with trilinear interpolation, overestimates by at most
//
//   E = L * h * sqrt(3) / 2
//
// Proof. The interpolant at x is a convex combination g(x) = sum w_i f(c_i), w_i >= 0, sum w_i = 1.
// Lipschitz gives f(x) >= f(c_i) - L ||x - c_i||, so
//   f(x) >= g(x) - L * sum w_i ||x - c_i||.
// On a cell of edge h the weighted corner distance sum w_i ||x - c_i|| is at most (sqrt(3) / 2) * h
// (tight: distance-to-point at the cell centre, every corner at (sqrt(3) / 2) h). Therefore
// g(x) - E <= f(x). Rounding each stored sample down keeps the inequality: the interpolant of
// smaller corner values is smaller. See docs/BRICKS.md.

export const BRICK_INTERP = Math.sqrt(3) / 2;

const LEVELS = { 8: 255, 16: 65535 };

export function quantLevels(bits) {
  const n = LEVELS[bits];
  if (!n) throw new Error(`brick quant: bits must be 8 or 16, got ${bits}`);
  return n;
}

/** Interpolation overestimate of a Lip-L field on a lattice of spacing h. */
export function interpError(h, lip = 1) {
  return Math.abs(lip) * Math.abs(h) * BRICK_INTERP;
}

/**
 * Quantize f onto `bits` bins across [-band, band], rounding toward -infinity.
 * `guard` is subtracted first so float noise cannot round a sample up past f.
 * Returns an integer code in 0..levels.
 */
export function quantDown(f, band, bits, guard = 0) {
  const levels = quantLevels(bits);
  const B = Math.abs(band);
  if (!(B > 0)) return 0;
  const c = clamp(f - guard, -B, B);
  const n = ((c + B) / (2 * B)) * levels;
  // Round toward -inf with no upward snap. A value that lands epsilon below a bin stays in the
  // lower bin (still <= f). `guard` absorbs field-evaluation noise that would otherwise round up.
  let q = Math.floor(n);
  if (q < 0) q = 0;
  if (q > levels) q = levels;
  return q;
}

/** Inverse of quantDown (the greatest bin value <= the clamped sample). */
export function dequant(code, band, bits) {
  const levels = quantLevels(bits);
  const B = Math.abs(band);
  const q = clamp(code, 0, levels);
  return -B + (q / levels) * (2 * B);
}

export function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }

/** World-axis AABB signed distance (exact). Negative inside. */
export function sdBox(x, y, z, minX, minY, minZ, maxX, maxY, maxZ) {
  const cx = Math.max(minX - x, 0, x - maxX);
  const cy = Math.max(minY - y, 0, y - maxY);
  const cz = Math.max(minZ - z, 0, z - maxZ);
  const outside = Math.hypot(cx, cy, cz);
  const inside = Math.min(Math.max(minX - x, x - maxX), Math.max(minY - y, y - maxY), Math.max(minZ - z, z - maxZ));
  return outside > 0 ? outside : inside;
}

export function closestOnBox(x, y, z, minX, minY, minZ, maxX, maxY, maxZ) {
  return [
    clamp(x, minX, maxX),
    clamp(y, minY, maxY),
    clamp(z, minZ, maxZ),
  ];
}
