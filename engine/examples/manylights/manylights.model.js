// MANY LIGHTS — a "hall of primitives" at night, lit only by hundreds of small coloured lights (demo scene of the
// ReSTIR many-lights renderer; ./classic.html shows it in the classic sun renderer, where the bulbs are emissive dots).
//
// Layout (metres, Y up): hall x -16..16, z -6..6, y 0..7. Portal frames (pilasters + ceiling beam) every 4 m at
// x = -16, -12, .. 16. Two rows of pedestals at z = -2.6 / +2.6, one per 4 m cell (x = -14, -10, .. 14), each with one
// SDF specimen; the centre aisle is free.
//
// Lights (the JS list of lights() and the emissive SDFs of map() are the same formulas):
//   - bulbs on a jittered lattice gridX x 2 x gridZ over x -15.5..15.5, y 1.1..6.2, z -5.5..5.5; every per-cell value
//     comes from an integer hash (ml_pcg), so GLSL and JS agree exactly. A fraction moveFrac orbits its rest position
//     on a small tilted circle (a pure function of iTime). A bulb never leaves the inner part of its cell
//     (rest jitter +-0.16 cell, orbit <= 0.14 x smallest cell side, radius <= 0.06), which makes "bulb of this cell,
//     else distance to the cell wall + margin" a valid distance bound;
//   - 4 tube lights under the beams at x = -12, -4, 4, 12;
//   - 6 spot lights in small ceiling housings above pedestals, aimed straight down.
//
// map() cost: hall shell + portal frame, one pedestal + one specimen (only near them), one tube + one housing (only
// near the ceiling), one bulb (5 hashes, 11 for a mover; only when the lattice can beat the current distance).
// mapSolid() is map() without the emitters (bulbs, tubes), for light-visibility rays that should not be blocked by lamps.
import { SDFKIT_CORE, SDFKIT_DEFORM } from '../../core/index.js';

// ---------------------------------------------------------------- shared constants (JS and GLSL)
const LAT_LO = [-15.5, 1.1, -5.5], LAT_HI = [15.5, 6.2, 5.5], LAT_NY = 2;
const JITTER = 0.32;              // rest position = cell centre + (rand - 0.5) * JITTER * cell size
const ORBIT_LO = 0.07, ORBIT_HI = 0.14;   // orbit radius, in smallest cell sides
const BULB_R0 = 0.035, BULB_R1 = 0.06;
const TILT = 1.2;                 // orbit plane tilt range (rad, +-0.6 about horizontal)
const TAU = 6.2831853;
const WARM = [1.0, 0.85, 0.65];
const SALT = { jx: 1, jy: 2, jz: 3, hue: 4, mover: 5, orbit: 6, speed: 7, sign: 8, phase: 9, tilt: 10, heading: 11, radius: 12, white: 13, kind: 14 };

const BULB_INTENSITY = 0.11, BULB_REF_COUNT = 1024;   // per bulb at 1024 lights; scaled so the total stays constant
const TUBE_INTENSITY = 3, SPOT_INTENSITY = 10;
const TUBE_Y = 6.6, TUBE_R = 0.04, TUBE_HALF = 1.5;
const TUBES = [   // x, colour
  [-12, [1.0, 0.95, 0.88]], [-4, [0.3, 0.9, 1.0]], [4, [1.0, 0.3, 0.85]], [12, [1.0, 0.7, 0.3]],
];
const ROW_Z = 2.6;
const SPOT_Y = 6.82, SPOT_R = 0.05, SPOT_INNER = 18, SPOT_OUTER = 28;   // cone half-angles (deg)
const SPOT_WARM = [1.0, 0.9, 0.75], SPOT_COOL = [0.8, 0.9, 1.0];

const f = (x) => { const s = String(+x.toFixed(6)); return /[.e]/.test(s) ? s : s + '.0'; };
const v3 = (a) => `vec3(${a.map(f).join(', ')})`;

// ---------------------------------------------------------------- JS light list
function pcg(v) {
  const s = (Math.imul(v, 747796405) + 2891336453) >>> 0;
  const w = Math.imul(((s >>> ((s >>> 28) + 4)) ^ s) >>> 0, 277803737) >>> 0;
  return ((w >>> 22) ^ w) >>> 0;
}
// per-cell random in [0, 1): 24 bits, identical to ml_rand() in the GLSL
function cellRand(ix, iy, iz, salt) { return (pcg((ix + 131 * iy + 1777 * iz + 7919 * salt) >>> 0) >>> 8) / 16777216; }

function lattice(params = {}) {
  const nx = Math.round(params.gridX ?? 32), nz = Math.round(params.gridZ ?? 8);
  const n = [nx, LAT_NY, nz];
  const size = n.map((k, i) => (LAT_HI[i] - LAT_LO[i]) / k);
  return { n, size, minDim: Math.min(...size) };
}

function bulbColor(ix, iy, iz) {
  if (cellRand(ix, iy, iz, SALT.white) < 0.1) return WARM.slice();
  const h = cellRand(ix, iy, iz, SALT.hue);
  const c = [0, 0.33, 0.67].map((o) => { const v = 0.5 + 0.5 * Math.cos(TAU * (h + o)); return v * v; });
  const m = Math.max(c[0], c[1], c[2]);
  return c.map((v) => v / m);
}

// one lattice bulb at time t: { pos, radius, mover, cell } (same arithmetic order as ml_bulb() in the GLSL)
export function bulbAt(ix, iy, iz, t, params = {}) {
  const { size, minDim } = lattice(params);
  const c = [ix, iy, iz];
  const salts = [SALT.jx, SALT.jy, SALT.jz];
  const pos = c.map((k, i) => LAT_LO[i] + (k + 0.5) * size[i] + (cellRand(ix, iy, iz, salts[i]) - 0.5) * JITTER * size[i]);
  const mover = cellRand(ix, iy, iz, SALT.mover) < Math.fround(params.moveFrac ?? 0.35);
  if (mover) {
    const rad = (ORBIT_LO + (ORBIT_HI - ORBIT_LO) * cellRand(ix, iy, iz, SALT.orbit)) * minDim;
    const w = (0.4 + cellRand(ix, iy, iz, SALT.speed)) * (cellRand(ix, iy, iz, SALT.sign) < 0.5 ? -1 : 1);
    const th = TAU * cellRand(ix, iy, iz, SALT.phase) + w * t * (params.speed ?? 1);
    const tilt = (cellRand(ix, iy, iz, SALT.tilt) - 0.5) * TILT;
    const hd = TAU * cellRand(ix, iy, iz, SALT.heading);
    const ch = Math.cos(hd), sh = Math.sin(hd), ct = Math.cos(tilt), st = Math.sin(tilt), cs = Math.cos(th), sn = Math.sin(th);
    pos[0] += rad * (cs * ch - sn * sh * ct);
    pos[1] += rad * (sn * st);
    pos[2] += rad * (cs * sh + sn * ch * ct);
  }
  return { pos, radius: BULB_R0 + (BULB_R1 - BULB_R0) * cellRand(ix, iy, iz, SALT.radius), mover, cell: c };
}

// spot i (0..5): above the pedestal of cell i + 1, rows alternating
function spotXZ(i) { const cell = i + 1; return [-14 + 4 * cell, cell % 2 === 1 ? -ROW_Z : ROW_Z]; }

export function lightCount(params = {}) {
  const { n } = lattice(params);
  return n[0] * n[1] * n[2] + TUBES.length + 6;
}

// Light list at time t (seconds) for params { gridX, gridZ, speed, moveFrac }: lattice bulbs (x-major, then y, then z),
// then the 4 tubes, then the 6 spots.
export function lights(t = 0, params = {}) {
  const { n } = lattice(params);
  const out = [];
  const intensity = BULB_INTENSITY * BULB_REF_COUNT / (n[0] * n[1] * n[2]);
  for (let ix = 0; ix < n[0]; ix++) for (let iy = 0; iy < n[1]; iy++) for (let iz = 0; iz < n[2]; iz++) {
    const b = bulbAt(ix, iy, iz, t, params);
    out.push({ type: cellRand(ix, iy, iz, SALT.kind) < 0.7 ? 'sphere' : 'point', pos: b.pos, color: bulbColor(ix, iy, iz), intensity, radius: b.radius });
  }
  for (const [x, color] of TUBES) out.push({ type: 'tube', pos: [x, TUBE_Y, -TUBE_HALF], end: [x, TUBE_Y, TUBE_HALF], color: color.slice(), intensity: TUBE_INTENSITY, radius: TUBE_R });
  for (let i = 0; i < 6; i++) {
    const [x, z] = spotXZ(i);
    out.push({ type: 'spot', pos: [x, SPOT_Y, z], dir: [0, -1, 0], color: (i % 2 ? SPOT_COOL : SPOT_WARM).slice(), intensity: SPOT_INTENSITY, radius: SPOT_R, inner: SPOT_INNER, outer: SPOT_OUTER });
  }
  return out;
}

// ---------------------------------------------------------------- GLSL
const GLSL = /* glsl */ `
${SDFKIT_CORE}
${SDFKIT_DEFORM}

const vec3 ML_LO = ${v3(LAT_LO)}, ML_HI = ${v3(LAT_HI)};
const float ML_ROWZ = ${f(ROW_Z)};
const float ML_PEDH = 0.8;          // pedestal height
const float ML_SPECY = 1.25;        // specimen centre height (specimens fit a 0.42 sphere, bounded by 0.5)
const mat2 ML_TURN = mat2(0.8253, 0.5646, -0.5646, 0.8253);   // fixed 0.6 rad turn about Y

// ================================================================ primitives not in the kit (iq, exact)
float ml_box2(vec2 p, vec2 b) { vec2 q = abs(p) - b; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0); }
float ml_boxFrame(vec3 p, vec3 b, float e) {
  p = abs(p) - b; vec3 q = abs(p + e) - e;
  return min(min(length(max(vec3(p.x, q.y, q.z), 0.0)) + min(max(p.x, max(q.y, q.z)), 0.0),
                 length(max(vec3(q.x, p.y, q.z), 0.0)) + min(max(q.x, max(p.y, q.z)), 0.0)),
                 length(max(vec3(q.x, q.y, p.z), 0.0)) + min(max(q.x, max(q.y, p.z)), 0.0));
}
float ml_link(vec3 p, float le, float r1, float r2) {
  vec3 q = vec3(p.x, max(abs(p.y) - le, 0.0), p.z);
  return length(vec2(length(q.xy) - r1, q.z)) - r2;
}
// axis Y, half height h, radius r1 at y = -h, r2 at y = +h
float ml_cappedCone(vec3 p, float h, float r1, float r2) {
  vec2 q = vec2(length(p.xz), p.y);
  vec2 k1 = vec2(r2, h), k2 = vec2(r2 - r1, 2.0 * h);
  vec2 ca = vec2(q.x - min(q.x, (q.y < 0.0) ? r1 : r2), abs(q.y) - h);
  vec2 cb = q - k1 + k2 * clamp(dot(k1 - q, k2) / dot(k2, k2), 0.0, 1.0);
  float s = (cb.x < 0.0 && ca.y < 0.0) ? -1.0 : 1.0;
  return s * sqrt(min(dot(ca, ca), dot(cb, cb)));
}
float ml_roundCone(vec3 p, float r1, float r2, float h) {
  float b = (r1 - r2) / h, a = sqrt(1.0 - b * b);
  vec2 q = vec2(length(p.xz), p.y);
  float k = dot(q, vec2(-b, a));
  if (k < 0.0) return length(q) - r1;
  if (k > a * h) return length(q - vec2(0.0, h)) - r2;
  return dot(q, vec2(a, b)) - r1;
}
float ml_hexPrism(vec3 p, vec2 h) {
  const vec3 k = vec3(-0.8660254, 0.5, 0.57735);
  p = abs(p);
  p.xy -= 2.0 * min(dot(k.xy, p.xy), 0.0) * k.xy;
  vec2 d = vec2(length(p.xy - vec2(clamp(p.x, -k.z * h.x, k.z * h.x), h.x)) * sign(p.y - h.x), p.z - h.y);
  return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}
float ml_octahedron(vec3 p, float s) {
  p = abs(p);
  float m = p.x + p.y + p.z - s;
  vec3 q;
  if (3.0 * p.x < m) q = p.xyz;
  else if (3.0 * p.y < m) q = p.yzx;
  else if (3.0 * p.z < m) q = p.zxy;
  else return m * 0.57735027;
  float k = clamp(0.5 * (q.z - q.y + s), 0.0, s);
  return length(vec3(q.x, q.y - s + k, q.z - k));
}

// ================================================================ specimens (local frame: centre at origin, y up)
// i = column (0..7 along x) + 8 * row (0: z = -2.6, 1: z = +2.6)
float ml_specimen(int i, vec3 p) {
  if (i < 8) {
    if (i == 0) return kit_sdSphere(p, 0.36);
    if (i == 1) return kit_sdTorus(p.xzy, vec2(0.27, 0.1));
    if (i == 2) return kit_sdBox(vec3(ML_TURN * p.xz, p.y).xzy, vec3(0.26));
    if (i == 3) return kit_sdRoundBox(p, vec3(0.3, 0.22, 0.3), 0.08);
    if (i == 4) return kit_sdCapsule(p, vec3(-0.2, -0.22, 0.0), vec3(0.2, 0.22, 0.0), 0.13);
    if (i == 5) return kit_sdCylY(p, 0.26, 0.34);
    if (i == 6) return ml_cappedCone(p, 0.36, 0.32, 0.04);
    return ml_octahedron(p, 0.42);
  }
  if (i == 8) return ml_hexPrism(p, vec2(0.3, 0.22));
  if (i == 9) return ml_link(p, 0.13, 0.17, 0.065);
  if (i == 10) return kit_sdRoundBox(kit_twist(p, 1.6), vec3(0.2, 0.36, 0.2), 0.03) / 1.6;   // twist Lipschitz bound within 0.6 m
  if (i == 11) return kit_smin(kit_smin(kit_sdSphere(p - vec3(-0.14, -0.1, 0.0), 0.22), kit_sdSphere(p - vec3(0.14, -0.08, 0.05), 0.2), 0.2),
                               kit_sdSphere(p - vec3(0.0, 0.17, -0.03), 0.18), 0.2);
  if (i == 12) return kit_sdEllipsoid(p, vec3(0.4, 0.26, 0.3));
  if (i == 13) return ml_roundCone(p + vec3(0.0, 0.2, 0.0), 0.2, 0.08, 0.42);
  if (i == 14) return ml_boxFrame(vec3(ML_TURN * p.xz, p.y).xzy, vec3(0.3), 0.045);
  return max(abs(kit_sdSphere(p, 0.34)) - 0.03, dot(p, vec3(0.0, 0.8, -0.6)) - 0.08);          // shell cut open toward the aisle
}

// ================================================================ light lattice (mirrored by lights() in JS)
uint ml_pcg(uint v) { uint s = v * 747796405u + 2891336453u; uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u; return (w >> 22u) ^ w; }
float ml_rand(ivec3 c, uint salt) {
  return float(ml_pcg(uint(c.x) + 131u * uint(c.y) + 1777u * uint(c.z) + 7919u * salt) >> 8u) / 16777216.0;
}
vec3 ml_count() { return vec3(floor(gridX + 0.5), ${f(LAT_NY)}, floor(gridZ + 0.5)); }
// bulb of cell c: centre (xyz) and radius (w)
vec4 ml_bulb(ivec3 c, vec3 size, float minDim) {
  vec3 pos = ML_LO + (vec3(c) + 0.5) * size + (vec3(ml_rand(c, 1u), ml_rand(c, 2u), ml_rand(c, 3u)) - 0.5) * ${f(JITTER)} * size;
  if (ml_rand(c, 5u) < moveFrac) {
    float rad = (${f(ORBIT_LO)} + ${f(ORBIT_HI - ORBIT_LO)} * ml_rand(c, 6u)) * minDim;
    float w = (0.4 + ml_rand(c, 7u)) * (ml_rand(c, 8u) < 0.5 ? -1.0 : 1.0);
    float th = ${f(TAU)} * ml_rand(c, 9u) + w * iTime * speed;
    float tilt = (ml_rand(c, 10u) - 0.5) * ${f(TILT)};
    float hd = ${f(TAU)} * ml_rand(c, 11u);
    float ch = cos(hd), sh = sin(hd), ct = cos(tilt), st = sin(tilt), cs = cos(th), sn = sin(th);
    pos += rad * vec3(cs * ch - sn * sh * ct, sn * st, cs * sh + sn * ch * ct);
  }
  return vec4(pos, ${f(BULB_R0)} + ${f(BULB_R1 - BULB_R0)} * ml_rand(c, 12u));
}
vec3 ml_bulbColor(ivec3 c) {
  if (ml_rand(c, 13u) < 0.1) return ${v3(WARM)};
  vec3 k = 0.5 + 0.5 * cos(${f(TAU)} * (ml_rand(c, 4u) + vec3(0.0, 0.33, 0.67)));
  k *= k;
  return k / max(k.r, max(k.g, k.b));
}
ivec3 ml_cell(vec3 p, vec3 size, vec3 n) { return ivec3(clamp(floor((p - ML_LO) / size), vec3(0.0), n - 1.0)); }

// tubes at x = -12, -4, 4, 12 (index 0..3)
float ml_tubeIndex(float x) { return clamp(floor((x - 4.0) / 8.0 + 0.5), -2.0, 1.0) + 2.0; }
vec3 ml_tubeColor(float i) {
  return i < 0.5 ? ${v3(TUBES[0][1])} : i < 1.5 ? ${v3(TUBES[1][1])} : i < 2.5 ? ${v3(TUBES[2][1])} : ${v3(TUBES[3][1])};
}
// spot housings: cells 1..6, rows alternating (odd cell: z = -2.6)
vec3 ml_spotCentre(float x) {
  float c = clamp(floor((x + 16.0) * 0.25), 1.0, 6.0);
  return vec3(-14.0 + 4.0 * c, c, mod(c, 2.0) > 0.5 ? -ML_ROWZ : ML_ROWZ);   // (x, cell, z)
}

// ================================================================ scene
// everything except the emitters (bulbs, tubes)
vec2 mapSolid(vec3 p) {
  vec2 res = vec2(p.y, 1.0);                                                    // floor
  float w = min(7.0 - p.y, min(6.0 - abs(p.z), 16.0 - abs(p.x)));               // ceiling, side and end walls
  if (w < res.x) res = vec2(w, 2.0);
  // portal frames every 4 m: pilasters on both side walls + a ceiling beam
  float xr = p.x - 4.0 * clamp(floor(p.x * 0.25 + 0.5), -4.0, 4.0);
  float fr = min(ml_box2(vec2(xr, abs(p.z) - 6.0), vec2(0.28, 0.24)), ml_box2(vec2(xr, p.y - 7.0), vec2(0.2, 0.35)));
  if (fr < res.x) res = vec2(fr, 3.0);
  // pedestal + specimen of this 4 m cell and row; the neighbours are further than the bound nb (content radius < 0.5)
  float col = clamp(floor((p.x + 16.0) * 0.25), 0.0, 7.0);
  float zs = p.z < 0.0 ? -ML_ROWZ : ML_ROWZ;
  vec3 q = vec3(p.x - (-14.0 + 4.0 * col), p.y, p.z - zs);
  float nb = min(4.0 - abs(q.x), abs(p.z) + ML_ROWZ) - 0.5;
  if (nb < res.x) res = vec2(nb, 0.0);                                          // bound only (>= 1.5), never a surface
  if (max(length(q.xz) - 0.5, p.y - 1.75) < res.x) {
    float ped = kit_sdCylY(q - vec3(0.0, 0.5 * ML_PEDH, 0.0), 0.4, 0.5 * ML_PEDH - 0.02) - 0.02;
    if (ped < res.x) res = vec2(ped, 4.0);
    q.y -= ML_SPECY;
    float b = length(q) - 0.5;
    if (b > 0.1) { if (b < res.x) res = vec2(b, 0.0); }                        // bounding sphere, never a surface
    else {
      int i = int(col) + (p.z < 0.0 ? 0 : 8);
      float s = ml_specimen(i, q);
      if (s < res.x) res = vec2(s, 10.0 + float(i));
    }
  }
  // spot housings (the other cells' housings are further than the ceiling is)
  if (p.y > 6.2) {
    vec3 sc = ml_spotCentre(p.x);
    float h = kit_sdCylY(p - vec3(sc.x, 6.92, sc.z), 0.1, 0.08);
    if (h < res.x) res = vec2(h, 5.0);
  }
  return res;
}

vec2 map(vec3 p) {
  vec2 res = mapSolid(p);
  // tube lights under the beams
  if (p.y > 6.2) {
    float ti = ml_tubeIndex(p.x);
    float t = kit_sdCapsule(vec3(p.x - (8.0 * ti - 12.0), p.y, p.z), vec3(0.0, ${f(TUBE_Y)}, ${f(-TUBE_HALF)}), vec3(0.0, ${f(TUBE_Y)}, ${f(TUBE_HALF)}), ${f(TUBE_R)});
    if (t < res.x) res = vec2(t, 7.0);
  } else {
    float t = ${f(TUBE_Y - TUBE_R - 0.01)} - p.y;
    if (t < res.x) res = vec2(t, 0.0);
  }
  // bulb lattice: every bulb stays inside its cell shrunk by mg, so the other cells' bulbs are further than the
  // distance to this cell's walls + mg
  vec3 n = ml_count();
  vec3 size = (ML_HI - ML_LO) / n;
  float minDim = min(size.x, min(size.y, size.z));
  vec3 hs = 0.5 * size;
  vec3 mg = max(${f(0.5 - 0.5 * JITTER)} * size - ${f(ORBIT_HI)} * minDim - ${f(BULB_R1)}, 0.005);
  float zone = length(max(abs(p - 0.5 * (ML_LO + ML_HI)) - (0.5 * (ML_HI - ML_LO) - mg), 0.0));   // box that holds all bulbs
  if (zone < res.x) {
    vec3 cf = clamp(floor((p - ML_LO) / size), vec3(0.0), n - 1.0);
    vec3 al = abs(p - (ML_LO + (cf + 0.5) * size));
    vec3 a = hs - al + step(hs, al) * 2.0 * al + mg;      // outside the lattice: distance to the far wall
    float nbL = max(min(a.x, min(a.y, a.z)), zone);
    if (nbL < res.x) res = vec2(nbL, 0.0);                // bound only (>= mg), never a surface
    if (length(max(al - (hs - mg), 0.0)) < res.x) {       // this cell's bulb can be closer than res
      vec4 b = ml_bulb(ivec3(cf), size, minDim);
      float d = length(p - b.xyz) - b.w;
      if (d < res.x) res = vec2(d, 6.0);
    }
  }
  return res;
}

// shadow / AO field: the scene without its emitters (lamps cast no shadows, and light-visibility rays skip the lattice)
float mapShadow(vec3 p) { return mapSolid(p).x; }

void ml_set(inout Mat m, vec3 albedo, float metal, float rough) { m.albedo = albedo; m.metal = metal; m.roughness = rough; m.spec = 0.04; }

void material(float id, vec3 p, vec3 n, inout Mat m) {
  if (id < 1.5) {                    // floor: dark polished stone tiles (1 m)
    vec2 g = abs(fract(p.xz) - 0.5);
    float joint = smoothstep(0.488, 0.496, max(g.x, g.y));
    float v = kit_hash12(floor(p.xz));
    ml_set(m, vec3(0.15, 0.155, 0.17) * (0.8 + 0.4 * v) * (1.0 - 0.6 * joint), 0.0, 0.35 + 0.3 * joint);
  } else if (id < 2.5) {             // walls and ceiling: plaster, darker overhead
    ml_set(m, p.y > 6.99 ? vec3(0.22, 0.22, 0.24) : vec3(0.5, 0.48, 0.45), 0.0, 0.85);
  } else if (id < 3.5) {             // portal frames: stone
    ml_set(m, vec3(0.34, 0.33, 0.32), 0.0, 0.7);
  } else if (id < 4.5) {             // pedestals: dark satin
    ml_set(m, vec3(0.1, 0.105, 0.115), 0.0, 0.45);
  } else if (id < 5.5) {             // spot housing, glowing lens underneath
    ml_set(m, vec3(0.03), 0.0, 0.5);
    vec3 sc = ml_spotCentre(p.x);
    if (n.y < -0.5 && length(p.xz - sc.xz) < 0.07) m.emissive = (mod(sc.y, 2.0) > 0.5 ? ${v3(SPOT_WARM)} : ${v3(SPOT_COOL)}) * 3.0 * bulb;
  } else if (id < 6.5) {             // lattice bulb (stays in the cell of p)
    vec3 cnt = ml_count();
    ml_set(m, vec3(0.0), 0.0, 0.5);
    m.emissive = ml_bulbColor(ml_cell(p, (ML_HI - ML_LO) / cnt, cnt)) * 6.0 * bulb;
  } else if (id < 7.5) {             // tube light
    ml_set(m, vec3(0.0), 0.0, 0.5);
    m.emissive = ml_tubeColor(ml_tubeIndex(p.x)) * 5.0 * bulb;
  } else {                           // specimens
    int i = int(id - 9.5);
    if (i == 0) ml_set(m, vec3(0.9, 0.9, 0.92), 1.0, 0.25);            // chrome
    else if (i == 1) ml_set(m, vec3(0.7, 0.08, 0.06), 0.0, 0.8);
    else if (i == 2) ml_set(m, vec3(0.05, 0.2, 0.7), 0.0, 0.15);
    else if (i == 3) ml_set(m, vec3(1.0, 0.71, 0.29), 1.0, 0.3);       // gold
    else if (i == 4) ml_set(m, vec3(0.15, 0.55, 0.12), 0.0, 0.8);
    else if (i == 5) ml_set(m, vec3(0.8), 0.0, 0.12);
    else if (i == 6) ml_set(m, vec3(0.95, 0.64, 0.54), 1.0, 0.35);     // copper
    else if (i == 7) ml_set(m, vec3(0.45, 0.1, 0.6), 0.0, 0.15);
    else if (i == 8) ml_set(m, vec3(0.85, 0.35, 0.05), 0.0, 0.8);
    else if (i == 9) ml_set(m, vec3(0.56, 0.57, 0.58), 1.0, 0.4);      // steel
    else if (i == 10) ml_set(m, vec3(0.05, 0.5, 0.45), 0.0, 0.15);
    else if (i == 11) ml_set(m, vec3(0.8, 0.45, 0.5), 0.0, 0.8);
    else if (i == 12) ml_set(m, vec3(0.75, 0.7, 0.65), 0.0, 0.2);
    else if (i == 13) ml_set(m, vec3(0.8, 0.65, 0.1), 0.0, 0.8);
    else if (i == 14) ml_set(m, vec3(0.8), 0.0, 0.8);
    else ml_set(m, vec3(0.1, 0.6, 0.7), 0.0, 0.8);
  }
}

// night interior: no sun (the lights come from the light list), dim cool ambient. classicSun = 1 adds an ambient and an
// unshadowed fill for the classic renderer (its sun cannot reach the closed hall).
void environment(inout Env e) {
  e.sunDir = normalize(vec3(0.3, 1.0, 0.25));
  e.sunColor = vec3(0.6, 0.62, 0.7) * classicSun;
  e.skyColor = vec3(0.010, 0.012, 0.018) + vec3(0.10, 0.11, 0.14) * classicSun;
  e.bounceColor = vec3(0.004) + vec3(0.03) * classicSun;
  e.fillDir = normalize(vec3(-0.4, 0.8, 0.45));
  e.fillColor = vec3(0.3, 0.32, 0.38) * classicSun;
  e.fogDensity = 0.0;
  e.sunScatter = 0.0;
  e.shadowSoftness = 8.0;
  e.rim = 0.0;
  e.grain = 0.02;
  e.vignette = 0.25;
}
`;

const model = {
  schema: 'implicit.js/0.1.0',
  name: 'Many lights',
  description: 'A hall of SDF primitives at night, lit by hundreds of small coloured lights (bulb lattice, tubes, spots).',
  units: 'm',
  params: {
    gridX: { type: 'number', label: 'Light lattice X', min: 8, max: 32, step: 1, default: 32 },
    gridZ: { type: 'number', label: 'Light lattice Z', min: 4, max: 16, step: 1, default: 8 },
    bulb: { type: 'number', label: 'Bulb brightness', min: 0, max: 4, step: 0.05, default: 1 },
    speed: { type: 'number', label: 'Mover speed', min: 0, max: 4, step: 0.05, default: 1 },
    moveFrac: { type: 'number', label: 'Moving fraction', min: 0, max: 1, step: 0.01, default: 0.35 },
    classicSun: { type: 'number', label: 'Classic ambient', min: 0, max: 1, step: 1, default: 0 },
  },
  animations: {},
  // 1 m margin: an over-relaxed step toward a wall may overshoot by a quarter of the distance and must stay in the clip box
  bounds: [[-17, -1, -7], [17, 8, 7]],
  scene: { maxDist: 60, maxSteps: 200, shadowSteps: 64, exposure: 1.0, background: [0.002, 0.002, 0.004], aoRadius: 0.3, shadowBias: 0.01,
           clipToBounds: true, restir: { maxLights: 1100 } },
  glsl: GLSL,
  lights,
  lightCount,
};
export default model;
