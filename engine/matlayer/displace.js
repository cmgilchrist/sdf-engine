// engine/matlayer: micro-displacement that keeps the SDF valid.
//
// A displaced field is f(p) = d(p) - A * g(p): d the wrapped scene's field, A the amplitude in metres, g a bounded
// pattern with g in [gMin, gMax] and Lipschitz constant Lg (per metre). Following engine/core/lipschitz.glsl.js
// (kit_LDisp: L + |A| Lg, kit_Ldist: f / L):
//
//   L = Ld + A * Lg          Ld = Lipschitz constant of d (1 for an exact SDF; `baseLipschitz` for others)
//   step = f / L             a safe sphere-tracing step: |f(p) - f(q)| <= L |p - q|, so the surface is >= f / L away
//
// Bounding shell: the displaced surface lies where d = A g, i.e. inside the band A gMin <= d <= A gMax. Outside the
// shell (d > shell = A gMax + pad) the pattern is not evaluated at all and the march uses the conservative bound
// d - A gMax <= f; inside it uses f / L. Cost is therefore paid on a few samples per ray only.
//   pad = `shell` x A (default 1): room for the normal taps, so normals always see the displaced field.
// Shadow / AO rays: with the quality knob displaceShadows = 0 (draft default) they march d - A gMin (>= 0 on every
// displaced surface point, so no self-shadowing) and never evaluate g.
// Seams: the pattern is selected by the id of the nearest wrapped surface. Where a different id is nearest but a displaced
// part lies within A gMax behind it, the returned distance does not include that part's outward offset; the march can
// then land up to A gMax inside the bump, where the engine's hit test accepts the sample. The error is bounded by the
// amplitude and confined to a strip of that width along the seam.
// Every descriptor below states { glsl(p), min, max, lip }; lip is a proven upper bound (see each comment), and
// test/matlayer.test.mjs measures the JS mirror of each pattern against it.
import { ML_VALUE_LIP } from './noise.glsl.js';
import { fl, v3 } from './nodes.js';

const norm3 = (a) => { const l = Math.hypot(...a) || 1; return a.map((x) => x / l); };

// Cast / blasted texture: fbm of value noise, `octaves` octaves (lacunarity 2, gain 0.5), grain size = 1 / scale metres.
// Lip: sum_i gain^i (lac^i scale ML_VALUE_LIP) / sum_i gain^i  (octave rotation is orthonormal).
export function cast({ scale = 400, octaves = 2 } = {}) {
  let num = 0, den = 0;
  for (let i = 0; i < octaves; i++) { num += 0.5 ** i * 2 ** i; den += 0.5 ** i; }
  return { kind: 'cast', glsl: (p) => `ml_dCast(${p}, ${fl(scale)}, ${octaves | 0})`, min: -1, max: 1, lip: scale * ML_VALUE_LIP * num / den, scale, octaves };
}
// Diamond knurl on a cylinder (axis through `origin` along `axis`): `count` diamonds around, axial pitch `lead` metres.
// g0 = 1 - max(tri(a), tri(b)), a/b = count theta / 2 pi +- z / lead; tri has slope 2, |grad theta| = 1 / r, so
// Lip(g0) = 2 sqrt((count / (2 pi rMin))^2 + (1 / lead)^2) wherever r >= rMin.
// Windows keep that valid and keep the pattern off the end faces: g = wr(r) wz(z) g0 with
//   wr = smoothstep(rMin, 1.25 rMin, r)          (zero inside rMin, where 1 / r is unbounded)     slope <= 1.5 / (0.25 rMin)
//   wz = smoothstep windows of length `fade` at both ends of zRange = [z0, z1] (metres along the axis; optional)  slope <= 1.5 / fade
// Product rule with |g0|, wr, wz <= 1:  Lip(g) <= Lip(g0) + 6 / rMin + (zRange ? 1.5 / fade : 0).
export function knurl({ origin = [0, 0, 0], axis = [0, 1, 0], count = 40, lead = 0.004, rMin = 0.01, zRange = null, fade = 0.002 } = {}) {
  const ax = norm3(axis), n = Math.round(count);
  const zw = zRange ? [zRange[0], zRange[1], fade] : [-1e6, 1e6, 1];
  return { kind: 'knurl', glsl: (p) => `ml_dKnurl(${p}, ${v3(origin)}, ${v3(ax)}, ${fl(n)}, ${fl(lead)}, ${fl(rMin)}, ${v3(zw)})`, min: 0, max: 1,
    lip: 2 * Math.hypot(n / (2 * Math.PI * rMin), 1 / lead) + 6 / rMin + (zRange ? 1.5 / fade : 0), origin, axis: ax, count: n, lead, rMin, zw };
}
// Weld-bead ripples: scallops every `pitch` metres along the line through `a` in direction `dir`. g = |sin(pi s / pitch)|,
// Lip = pi / pitch.
export function weld({ a = [0, 0, 0], dir = [1, 0, 0], pitch = 0.004 } = {}) {
  const d = norm3(dir);
  return { kind: 'weld', glsl: (p) => `ml_dWeld(${p}, ${v3(a)}, ${v3(d)}, ${fl(pitch)})`, min: 0, max: 1, lip: Math.PI / pitch, a, dir: d, pitch };
}
// Triangular grooves across `dir` every `pitch` metres (machining marks, ribbing). g = tri(s / pitch), Lip = 2 / pitch.
export function grooves({ dir = [0, 1, 0], pitch = 0.002 } = {}) {
  const d = norm3(dir);
  return { kind: 'grooves', glsl: (p) => `ml_dGrooves(${p}, ${v3(d)}, ${fl(pitch)})`, min: 0, max: 1, lip: 2 / pitch, dir: d, pitch };
}
// Your own pattern: a GLSL expression of `p` with its range and a Lipschitz bound you can prove.
export function custom({ glsl, min = -1, max = 1, lip }) {
  if (!(lip > 0)) throw new Error('matlayer.displace.custom: a Lipschitz bound `lip` (per metre) is required');
  return { kind: 'custom', glsl: typeof glsl === 'function' ? glsl : (p) => String(glsl).replace(/\bp\b/g, p), min, max, lip };
}

// Bound summary of one displacement entry: L = baseLip + A lip; shell edge; worst-case step scale 1 / L.
export function displacementBound(d, amplitude, baseLip = 1, shell = 1) {
  const A = Math.abs(amplitude);
  const L = baseLip + A * d.lip;
  return { A, L, stepScale: 1 / L, outer: A * d.max, inner: A * d.min, shell: A * d.max + shell * A };
}

// ---- JS mirrors of the patterns (tests: numerical Lipschitz check; CPU picking / collision can use them too)
const fract = (x) => x - Math.floor(x);
const tri = (x) => Math.abs(fract(x) - 0.5) * 2;
function pcg3(x, y, z) {
  x = (Math.imul(x, 1664525) + 1013904223) >>> 0; y = (Math.imul(y, 1664525) + 1013904223) >>> 0; z = (Math.imul(z, 1664525) + 1013904223) >>> 0;
  x = (x + Math.imul(y, z)) >>> 0; y = (y + Math.imul(z, x)) >>> 0; z = (z + Math.imul(x, y)) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0; y = (y ^ (y >>> 16)) >>> 0; z = (z ^ (z >>> 16)) >>> 0;
  x = (x + Math.imul(y, z)) >>> 0; y = (y + Math.imul(z, x)) >>> 0; z = (z + Math.imul(x, y)) >>> 0;
  return [x, y, z];
}
const h1 = (i, j, k) => pcg3(i | 0, j | 0, k | 0)[0] / 4294967296;
export function valueNoise(x, y, z) {
  const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z);
  const q = (w) => w * w * w * (w * (w * 6 - 15) + 10);
  const u = q(x - i), v = q(y - j), w = q(z - k), mix = (a, b, t) => a + (b - a) * t;
  return 2 * mix(mix(mix(h1(i, j, k), h1(i + 1, j, k), u), mix(h1(i, j + 1, k), h1(i + 1, j + 1, k), u), v),
    mix(mix(h1(i, j, k + 1), h1(i + 1, j, k + 1), u), mix(h1(i, j + 1, k + 1), h1(i + 1, j + 1, k + 1), u), v), w) - 1;
}
const ROT = [0.00, 0.80, 0.60, -0.80, 0.36, -0.48, -0.60, -0.48, 0.64];   // column-major, as ML_ROT
export function evalDisplacement(d, x, y, z) {
  if (d.kind === 'cast') {
    let px = x * d.scale, py = y * d.scale, pz = z * d.scale, s = 0, a = 1, n = 0;
    for (let i = 0; i < d.octaves; i++) {
      s += a * valueNoise(px, py, pz); n += a; a *= 0.5;
      const rx = ROT[0] * px + ROT[3] * py + ROT[6] * pz, ry = ROT[1] * px + ROT[4] * py + ROT[7] * pz, rz = ROT[2] * px + ROT[5] * py + ROT[8] * pz;
      px = rx * 2 + 17.1; py = ry * 2 + 3.7; pz = rz * 2 + 9.3;
    }
    return s / n;
  }
  if (d.kind === 'knurl') {
    const q = [x - d.origin[0], y - d.origin[1], z - d.origin[2]], ax = d.axis;
    const zz = q[0] * ax[0] + q[1] * ax[1] + q[2] * ax[2];
    const r = [q[0] - ax[0] * zz, q[1] - ax[1] * zz, q[2] - ax[2] * zz];
    const ref = Math.abs(ax[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    const u = norm3([ax[1] * ref[2] - ax[2] * ref[1], ax[2] * ref[0] - ax[0] * ref[2], ax[0] * ref[1] - ax[1] * ref[0]]);
    const v = [ax[1] * u[2] - ax[2] * u[1], ax[2] * u[0] - ax[0] * u[2], ax[0] * u[1] - ax[1] * u[0]];
    const th = Math.atan2(r[0] * v[0] + r[1] * v[1] + r[2] * v[2], r[0] * u[0] + r[1] * u[1] + r[2] * u[2]) * (d.count / (2 * Math.PI));
    const sst = (a, b, t) => { const k = Math.min(1, Math.max(0, (t - a) / (b - a))); return k * k * (3 - 2 * k); };
    const w = sst(d.rMin, 1.25 * d.rMin, Math.hypot(...r)) * sst(d.zw[0], d.zw[0] + d.zw[2], zz) * (1 - sst(d.zw[1] - d.zw[2], d.zw[1], zz));
    return w * (1 - Math.max(tri(th + zz / d.lead), tri(th - zz / d.lead)));
  }
  if (d.kind === 'weld') return Math.abs(Math.sin(Math.PI * ((x - d.a[0]) * d.dir[0] + (y - d.a[1]) * d.dir[1] + (z - d.a[2]) * d.dir[2]) / d.pitch));
  if (d.kind === 'grooves') return tri((x * d.dir[0] + y * d.dir[1] + z * d.dir[2]) / d.pitch);
  throw new Error(`evalDisplacement: no JS mirror for "${d.kind}"`);
}
