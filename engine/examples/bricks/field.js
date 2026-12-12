// A field of varied exact primitives on a finite slab. The union is a true SDF (Lipschitz 1):
// each primitive is exact, they meet the slab at a point and do not overlap interiors, and the
// union of exact SDFs is the min. `evalFast` skips a primitive whose bounding sphere cannot
// improve the min; `evalNaive` does not. Both return the same number. The live analytic mode
// uses the naive loop so the cost of hundreds of instances stays visible. The baker and the
// hybrid near-band use the culled field, which is the same distance.
import { SDFKIT_CORE } from '../../core/sdfkit.glsl.js';
import { sdBox, sdCapsule, sdCappedCylinder, sdRoundBox, sdTorus } from '../../core/sdf.js';

export const BAKE_PRESETS = {
  draft: { voxel: 0.22, bits: 8, levels: 2, bandVoxels: 6, lodBias: 1.25 },
  high: { voxel: 0.16, bits: 16, levels: 3, bandVoxels: 6, lodBias: 1.25 },
  ultra: { voxel: 0.11, bits: 16, levels: 3, bandVoxels: 7, lodBias: 1.25 },
};

const KINDS = 6;
const STRIDE = 10;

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

function u01(i, salt) {
  return hash01(Math.imul(i + 1, 0x9e3779b1) ^ Math.imul(salt + 1, 0x85ebca6b));
}

function q4(x) { return Math.fround(Math.round(x * 1e4) / 1e4); }

function gf(x) {
  const f = Math.fround(x);
  // Nine significant digits round-trip every float32, so the GLSL literals match the JS field.
  let s = f.toPrecision(9);
  if (!/[.eE]/.test(s)) s += '.0';
  return s;
}

/**
 * Build the sculpture field.
 * cols * rows instances, spacing metres apart, centred on the origin. The slab top is y = 0.
 */
export function makeField(opt = {}) {
  const cols = Math.max(1, opt.cols ?? 12);
  const rows = Math.max(1, opt.rows ?? 10);
  const spacing = opt.spacing ?? 2.8;
  const n = cols * rows;
  const tab = new Float32Array(n * STRIDE);
  const instances = [];
  let maxReach = 0;
  let maxTop = 0.5;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      const kind = hashU32(i + 1) % KINDS;
      const a = u01(i, 1);
      const b = u01(i, 2);
      const cx = q4((c - (cols - 1) / 2) * spacing);
      const cz = q4((r - (rows - 1) / 2) * spacing);
      let cy, p0, p1, p2, p3, bound, top;
      if (kind === 0) {
        p0 = q4(0.38 + 0.28 * a); p1 = 0; p2 = 0; p3 = 0;
        cy = p0; bound = p0; top = p0 * 2;
      } else if (kind === 1) {
        p0 = q4(0.28 + 0.22 * a); p1 = q4(0.32 + 0.5 * b); p2 = q4(0.26 + 0.2 * u01(i, 3)); p3 = 0;
        cy = p1; bound = Math.hypot(p0, p1, p2); top = p1 * 2;
      } else if (kind === 2) {
        p0 = q4(0.32 + 0.16 * a); p1 = q4(0.09 + 0.07 * b); p2 = 0; p3 = 0;
        cy = p1; bound = p0 + p1; top = p1 * 2;
      } else if (kind === 3) {
        p0 = q4(0.28 + 0.4 * a); p1 = q4(0.12 + 0.1 * b); p2 = 0; p3 = 0;
        cy = q4(p0 + p1); bound = p0 + p1; top = (p0 + p1) * 2;
      } else if (kind === 4) {
        p0 = q4(0.2 + 0.18 * a); p1 = q4(0.34 + 0.45 * b); p2 = 0; p3 = 0;
        cy = p1; bound = Math.hypot(p0, p1); top = p1 * 2;
      } else {
        p0 = q4(0.3 + 0.2 * a); p1 = q4(0.3 + 0.42 * b); p2 = q4(0.26 + 0.16 * u01(i, 3));
        p3 = q4(0.05 + 0.04 * u01(i, 4));
        cy = p1; bound = Math.hypot(p0, p1, p2); top = p1 * 2;
      }
      bound = q4(bound + 1e-3);
      cy = q4(cy);
      const o = i * STRIDE;
      tab[o] = kind; tab[o + 1] = cx; tab[o + 2] = cy; tab[o + 3] = cz;
      tab[o + 4] = p0; tab[o + 5] = p1; tab[o + 6] = p2; tab[o + 7] = p3; tab[o + 8] = bound;
      instances.push({ kind, cx, cy, cz, p0, p1, p2, p3, bound });
      maxReach = Math.max(maxReach, Math.abs(cx) + bound, Math.abs(cz) + bound);
      maxTop = Math.max(maxTop, top);
    }
  }

  const CELL = 2.5;
  const buckets = new Map();
  let maxBound = 0;
  for (let i = 0; i < n; i++) {
    const o = i * STRIDE;
    if (tab[o + 8] > maxBound) maxBound = tab[o + 8];
    const key = (Math.floor(tab[o + 1] / CELL) + 512) + (Math.floor(tab[o + 3] / CELL) + 512) * 2048;
    let list = buckets.get(key);
    if (!list) buckets.set(key, list = []);
    list.push(i);
  }

  const thick = 0.4;
  const gx = q4(maxReach + 1.2);
  const gz = q4(maxReach + 1.2);
  const ground = { gx, gz, thick, cy: q4(-thick * 0.5) };
  const bounds = {
    min: [q4(-gx - 0.15), q4(-thick - 0.15), q4(-gz - 0.15)],
    max: [q4(gx + 0.15), q4(maxTop + 0.3), q4(gz + 0.15)],
  };

  function one(i, x, y, z) {
    const o = i * STRIDE;
    const dx = x - tab[o + 1], dy = y - tab[o + 2], dz = z - tab[o + 3];
    const k = tab[o];
    const p0 = tab[o + 4], p1 = tab[o + 5], p2 = tab[o + 6], p3 = tab[o + 7];
    if (k === 0) return Math.hypot(dx, dy, dz) - p0;
    if (k === 1) return sdBox(dx, dy, dz, p0, p1, p2);
    if (k === 2) return sdTorus(dx, dy, dz, p0, p1);
    if (k === 3) return sdCapsule(dx, dy, dz, 0, -p0, 0, 0, p0, 0, p1);
    if (k === 4) return sdCappedCylinder(dx, dy, dz, p0, p1);
    return sdRoundBox(dx, dy, dz, p0, p1, p2, p3);
  }

  function groundAt(x, y, z) {
    return sdBox(x, y - ground.cy, z, ground.gx, ground.thick * 0.5, ground.gz);
  }

  function consider(i, x, y, z, d, cull) {
    const o = i * STRIDE;
    const dx = x - tab[o + 1], dy = y - tab[o + 2], dz = z - tab[o + 3];
    if (cull && Math.hypot(dx, dy, dz) - tab[o + 8] >= d) return d;
    const sd = one(i, x, y, z);
    return sd < d ? sd : d;
  }

  function evalAt(x, y, z, cull) {
    let d = groundAt(x, y, z);
    if (!cull) {
      for (let i = 0; i < n; i++) d = consider(i, x, y, z, d, false);
      return d;
    }
    // Centres live in a grid. Anything that can beat `d` lies within d + maxBound.
    const reach = d + maxBound;
    const x0 = Math.floor((x - reach) / CELL);
    const x1 = Math.floor((x + reach) / CELL);
    const z0 = Math.floor((z - reach) / CELL);
    const z1 = Math.floor((z + reach) / CELL);
    for (let ix = x0; ix <= x1; ix++) {
      for (let iz = z0; iz <= z1; iz++) {
        const list = buckets.get((ix + 512) + (iz + 512) * 2048);
        if (!list) continue;
        for (let n = 0; n < list.length; n++) d = consider(list[n], x, y, z, d, true);
      }
    }
    return d;
  }

  function many(xyz) {
    const m = xyz.length / 3;
    const out = new Float32Array(m);
    for (let i = 0; i < m; i++) out[i] = evalAt(xyz[i * 3], xyz[i * 3 + 1], xyz[i * 3 + 2], true);
    return out;
  }

  const glslLive = fieldGLSL(instances, ground, spacing, 'ENGINE_ZERO');
  // uBase is a uniform (left at 0) so the baker's driver does not unroll one body per instance.
  const glslBake = `uniform int uBase;\n` + fieldGLSL(instances, ground, spacing, 'uBase') + '\nfloat brkField(vec3 p) { return fieldFast(p); }\n';

  return {
    cols, rows, spacing, count: n, tab, instances, ground, bounds,
    many, evalFast: (x, y, z) => evalAt(x, y, z, true), evalNaive: (x, y, z) => evalAt(x, y, z, false),
    glslLive, glslBake,
  };
}

function vec4List(rows) {
  const lines = [];
  for (let i = 0; i < rows.length; i += 2) {
    const a = rows[i];
    const b = rows[i + 1];
    const left = `vec4(${gf(a[0])}, ${gf(a[1])}, ${gf(a[2])}, ${gf(a[3])})`;
    lines.push(b ? `${left}, vec4(${gf(b[0])}, ${gf(b[1])}, ${gf(b[2])}, ${gf(b[3])})` : left);
  }
  return lines.join(',\n  ');
}

function fieldGLSL(instances, ground, spacing, loopStart) {
  const n = instances.length;
  const A = instances.map((o) => [o.kind, o.cx, o.cy, o.cz]);
  const B = instances.map((o) => [o.p0, o.p1, o.p2, o.p3]);
  const R = instances.map((o) => gf(o.bound)).join(', ');
  return `${SDFKIT_CORE}
const int FLD_N = ${n};
const float FLD_SP = ${gf(spacing)};
const float FLD_GX = ${gf(ground.gx)};
const float FLD_GZ = ${gf(ground.gz)};
const float FLD_HT = ${gf(ground.thick * 0.5)};
const float FLD_GY = ${gf(ground.cy)};
const vec4 FLD_A[${n}] = vec4[${n}](
  ${vec4List(A)}
);
const vec4 FLD_B[${n}] = vec4[${n}](
  ${vec4List(B)}
);
const float FLD_R[${n}] = float[${n}](${R});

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
float fldOne(vec4 a, vec4 b, vec3 p) {
  vec3 q = p - a.yzw;
  int k = int(a.x + 0.5);
  if (k == 0) return length(q) - b.x;
  if (k == 1) return kit_sdBox(q, b.xyz);
  if (k == 2) return kit_sdTorus(q, b.xy);
  if (k == 3) return kit_sdCapsule(q, vec3(0.0, -b.x, 0.0), vec3(0.0, b.x, 0.0), b.y);
  if (k == 4) return kit_sdCylY(q, b.x, b.y);
  return kit_sdRoundBox(q, b.xyz, b.w);
}
float fieldFast(vec3 p) {
  float d = fldGround(p);
  for (int i = ${loopStart}; i < FLD_N; i++) {
    vec4 a = FLD_A[i];
    vec3 q = p - a.yzw;
    if (length(q) - FLD_R[i] >= d) continue;
    d = min(d, fldOne(a, FLD_B[i], p));
  }
  return d;
}
float fieldSlow(vec3 p) {
  float d = fldGround(p);
  for (int i = ${loopStart}; i < FLD_N; i++) d = min(d, fldOne(FLD_A[i], FLD_B[i], p));
  return d;
}
`;
}
