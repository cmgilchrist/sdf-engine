// A plaza of procedural sculptures on a finite slab: one composite sculpture per grid cell.
//
// Every instance (kind, three shape parameters, position jitter, Y rotation) comes from an integer
// hash of its cell index, so the shader size does not depend on the instance count. `hashU32` here
// and `fldHashU` in the GLSL are bit-identical, and every parameter is a 10-bit field times 2^-10,
// which is exact in float32, so the JS and GLSL fields differ only by float32 rounding.
//
// Lipschitz 1: each sculpture is a min (one kind: a polynomial smooth-min) of exact primitives
// under translation, Y rotation, fixed rigid rotations and one uniform scale. No twist, bend,
// non-uniform scale or displacement. The whole field is the min over the slab and the sculptures.
//
// Grid-local evaluation. A sculpture lies inside the vertical cylinder of radius HB around its
// cell centre (HB < spacing / 2) and below y = TOP. Write f for the true field (slab + all cells).
//   3x3: p lies in cell (c, r). A cell outside the 3x3 block around it has its centre at least
//        1.5 * spacing from p along one axis, so its sculpture is at least CAP3 = 1.5 * spacing - HB
//        away. Hence min(slab, 3x3 cells, CAP3) == min(f, CAP3): exact wherever f <= CAP3, and a
//        Lipschitz-1 lower bound everywhere (the min of a Lipschitz-1 function and a constant).
//   2x2: take the two nearest cell centres per axis. p lies between them, so every other centre is
//        at least one spacing away along one axis: min(slab, 2x2 cells, CAP2) == min(f, CAP2) with
//        CAP2 = spacing - HB.
// `fieldFast` / `evalFast` / `many` are min(f, CAP3). `fieldNear` / `evalNear` are min(f, CAP2).
// `fieldSlow` / `evalNaive` are f itself by the honest loop over every cell (the analytic mode).
// The per-cell cull (cylinder / top bound >= current d) only skips work; it never changes the min.
import { SDFKIT_CORE } from '../../core/sdfkit.glsl.js';

export const DEFAULTS = { cols: 32, rows: 32, spacing: 2.8 };

export const BAKE_PRESETS = {
  draft: { voxel: 0.22, bits: 8, levels: 2, bandVoxels: 6, lodBias: 1.25 },
  high: { voxel: 0.16, bits: 16, levels: 3, bandVoxels: 6, lodBias: 1.25 },
  ultra: { voxel: 0.135, bits: 16, levels: 3, bandVoxels: 7, lodBias: 1.25 },
};

export const KINDS = 10;
const REF_SPACING = 2.8;   // sculptures are authored for this spacing and shrink uniformly below it
const UNIT_HB = 1.05;      // unit horizontal bound: 0.85 shape radius + 0.17 jitter diagonal + slack
const UNIT_TOP = 4.15;     // unit height bound (tallest kind reaches 4.02)
const JITTER = 0.24;       // unit full jitter range per axis
const K1 = 0x2545f491;     // hash chain salts (below 2^31 so the GLSL literals stay signed-safe)
const K2 = 0x3c6ef372;
const KP = 0x51ed270b;
const fr = Math.fround;

/** Low-32 mix. Matches `fldHashU` in the generated GLSL (uint multiply, same shifts). */
export function hashU32(n) {
  let x = n >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d) >>> 0;
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  return x;
}

/** (hash >>> 8) / 2^24. Exact in float32. */
export function hash01(n) {
  return (hashU32(n) >>> 8) / 16777216;
}

function gf(x) {
  const f = Math.fround(x);
  // Nine significant digits round-trip every float32, so the GLSL literals match the JS field.
  let s = f.toPrecision(9);
  if (!/[.eE]/.test(s)) s += '.0';
  return s;
}

// ---- exact primitives (same formulas as the kit_ GLSL versions) ----
function box(x, y, z, bx, by, bz) {
  const qx = Math.abs(x) - bx, qy = Math.abs(y) - by, qz = Math.abs(z) - bz;
  const ox = Math.max(qx, 0), oy = Math.max(qy, 0), oz = Math.max(qz, 0);
  return Math.sqrt(ox * ox + oy * oy + oz * oz) + Math.min(Math.max(qx, qy, qz), 0);
}
function cylY(x, y, z, r, hh) {
  const dx = Math.sqrt(x * x + z * z) - r, dy = Math.abs(y) - hh;
  const ox = Math.max(dx, 0), oy = Math.max(dy, 0);
  return Math.min(Math.max(dx, dy), 0) + Math.sqrt(ox * ox + oy * oy);
}
function capsule(x, y, z, ax, ay, az, bx, by, bz, r) {
  const pax = x - ax, pay = y - ay, paz = z - az, bax = bx - ax, bay = by - ay, baz = bz - az;
  const h = Math.min(1, Math.max(0, (pax * bax + pay * bay + paz * baz) / (bax * bax + bay * bay + baz * baz)));
  const ex = pax - bax * h, ey = pay - bay * h, ez = paz - baz * h;
  return Math.sqrt(ex * ex + ey * ey + ez * ez) - r;
}
function sphere(x, y, z, r) { return Math.sqrt(x * x + y * y + z * z) - r; }
function torusY(x, y, z, R, r) {
  const q = Math.sqrt(x * x + z * z) - R;
  return Math.sqrt(q * q + y * y) - r;
}
function smin(a, b, k) {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

const S2 = 0.70710678, E1X = 0.81649658, E1Y = 0.57735027, E2X = -0.40824829;
const TC = 0.98480775, TS = 0.17364818;

// Unit-space sculpture: returns the distance and writes the part (0 base, 1 figure) to PART[0].
const PART = new Float32Array(1);
function kindSD(k, x, y, z, a, b, c) {
  let d, e, part = 0;
  if (k === 0) {            // sphere on a column
    const hh = 0.5 + 0.9 * b, rs = 0.28 + 0.2 * c;
    d = box(x, y - 0.11, z, 0.45, 0.13, 0.45);
    e = cylY(x, y - (0.24 + hh), z, 0.14 + 0.06 * a, hh); if (e < d) d = e;
    e = sphere(x, y - (0.24 + 2 * hh + 0.8 * rs), z, rs); if (e < d) { d = e; part = 1; }
  } else if (k === 1) {     // stacked totem, middle block turned 45 degrees
    const h1 = 0.3 + 0.3 * a, h2 = 0.25 + 0.3 * b, h3 = 0.18 + 0.2 * c;
    d = box(x, y - (h1 - 0.02), z, 0.42, h1, 0.42); part = 1;
    e = box((x + z) * S2, y - (2 * h1 - 0.02 + h2), (z - x) * S2, 0.3, h2, 0.3); if (e < d) { d = e; part = 0; }
    e = box(x, y - (2 * h1 - 0.02 + 2 * h2 + h3), z, 0.32, h3 - 0.06, 0.32) - 0.06; if (e < d) { d = e; part = 1; }
  } else if (k === 2) {     // upright ring on a post
    const H = 0.9 + 1.2 * a, R = 0.38 + 0.22 * b, rr = 0.08 + 0.05 * c;
    d = cylY(x, y - 0.06, z, 0.42, 0.08);
    e = capsule(x, y, z, 0, 0, 0, 0, H, 0, 0.07); if (e < d) d = e;
    e = torusY(x, z, y - (H + R), R, rr); if (e < d) { d = e; part = 1; }
  } else if (k === 3) {     // arch: two pillars and a lintel
    const w = 0.42 + 0.18 * a, hh = 0.6 + 0.7 * b, lt = 0.1 + 0.08 * c;
    d = box(Math.abs(x) - w, y - (hh - 0.02), z, 0.14, hh, 0.16); part = 1;
    e = box(x, y - (2 * hh - 0.02 + lt), z, w + 0.2, lt, 0.2); if (e < d) { d = e; part = 0; }
  } else if (k === 4) {     // three leaning capsules
    d = capsule(x, y, z, -0.3, 0, -0.15, -0.1, 1.2 + 1.5 * a, 0.1, 0.13); part = 1;
    e = capsule(x, y, z, 0.3, 0, -0.1, 0.15, 0.8 + 1.2 * b, -0.2, 0.15); if (e < d) d = e;
    e = capsule(x, y, z, 0, 0, 0.32, 0.05, 0.6 + 0.9 * c, 0.1, 0.17); if (e < d) { d = e; part = 0; }
  } else if (k === 5) {     // cube balanced on a corner, on a plinth
    const s = 0.28 + 0.2 * a;
    const vy = y - (0.38 + 1.65 * s);
    d = box(x, y - 0.18, z, 0.5, 0.2, 0.5);
    e = box(E1X * x + E1Y * vy, E2X * x + E1Y * vy + S2 * z, E2X * x + E1Y * vy - S2 * z, s, s, s);
    if (e < d) { d = e; part = 1; }
  } else if (k === 6) {     // obelisk with a ball finial
    const w = 0.2 + 0.08 * a, hh = 1.1 + 0.7 * b, rs = 0.16 + 0.1 * c;
    d = box(x, y - 0.13, z, 0.45, 0.15, 0.45);
    e = box(x, y - hh, z, w, hh, w); if (e < d) { d = e; part = 1; }
    e = sphere(x, y - (2 * hh + 0.6 * rs), z, rs); if (e < d) { d = e; part = 0; }
  } else if (k === 7) {     // three blended spheres
    const r1 = 0.45 + 0.15 * a, r2 = 0.3 + 0.12 * b, r3 = 0.2 + 0.1 * c;
    const y2 = 1.7 * r1 + 0.75 * r2, y3 = y2 + r2 + 0.7 * r3;
    d = sphere(x, y - 0.8 * r1, z, r1);
    d = smin(d, sphere(x, y - y2, z, r2), 0.25);
    d = smin(d, sphere(x, y - y3, z, r3), 0.25);
    part = 1;
  } else if (k === 8) {     // drum, flat ring and a spire
    const R = 0.42 + 0.1 * a, rr = 0.1 + 0.04 * c, H = 1.0 + 1.6 * b;
    d = cylY(x, y - 0.14, z, 0.62, 0.16);
    e = torusY(x, y - (0.3 + 0.8 * rr), z, R, rr); if (e < d) { d = e; part = 1; }
    e = capsule(x, y, z, 0, 0.3, 0, 0, H, 0, 0.08); if (e < d) { d = e; part = 0; }
    e = sphere(x, y - H, z, 0.17); if (e < d) { d = e; part = 1; }
  } else {                  // leaning monolith
    const hx = 0.35 + 0.15 * a, hh = 0.9 + 0.7 * b, hz = 0.1 + 0.06 * c;
    const vy = y - (hh * TC + hx * TS - 0.02);
    d = box(TC * x + TS * vy, TC * vy - TS * x, z, hx, hh, hz); part = 1;
  }
  PART[0] = part;
  return d;
}

const GLSL_KINDS = /* glsl */ `
vec2 fldU(vec2 s, float d, float part) { return d < s.x ? vec2(d, part) : s; }
// Unit-space sculpture: (distance, part). part 0 base, 1 figure.
vec2 fldKind(int k, vec3 q, float a, float b, float c) {
  vec2 s;
  if (k == 0) {
    float hh = 0.5 + 0.9 * b, rs = 0.28 + 0.2 * c;
    s = vec2(kit_sdBox(q - vec3(0.0, 0.11, 0.0), vec3(0.45, 0.13, 0.45)), 0.0);
    s = fldU(s, kit_sdCylY(q - vec3(0.0, 0.24 + hh, 0.0), 0.14 + 0.06 * a, hh), 0.0);
    s = fldU(s, length(q - vec3(0.0, 0.24 + 2.0 * hh + 0.8 * rs, 0.0)) - rs, 1.0);
  } else if (k == 1) {
    float h1 = 0.3 + 0.3 * a, h2 = 0.25 + 0.3 * b, h3 = 0.18 + 0.2 * c;
    s = vec2(kit_sdBox(q - vec3(0.0, h1 - 0.02, 0.0), vec3(0.42, h1, 0.42)), 1.0);
    s = fldU(s, kit_sdBox(vec3((q.x + q.z) * 0.70710678, q.y - (2.0 * h1 - 0.02 + h2), (q.z - q.x) * 0.70710678), vec3(0.3, h2, 0.3)), 0.0);
    s = fldU(s, kit_sdBox(q - vec3(0.0, 2.0 * h1 - 0.02 + 2.0 * h2 + h3, 0.0), vec3(0.32, h3 - 0.06, 0.32)) - 0.06, 1.0);
  } else if (k == 2) {
    float H = 0.9 + 1.2 * a, R = 0.38 + 0.22 * b, rr = 0.08 + 0.05 * c;
    s = vec2(kit_sdCylY(q - vec3(0.0, 0.06, 0.0), 0.42, 0.08), 0.0);
    s = fldU(s, kit_sdCapsule(q, vec3(0.0), vec3(0.0, H, 0.0), 0.07), 0.0);
    s = fldU(s, kit_sdTorus(vec3(q.x, q.z, q.y - (H + R)), vec2(R, rr)), 1.0);
  } else if (k == 3) {
    float w = 0.42 + 0.18 * a, hh = 0.6 + 0.7 * b, lt = 0.1 + 0.08 * c;
    s = vec2(kit_sdBox(vec3(abs(q.x) - w, q.y - (hh - 0.02), q.z), vec3(0.14, hh, 0.16)), 1.0);
    s = fldU(s, kit_sdBox(q - vec3(0.0, 2.0 * hh - 0.02 + lt, 0.0), vec3(w + 0.2, lt, 0.2)), 0.0);
  } else if (k == 4) {
    s = vec2(kit_sdCapsule(q, vec3(-0.3, 0.0, -0.15), vec3(-0.1, 1.2 + 1.5 * a, 0.1), 0.13), 1.0);
    s = fldU(s, kit_sdCapsule(q, vec3(0.3, 0.0, -0.1), vec3(0.15, 0.8 + 1.2 * b, -0.2), 0.15), 1.0);
    s = fldU(s, kit_sdCapsule(q, vec3(0.0, 0.0, 0.32), vec3(0.05, 0.6 + 0.9 * c, 0.1), 0.17), 0.0);
  } else if (k == 5) {
    float e = 0.28 + 0.2 * a;
    vec3 v = vec3(q.x, q.y - (0.38 + 1.65 * e), q.z);
    s = vec2(kit_sdBox(q - vec3(0.0, 0.18, 0.0), vec3(0.5, 0.2, 0.5)), 0.0);
    s = fldU(s, kit_sdBox(vec3(0.81649658 * v.x + 0.57735027 * v.y,
                               -0.40824829 * v.x + 0.57735027 * v.y + 0.70710678 * v.z,
                               -0.40824829 * v.x + 0.57735027 * v.y - 0.70710678 * v.z), vec3(e)), 1.0);
  } else if (k == 6) {
    float w = 0.2 + 0.08 * a, hh = 1.1 + 0.7 * b, rs = 0.16 + 0.1 * c;
    s = vec2(kit_sdBox(q - vec3(0.0, 0.13, 0.0), vec3(0.45, 0.15, 0.45)), 0.0);
    s = fldU(s, kit_sdBox(q - vec3(0.0, hh, 0.0), vec3(w, hh, w)), 1.0);
    s = fldU(s, length(q - vec3(0.0, 2.0 * hh + 0.6 * rs, 0.0)) - rs, 0.0);
  } else if (k == 7) {
    float r1 = 0.45 + 0.15 * a, r2 = 0.3 + 0.12 * b, r3 = 0.2 + 0.1 * c;
    float y2 = 1.7 * r1 + 0.75 * r2, y3 = y2 + r2 + 0.7 * r3;
    float d = length(q - vec3(0.0, 0.8 * r1, 0.0)) - r1;
    d = kit_smin(d, length(q - vec3(0.0, y2, 0.0)) - r2, 0.25);
    d = kit_smin(d, length(q - vec3(0.0, y3, 0.0)) - r3, 0.25);
    s = vec2(d, 1.0);
  } else if (k == 8) {
    float R = 0.42 + 0.1 * a, rr = 0.1 + 0.04 * c, H = 1.0 + 1.6 * b;
    s = vec2(kit_sdCylY(q - vec3(0.0, 0.14, 0.0), 0.62, 0.16), 0.0);
    s = fldU(s, kit_sdTorus(q - vec3(0.0, 0.3 + 0.8 * rr, 0.0), vec2(R, rr)), 1.0);
    s = fldU(s, kit_sdCapsule(q, vec3(0.0, 0.3, 0.0), vec3(0.0, H, 0.0), 0.08), 0.0);
    s = fldU(s, length(q - vec3(0.0, H, 0.0)) - 0.17, 1.0);
  } else {
    float hx = 0.35 + 0.15 * a, hh = 0.9 + 0.7 * b, hz = 0.1 + 0.06 * c;
    float vy = q.y - (hh * 0.98480775 + hx * 0.17364818 - 0.02);
    s = vec2(kit_sdBox(vec3(0.98480775 * q.x + 0.17364818 * vy, 0.98480775 * vy - 0.17364818 * q.x, q.z), vec3(hx, hh, hz)), 1.0);
  }
  return s;
}
`;

/**
 * Build the sculpture field: cols * rows cells, `spacing` metres apart, centred on the origin.
 * The slab top is y = 0. Sculptures are authored for spacing 2.8 and scale down uniformly for a
 * smaller spacing (scale = min(1, spacing / 2.8)), so the 3x3 / 2x2 bounds hold for any spacing.
 */
export function makeField(opt = {}) {
  const cols = Math.max(1, Math.round(opt.cols ?? DEFAULTS.cols));
  const rows = Math.max(1, Math.round(opt.rows ?? DEFAULTS.rows));
  const spacing = fr(opt.spacing ?? DEFAULTS.spacing);
  const n = cols * rows;
  const U = fr(Math.min(1, spacing / REF_SPACING));
  const IU = fr(1 / U);
  const HB = fr(UNIT_HB * U);
  const TOP = fr(UNIT_TOP * U);
  const CAP3 = fr(1.5 * spacing - HB);
  const CAP2 = fr(spacing - HB);
  const ISP = fr(1 / spacing);
  const OX = (cols - 1) / 2, OZ = (rows - 1) / 2;
  const HC = cols / 2, HR = rows / 2;

  // Per-cell parameters, derived exactly like fldSculpt does in GLSL.
  const STRIDE = 12;
  const tab = new Float32Array(n * STRIDE);
  const instances = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      const h0 = hashU32(i + 1);
      const h1 = hashU32((h0 ^ K1) >>> 0);
      const h2 = hashU32((h1 ^ K2) >>> 0);
      const kind = h0 % KINDS;
      const a = (h1 & 1023) / 1024, b = ((h1 >>> 10) & 1023) / 1024, cc = ((h1 >>> 20) & 1023) / 1024;
      const gx0 = fr(fr(c - OX) * spacing), gz0 = fr(fr(r - OZ) * spacing);
      const cx = fr(gx0 + fr(fr(fr((h2 & 1023) / 1024 - 0.5) * fr(JITTER)) * U));
      const cz = fr(gz0 + fr(fr(fr(((h2 >>> 10) & 1023) / 1024 - 0.5) * fr(JITTER)) * U));
      // Rotation without trig: (cs, sn) = ((1 - t^2), 2t) / (1 + t^2) for t in [-1, 1) covers
      // -90..90 degrees in 256 steps, and one more bit flips it to the other half turn. GPU sin /
      // cos are only good to about 1e-4 on some drivers; + - * / match the CPU to an ulp.
      const tq = fr(((h2 >>> 20) & 255) * 0.0078125 - 1);
      const tden = fr(1 + fr(tq * tq));
      const flip = ((h2 >>> 28) & 1) ? -1 : 1;
      const rcs = fr(flip * fr(fr(1 - fr(tq * tq)) / tden)), rsn = fr(flip * fr(fr(2 * tq) / tden));
      const ang = Math.atan2(rsn, rcs);
      const o = i * STRIDE;
      tab[o] = kind; tab[o + 1] = cx; tab[o + 2] = cz; tab[o + 3] = rcs; tab[o + 4] = rsn;
      tab[o + 5] = a; tab[o + 6] = b; tab[o + 7] = cc; tab[o + 8] = gx0; tab[o + 9] = gz0;
      instances.push({ kind, cx, cz, angle: ang, a, b, c: cc, palette: hashU32((h2 ^ KP) >>> 0) });
    }
  }

  const thick = 0.4;
  const margin = 1.0;
  const gx = fr(cols * spacing * 0.5 + margin);
  const gz = fr(rows * spacing * 0.5 + margin);
  const ground = { gx, gz, thick, cy: fr(-thick * 0.5) };
  // The bake grid starts one brick below bounds.min. A brick is stored when its centre is within
  // half a brick diagonal of the surface, and the slab alone spans 0.4 m, so the Y origin decides
  // whether the slab costs two or three brick layers. -1.42 gives two layers at level 0 and one at
  // level 1 for the high preset (two and two for draft, two at level 0 for ultra).
  const bounds = {
    min: [-gx - 0.15, -1.42, -gz - 0.15],
    max: [gx + 0.15, TOP + 0.3, gz + 0.15],
  };

  function groundAt(x, y, z) {
    return box(x, y - ground.cy, z, ground.gx, ground.thick * 0.5, ground.gz);
  }

  // Distance to the sculpture of cell i (world units). Writes PART[0].
  function sculpt(i, x, y, z) {
    const o = i * STRIDE;
    const px = (x - tab[o + 1]) * IU, py = y * IU, pz = (z - tab[o + 2]) * IU;
    const cs = tab[o + 3], sn = tab[o + 4];
    return kindSD(tab[o], cs * px + sn * pz, py, cs * pz - sn * px, tab[o + 5], tab[o + 6], tab[o + 7]) * U;
  }

  // min over the slab, a block of cells and `cap`. c0/r0 is the first cell, span cells per axis.
  function block(x, y, z, c0, r0, span, cap) {
    let d = Math.min(groundAt(x, y, z), cap);
    const c1 = Math.min(c0 + span - 1, cols - 1), r1 = Math.min(r0 + span - 1, rows - 1);
    for (let r = Math.max(r0, 0); r <= r1; r++) {
      for (let c = Math.max(c0, 0); c <= c1; c++) {
        const i = r * cols + c, o = i * STRIDE;
        const ox = x - tab[o + 8], oz = z - tab[o + 9];
        if (Math.max(Math.sqrt(ox * ox + oz * oz) - HB, y - TOP) >= d) continue;
        const sd = sculpt(i, x, y, z);
        if (sd < d) d = sd;
      }
    }
    return d;
  }

  function evalFast(x, y, z) {
    return block(x, y, z, Math.floor(x * ISP + HC) - 1, Math.floor(z * ISP + HR) - 1, 3, CAP3);
  }
  function evalNear(x, y, z) {
    return block(x, y, z, Math.floor(x * ISP + HC - 0.5), Math.floor(z * ISP + HR - 0.5), 2, CAP2);
  }
  function evalNaive(x, y, z) {
    let d = groundAt(x, y, z);
    for (let i = 0; i < n; i++) { const sd = sculpt(i, x, y, z); if (sd < d) d = sd; }
    return d;
  }
  /** Exact id at a point: { cell: -1 for the slab or the cell index, part, d }. 2x2 block, no cap. */
  function idAt(x, y, z) {
    let d = groundAt(x, y, z), cell = -1, part = 0;
    const c0 = Math.floor(x * ISP + HC - 0.5), r0 = Math.floor(z * ISP + HR - 0.5);
    for (let r = Math.max(r0, 0); r <= Math.min(r0 + 1, rows - 1); r++) {
      for (let c = Math.max(c0, 0); c <= Math.min(c0 + 1, cols - 1); c++) {
        const sd = sculpt(r * cols + c, x, y, z);
        if (sd < d) { d = sd; cell = r * cols + c; part = PART[0]; }
      }
    }
    return { cell, part, d };
  }

  function many(xyz) {
    const m = xyz.length / 3;
    const out = new Float32Array(m);
    for (let i = 0; i < m; i++) out[i] = evalFast(xyz[i * 3], xyz[i * 3 + 1], xyz[i * 3 + 2]);
    return out;
  }

  const K = { cols, rows, n, spacing, ISP, U, IU, HB, TOP, CAP3, CAP2, OX, OZ, HC, HR, ground };
  const glslLive = fieldGLSL(K, 'ENGINE_ZERO');
  // uBase is a uniform (left at 0) so the baker's driver does not unroll one body per instance.
  const glslBake = `uniform int uBase;\n` + fieldGLSL(K, 'uBase') + '\nfloat brkField(vec3 p) { return fieldFast(p); }\n';

  return {
    cols, rows, spacing, count: n, instances, ground, bounds,
    scale: U, bound: HB, top: TOP, capFast: CAP3, capNear: CAP2,
    many, evalFast, evalNear, evalNaive, idAt,
    glslLive, glslBake,
  };
}

function fieldGLSL(K, loopStart) {
  const g = K.ground;
  return `${SDFKIT_CORE}
const int FLD_COLS = ${K.cols};
const int FLD_ROWS = ${K.rows};
const int FLD_N = ${K.n};
const float FLD_SP = ${gf(K.spacing)};
const float FLD_ISP = ${gf(K.ISP)};
const float FLD_U = ${gf(K.U)};
const float FLD_IU = ${gf(K.IU)};
const float FLD_HB = ${gf(K.HB)};
const float FLD_TOP = ${gf(K.TOP)};
const float FLD_CAP3 = ${gf(K.CAP3)};   // fieldFast == min(true field, FLD_CAP3)
const float FLD_CAP2 = ${gf(K.CAP2)};   // fieldNear == min(true field, FLD_CAP2)
const float FLD_OX = ${gf(K.OX)};
const float FLD_OZ = ${gf(K.OZ)};
const float FLD_HC = ${gf(K.HC)};
const float FLD_HR = ${gf(K.HR)};
const float FLD_GX = ${gf(g.gx)};
const float FLD_GZ = ${gf(g.gz)};
const float FLD_HT = ${gf(g.thick * 0.5)};
const float FLD_GY = ${gf(g.cy)};

uint fldHashU(uint x) {
  // 0x7feb352d and 0x846ca68b, built from literals that fit in signed 31 bits.
  // Added at runtime so a frontend cannot fold the sum back into a signed overflow.
  uint k2 = 1073741824u;
  k2 += 1147971211u;
  x ^= x >> 16u;
  x *= 2146121005u;
  x ^= x >> 15u;
  x *= k2;
  x ^= x >> 16u;
  return x;
}
float fldHash01(uint x) { return float(fldHashU(x) >> 8u) / 16777216.0; }

float fldGround(vec3 p) {
  return kit_sdBox(vec3(p.x, p.y - FLD_GY, p.z), vec3(FLD_GX, FLD_HT, FLD_GZ));
}
${GLSL_KINDS}
// Sculpture of cell (c, r): (distance, part). Everything comes from the cell hash.
vec2 fldSculpt(vec3 p, int c, int r) {
  uint h0 = fldHashU(uint(r * FLD_COLS + c + 1));
  uint h1 = fldHashU(h0 ^ ${K1}u);
  uint h2 = fldHashU(h1 ^ ${K2}u);
  float a = float(h1 & 1023u) * 0.0009765625;
  float b = float((h1 >> 10u) & 1023u) * 0.0009765625;
  float cc = float((h1 >> 20u) & 1023u) * 0.0009765625;
  float cx = (float(c) - FLD_OX) * FLD_SP + (float(h2 & 1023u) * 0.0009765625 - 0.5) * ${gf(JITTER)} * FLD_U;
  float cz = (float(r) - FLD_OZ) * FLD_SP + (float((h2 >> 10u) & 1023u) * 0.0009765625 - 0.5) * ${gf(JITTER)} * FLD_U;
  // Rational rotation (no sin / cos, see makeField): 256 steps over a half turn plus a flip bit.
  float tq = float((h2 >> 20u) & 255u) * 0.0078125 - 1.0;
  float flip = ((h2 >> 28u) & 1u) == 1u ? -1.0 : 1.0;
  float cs = flip * ((1.0 - tq * tq) / (1.0 + tq * tq)), sn = flip * ((2.0 * tq) / (1.0 + tq * tq));
  vec3 q = vec3(p.x - cx, p.y, p.z - cz) * FLD_IU;
  q = vec3(cs * q.x + sn * q.z, q.y, cs * q.z - sn * q.x);
  vec2 s = fldKind(int(h0 % ${KINDS}u), q, a, b, cc);
  return vec2(s.x * FLD_U, s.y);
}
// min(slab, cells [c0, c0 + span) x [r0, r0 + span), cap). The cull never changes the min.
float fldBlock(vec3 p, int c0, int r0, int span, float cap) {
  float d = min(fldGround(p), cap);
  int c1 = min(c0 + span - 1, FLD_COLS - 1), r1 = min(r0 + span - 1, FLD_ROWS - 1);
  for (int r = max(r0, 0); r <= r1; r++) {
    for (int c = max(c0, 0); c <= c1; c++) {
      vec2 o = p.xz - vec2((float(c) - FLD_OX) * FLD_SP, (float(r) - FLD_OZ) * FLD_SP);
      if (max(length(o) - FLD_HB, p.y - FLD_TOP) >= d) continue;
      d = min(d, fldSculpt(p, c, r).x);
    }
  }
  return d;
}
// 3x3 cells around p: min(true field, FLD_CAP3). Exact below FLD_CAP3, Lipschitz 1 everywhere.
float fieldFast(vec3 p) {
  return fldBlock(p, int(floor(p.x * FLD_ISP + FLD_HC)) - 1, int(floor(p.z * FLD_ISP + FLD_HR)) - 1, 3, FLD_CAP3);
}
// 2x2 nearest cells: min(true field, FLD_CAP2). Use only where the result is below FLD_CAP2.
float fieldNear(vec3 p) {
  return fldBlock(p, int(floor(p.x * FLD_ISP + FLD_HC - 0.5)), int(floor(p.z * FLD_ISP + FLD_HR - 0.5)), 2, FLD_CAP2);
}
// Exact id at a surface point: (cell index or -1 for the slab, part, distance).
vec3 fldId(vec3 p) {
  vec3 best = vec3(-1.0, 0.0, fldGround(p));
  int c0 = int(floor(p.x * FLD_ISP + FLD_HC - 0.5)), r0 = int(floor(p.z * FLD_ISP + FLD_HR - 0.5));
  for (int r = max(r0, 0); r <= min(r0 + 1, FLD_ROWS - 1); r++) {
    for (int c = max(c0, 0); c <= min(c0 + 1, FLD_COLS - 1); c++) {
      vec2 s = fldSculpt(p, c, r);
      if (s.x < best.z) best = vec3(float(r * FLD_COLS + c), s.y, s.x);
    }
  }
  return best;
}
uint fldPalette(int cell) {
  uint h0 = fldHashU(uint(cell + 1));
  uint h1 = fldHashU(h0 ^ ${K1}u);
  uint h2 = fldHashU(h1 ^ ${K2}u);
  return fldHashU(h2 ^ ${KP}u);
}
// The true field by the honest loop over every cell (no grid, no cull).
float fieldSlow(vec3 p) {
  float d = fldGround(p);
  for (int i = ${loopStart}; i < FLD_N; i++) {
    int r = i / FLD_COLS;
    d = min(d, fldSculpt(p, i - r * FLD_COLS, r).x);
  }
  return d;
}
`;
}
