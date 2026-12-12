// MANY LIGHTS — a "hall of primitives" at night, lit only by about a thousand small coloured lights (demo scene of the
// ReSTIR many-lights renderer; ./classic.html shows it in the classic sun renderer, where the bulbs are emissive dots).
//
// Layout (metres, Y up): hall x -16..16, z -6..6, y 0..7. Portal frames (pilasters + ceiling beam) every 4 m at
// x = -16, -12, .. 16. Two rows of pedestals at z = -2.6 / +2.6, one per 4 m cell (x = -14, -10, .. 14), each with one
// SDF specimen; the centre aisle is free and is the camera corridor (no emitter comes within 1.5 m of a camera).
//
// Lights (the JS list of lights() and the emissive SDFs of map() are the same formulas). Every light sits close to a
// surface and the colours are grouped in four zones along x (magenta/violet, cyan/blue, amber/red, green/lime):
//   - bulbs (2-3 cm) on a lattice gridX x 2 x gridZ over x -15.5..15.5, y 0..4.2, z -5.9..5.9, one per cell, placed by
//     the role of the cell (every per-cell value comes from an integer hash, ml_pcg, so GLSL and JS agree):
//       wall rows (first / last z row):  lower layer = washers at the wall base (y 0.12..0.32, 0.4-0.55 m off the wall),
//                                        upper layer = sconces (y 2.5..3.3)
//       aisle rows (|z centre| < 1.3):   lower layer = dim warm floor markers (y 0.07..0.09),
//                                        upper layer = a high string (y 3.3..3.42)
//       pedestal rows (the rest):        lower layer = ground lights (y 0.07..0.27), or, on a pedestal's footprint,
//                                        a "crown" light just above the specimen (y 1.8..1.85);
//                                        upper layer = garlands sagging between the portal frames (y 2.4..3.2)
//     A fraction moveFrac of the non-wall bulbs circles its rest position horizontally (ground lights also bob).
//     A bulb never leaves the inner part of its cell, which makes "bulb of this cell, else distance to the cell wall
//     + margin" a valid distance bound;
//   - 6 brighter wisps flying a racetrack around the aisle between the pedestal rows, low over the floor;
//   - 4 dim tube lights under the beams at x = -12, -4, 4, 12 (zone colours);
//   - 6 spot lights (the key lights) in small ceiling housings over the aisle side of 6 pedestals, aimed at the specimens
//     (their shadows fall on the floor toward the walls).
//
// map() cost: hall shell + portal frame, one pedestal + one specimen (only near them), one tube + one housing (only
// near the ceiling), one bulb (5 hashes, 8 for a mover; only when the lattice can beat the current distance), two
// wisps (only within 0.2 m of the wisp slab: y < 0.75, |z| < 2).
// mapSolid() is map() without the emitters (bulbs, wisps, tubes), for light-visibility rays that lamps should not block.
import { SDFKIT_CORE, SDFKIT_DEFORM } from '../../core/index.js';

// ---------------------------------------------------------------- shared constants (JS and GLSL)
const LAT_LO = [-15.5, 0, -5.9], LAT_HI = [15.5, 4.2, 5.9], LAT_NY = 2;
const J0 = 0.28, J1 = 0.44;       // rest x / z = cell lo + (J0 + J1 * rand) * cell size
const ORBIT_FRAC = 0.16, ORBIT_MAX = 0.15;   // orbit radius <= min(ORBIT_FRAC * smallest xz cell side, ORBIT_MAX)
const BULB_R0 = 0.02, BULB_R1 = 0.03;
const MG_Y = 0.2, MG_WALL = 0.26;   // MG_Y: distance every bulb keeps from the plane between the two layers (y 2.1)
const BULB_TOP = 3.46;            // no bulb reaches higher
const WALL_Z0 = 5.45, WALL_Z1 = 5.6;         // |z| of the wall-row bulbs
const AISLE_Z = 1.3;
const FOOT = 0.62;                // pedestal footprint radius: ground lights inside it become crown lights
const BOB = 0.06;
const TAU = 6.2831853;
const SALT = { jx: 1, jy: 2, jz: 3, tone: 4, mover: 5, orbit: 6, speed: 7, sign: 8, phase: 9, radius: 12, kind: 14 };
// colour zones along x (quarters of the hall): [main, accent]
const ZONES = [
  [[1.0, 0.06, 0.55], [0.5, 0.12, 1.0]],     // magenta / violet
  [[0.04, 0.7, 1.0], [0.1, 0.22, 1.0]],      // cyan / blue
  [[1.0, 0.48, 0.05], [1.0, 0.1, 0.06]],     // amber / red
  [[0.08, 1.0, 0.4], [0.6, 1.0, 0.08]],      // green / lime
];
const ACCENT = 0.3;
const MARKER = [1.0, 0.8, 0.55], MARKER_GAIN = 0.35;

const BULB_INTENSITY = 0.08, BULB_REF_COUNT = 1024;   // per bulb at 1024 lights; scaled so the total stays constant
const TUBE_INTENSITY = 0.8, SPOT_INTENSITY = 110;
const TUBE_Y = 6.6, TUBE_R = 0.04, TUBE_HALF = 1.5;
const TUBES = [-12, -4, 4, 12].map((x, i) => [x, ZONES[i][0]]);
const ROW_Z = 2.6, SPOT_Z = 0.9, SPEC_Y = 1.25;   // spots hang over the aisle side (|z| = SPOT_Z) and aim at the specimens
const SPOT_Y = 6.82, SPOT_R = 0.1, SPOT_INNER = 13, SPOT_OUTER = 21;   // cone half-angles (deg)
const SPOT_WARM = [1.0, 0.9, 0.75], SPOT_COOL = [0.8, 0.9, 1.0];
// wisps: k = 0..5 on the racetrack (WISP_RX cos a, y, WISP_RZ sin a + weave), a = k TAU / 6 + WISP_W t
const WISP_N = 6, WISP_RX = 13.6, WISP_RZ = 1.55, WISP_WEAVE = 0.2, WISP_W = 0.12, WISP_R = 0.05, WISP_INTENSITY = 1;
const WISP_Y = 0.38, WISP_DY = 0.12;
const WISP_COLORS = [[1.0, 0.92, 0.78], [0.55, 0.88, 1.0], [1.0, 0.5, 0.8]];
const WISP_TOP = WISP_Y + WISP_DY + WISP_R, WISP_ZMAX = WISP_RZ + WISP_WEAVE + WISP_R;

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

// lattice of params { gridX, gridZ }: n (cells), size (cell), orb (largest orbit radius), mg (per-axis margin a bulb
// surface keeps from its cell's x / z walls and from the plane between the two layers)
export function lattice(params = {}) {
  const nx = Math.round(params.gridX ?? 32), nz = Math.round(params.gridZ ?? 8);
  const n = [nx, LAT_NY, nz];
  const size = n.map((k, i) => (LAT_HI[i] - LAT_LO[i]) / k);
  const orb = Math.min(ORBIT_FRAC * Math.min(size[0], size[2]), ORBIT_MAX);
  const mg = [J0 * size[0] - orb - BULB_R1, MG_Y, Math.min(J0 * size[2] - orb - BULB_R1, MG_WALL)].map((v) => Math.max(v, 0.005));
  return { n, size, orb, mg, lo: LAT_LO.slice(), hi: LAT_HI.slice() };
}

// one lattice bulb at time t: { pos, radius, mover, role ('wall' | 'aisle' | 'ped'), up, crown, color, gain }
// (same arithmetic as ml_bulb() / ml_bulbColor() in the GLSL)
export function bulbAt(ix, iy, iz, t, params = {}) {
  const { n, size, orb } = lattice(params);
  const R = (s) => cellRand(ix, iy, iz, s);
  const lx = LAT_LO[0] + ix * size[0], lz = LAT_LO[2] + iz * size[2];
  let x = lx + (J0 + J1 * R(SALT.jx)) * size[0], z = lz + (J0 + J1 * R(SALT.jz)) * size[2], y;
  const zc = lz + 0.5 * size[2];
  const wall = iz === 0 || iz === n[2] - 1, aisle = !wall && Math.abs(zc) < AISLE_Z, up = iy === 1;
  const ry = R(SALT.jy);
  let crown = false;
  if (wall) { z = (zc < 0 ? -1 : 1) * (WALL_Z0 + (WALL_Z1 - WALL_Z0) * R(SALT.jz)); y = up ? 2.5 + 0.8 * ry : 0.12 + 0.2 * ry; }
  else if (aisle) y = up ? 3.3 + 0.12 * ry : 0.07 + 0.02 * ry;
  else if (up) y = 2.75 + 0.35 * Math.cos(1.5707963 * x) + 0.1 * ry;
  else {
    const px = x - (-14 + 4 * Math.min(Math.max(Math.floor((x + 16) * 0.25), 0), 7)), pz = Math.abs(z) - ROW_Z;
    crown = px * px + pz * pz < FOOT * FOOT;
    y = crown ? 1.8 + 0.05 * ry : 0.07 + 0.2 * ry;
  }
  const mover = !wall && R(SALT.mover) < Math.fround(params.moveFrac ?? 0.35);
  if (mover) {
    const rad = (0.5 + 0.5 * R(SALT.orbit)) * orb;
    const w = (0.4 + R(SALT.speed)) * (R(SALT.sign) < 0.5 ? -1 : 1);
    const th = TAU * R(SALT.phase) + w * t * (params.speed ?? 1);
    x += rad * Math.cos(th);
    z += rad * Math.sin(th);
    if (!aisle && !up && !crown) y += BOB * (1 + Math.sin(1.7 * th));
  }
  const marker = aisle && !up;
  const zone = Math.min(3, Math.floor(4 * (ix + 0.5) / n[0]));
  const color = (marker ? MARKER : ZONES[zone][R(SALT.tone) < ACCENT ? 1 : 0]).slice();
  return { pos: [x, y, z], radius: BULB_R0 + (BULB_R1 - BULB_R0) * R(SALT.radius), mover, role: wall ? 'wall' : aisle ? 'aisle' : 'ped', up, crown,
    zone, color, gain: marker ? MARKER_GAIN : 1, cell: [ix, iy, iz] };
}

// wisp k (any integer; k and k + 6 are the same wisp) at time t
export function wispAt(k, t, params = {}) {
  const a = k * (TAU / WISP_N) + WISP_W * t * (params.speed ?? 1);
  return [WISP_RX * Math.cos(a), WISP_Y + WISP_DY * Math.sin(3 * a), WISP_RZ * Math.sin(a) + WISP_WEAVE * Math.sin(8 * a)];
}
// the O(1) lookup of map(): the two wisps whose racetrack angle brackets the angle of p (distance to their surfaces)
export function wispSlotDist(p, t, params = {}) {
  const u = (Math.atan2(p[2] / WISP_RZ, p[0] / WISP_RX) - WISP_W * t * (params.speed ?? 1)) / (TAU / WISP_N);
  const k = Math.floor(u);
  const d = (q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
  return Math.min(d(wispAt(k, t, params)), d(wispAt(k + 1, t, params))) - WISP_R;
}
export const WISPS = { count: WISP_N, radius: WISP_R, top: WISP_TOP, zmax: WISP_ZMAX };

// spot i (0..5): beside the pedestal of cell i + 1 (rows alternating), on its aisle side, aimed at the specimen
function spotXZ(i) { const cell = i + 1; return [-14 + 4 * cell, cell % 2 === 1 ? -SPOT_Z : SPOT_Z]; }
function spotDir(z) { const d = [0, SPEC_Y - SPOT_Y, Math.sign(z) * (ROW_Z - SPOT_Z)], l = Math.hypot(...d); return d.map((v) => v / l); }

export function lightCount(params = {}) {
  const { n } = lattice(params);
  return n[0] * n[1] * n[2] + TUBES.length + 6 + WISP_N;
}

// Light list at time t (seconds) for params { gridX, gridZ, speed, moveFrac }: lattice bulbs (x-major, then y, then z),
// then the 4 tubes, the 6 spots and the 6 wisps.
export function lights(t = 0, params = {}) {
  const { n } = lattice(params);
  const out = [];
  const intensity = BULB_INTENSITY * BULB_REF_COUNT / (n[0] * n[1] * n[2]);
  for (let ix = 0; ix < n[0]; ix++) for (let iy = 0; iy < n[1]; iy++) for (let iz = 0; iz < n[2]; iz++) {
    const b = bulbAt(ix, iy, iz, t, params);
    out.push({ type: cellRand(ix, iy, iz, SALT.kind) < 0.7 ? 'sphere' : 'point', pos: b.pos, color: b.color, intensity: intensity * b.gain, radius: b.radius });
  }
  for (const [x, color] of TUBES) out.push({ type: 'tube', pos: [x, TUBE_Y, -TUBE_HALF], end: [x, TUBE_Y, TUBE_HALF], color: color.slice(), intensity: TUBE_INTENSITY, radius: TUBE_R });
  for (let i = 0; i < 6; i++) {
    const [x, z] = spotXZ(i);
    out.push({ type: 'spot', pos: [x, SPOT_Y, z], dir: spotDir(z), color: (i % 2 ? SPOT_COOL : SPOT_WARM).slice(), intensity: SPOT_INTENSITY, radius: SPOT_R, inner: SPOT_INNER, outer: SPOT_OUTER });
  }
  for (let k = 0; k < WISP_N; k++) out.push({ type: 'sphere', pos: wispAt(k, t, params), color: WISP_COLORS[k % 3].slice(), intensity: WISP_INTENSITY, radius: WISP_R });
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
float ml_orb(vec3 size) { return min(${f(ORBIT_FRAC)} * min(size.x, size.z), ${f(ORBIT_MAX)}); }
// role of a cell: x = wall row, y = aisle row
bvec2 ml_role(ivec3 c, vec3 n, vec3 size) {
  bool wall = c.z == 0 || c.z == int(n.z) - 1;
  return bvec2(wall, !wall && abs(ML_LO.z + (float(c.z) + 0.5) * size.z) < ${f(AISLE_Z)});
}
// bulb of cell c: centre (xyz) and radius (w)
vec4 ml_bulb(ivec3 c, vec3 n, vec3 size) {
  float lx = ML_LO.x + float(c.x) * size.x, lz = ML_LO.z + float(c.z) * size.z;
  float rz = ml_rand(c, 3u), ry = ml_rand(c, 2u);
  float x = lx + (${f(J0)} + ${f(J1)} * ml_rand(c, 1u)) * size.x, z = lz + (${f(J0)} + ${f(J1)} * rz) * size.z, y;
  bvec2 role = ml_role(c, n, size);
  bool up = c.y == 1, crown = false;
  if (role.x) { z = (lz + 0.5 * size.z < 0.0 ? -1.0 : 1.0) * (${f(WALL_Z0)} + ${f(WALL_Z1 - WALL_Z0)} * rz); y = up ? 2.5 + 0.8 * ry : 0.12 + 0.2 * ry; }
  else if (role.y) y = up ? 3.3 + 0.12 * ry : 0.07 + 0.02 * ry;
  else if (up) y = 2.75 + 0.35 * cos(1.5707963 * x) + 0.1 * ry;
  else {
    float px = x - (-14.0 + 4.0 * clamp(floor((x + 16.0) * 0.25), 0.0, 7.0)), pz = abs(z) - ML_ROWZ;
    crown = px * px + pz * pz < ${f(FOOT * FOOT)};
    y = crown ? 1.8 + 0.05 * ry : 0.07 + 0.2 * ry;
  }
  if (!role.x && ml_rand(c, 5u) < moveFrac) {
    float rad = (0.5 + 0.5 * ml_rand(c, 6u)) * ml_orb(size);
    float w = (0.4 + ml_rand(c, 7u)) * (ml_rand(c, 8u) < 0.5 ? -1.0 : 1.0);
    float th = ${f(TAU)} * ml_rand(c, 9u) + w * iTime * speed;
    x += rad * cos(th);
    z += rad * sin(th);
    if (!role.y && !up && !crown) y += ${f(BOB)} * (1.0 + sin(1.7 * th));
  }
  return vec4(x, y, z, ${f(BULB_R0)} + ${f(BULB_R1 - BULB_R0)} * ml_rand(c, 12u));
}
// colour zones along x; the aisle floor markers are warm white
vec3 ml_zoneColor(float zone, bool accent) {
  if (zone < 0.5) return accent ? ${v3(ZONES[0][1])} : ${v3(ZONES[0][0])};
  if (zone < 1.5) return accent ? ${v3(ZONES[1][1])} : ${v3(ZONES[1][0])};
  if (zone < 2.5) return accent ? ${v3(ZONES[2][1])} : ${v3(ZONES[2][0])};
  return accent ? ${v3(ZONES[3][1])} : ${v3(ZONES[3][0])};
}
vec3 ml_bulbColor(ivec3 c, vec3 n, vec3 size) {
  if (ml_role(c, n, size).y && c.y == 0) return ${v3(MARKER)} * ${f(MARKER_GAIN)};
  return ml_zoneColor(min(floor(4.0 * (float(c.x) + 0.5) / n.x), 3.0), ml_rand(c, 4u) < ${f(ACCENT)});
}
ivec3 ml_cell(vec3 p, vec3 size, vec3 n) { return ivec3(clamp(floor((p - ML_LO) / size), vec3(0.0), n - 1.0)); }

// wisps (mirrored by wispAt() / wispSlotDist() in JS)
vec3 ml_wisp(float k) {
  float a = k * ${f(TAU / WISP_N)} + ${f(WISP_W)} * iTime * speed;
  return vec3(${f(WISP_RX)} * cos(a), ${f(WISP_Y)} + ${f(WISP_DY)} * sin(3.0 * a), ${f(WISP_RZ)} * sin(a) + ${f(WISP_WEAVE)} * sin(8.0 * a));
}
// the two wisps whose racetrack angle brackets the angle of p: (distance to the nearer centre, its index)
vec2 ml_wispNear(vec3 p) {
  float k = floor((atan(p.z / ${f(WISP_RZ)}, p.x / ${f(WISP_RX)}) - ${f(WISP_W)} * iTime * speed) / ${f(TAU / WISP_N)});
  float d0 = length(p - ml_wisp(k)), d1 = length(p - ml_wisp(k + 1.0));
  return d0 < d1 ? vec2(d0, k) : vec2(d1, k + 1.0);
}

// tubes at x = -12, -4, 4, 12 (index 0..3)
float ml_tubeIndex(float x) { return clamp(floor((x - 4.0) / 8.0 + 0.5), -2.0, 1.0) + 2.0; }
// spot housings: cells 1..6, rows alternating (odd cell: z = -SPOT_Z)
vec3 ml_spotCentre(float x) {
  float c = clamp(floor((x + 16.0) * 0.25), 1.0, 6.0);
  return vec3(-14.0 + 4.0 * c, c, mod(c, 2.0) > 0.5 ? -0.9 : 0.9);   // (x, cell, z)
}

// ================================================================ scene
// everything except the emitters (bulbs, wisps, tubes)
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
  // wisps: all inside the slab y < WISP_TOP, |z| < WISP_ZMAX; within 0.2 m of it, the two wisps bracketing p's racetrack
  // angle (any other wisp is further than the floor is there)
  float wb = max(p.y - ${f(WISP_TOP)}, abs(p.z) - ${f(WISP_ZMAX)});
  if (wb < res.x) {
    if (wb > 0.2) res = vec2(wb, 0.0);                    // bound only, never a surface
    else {
      float d = ml_wispNear(p).x - ${f(WISP_R)};
      if (d < res.x) res = vec2(d, 8.0);
    }
  }
  // bulb lattice: every bulb stays inside its cell shrunk by mg (x, z; in y: away from the mid plane), so the other cells' bulbs are further than the
  // distance to this cell's walls + mg
  vec3 n = ml_count();
  vec3 size = (ML_HI - ML_LO) / n;
  vec3 hs = 0.5 * size;
  float orb = ml_orb(size);
  vec3 mg = max(vec3(${f(J0)} * size.x - orb - ${f(BULB_R1)}, ${f(MG_Y)}, min(${f(J0)} * size.z - orb - ${f(BULB_R1)}, ${f(MG_WALL)})), 0.005);
  float ymid = ML_LO.y + size.y;                         // plane between the two layers; no bulb within mg.y of it
  float zone = length(max(max(vec3(ML_LO.x + mg.x, 0.0, ML_LO.z + mg.z) - p, p - vec3(ML_HI.x - mg.x, ${f(BULB_TOP)}, ML_HI.z - mg.z)), 0.0));   // box that holds all bulbs
  if (zone < res.x) {
    vec3 cf = clamp(floor((p - ML_LO) / size), vec3(0.0), n - 1.0);
    vec3 al = abs(p - (ML_LO + (cf + 0.5) * size));
    vec3 a = hs - al + step(hs, al) * 2.0 * al + mg;      // outside the lattice: distance to the far wall
    a.y = abs(p.y - ymid) + mg.y;                         // the floor and the top are not shared with other cells
    float nbL = max(min(a.x, min(a.y, a.z)), zone);
    if (nbL < res.x) res = vec2(nbL, 0.0);                // bound only (>= mg), never a surface
    vec3 e = al - (hs - mg);
    e.y = cf.y < 0.5 ? p.y - (ymid - mg.y) : (ymid + mg.y) - p.y;
    if (length(max(e, 0.0)) < res.x) {                    // this cell's bulb can be closer than res
      vec4 b = ml_bulb(ivec3(cf), n, size);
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
  if (id < 1.5) {                    // floor: dark polished stone tiles (1 m), roughness varies per tile
    vec2 g = abs(fract(p.xz) - 0.5);
    float joint = smoothstep(0.488, 0.496, max(g.x, g.y));
    float v = kit_hash12(floor(p.xz)), v2 = kit_hash12(floor(p.xz) + 17.0);
    ml_set(m, vec3(0.085, 0.09, 0.1) * (0.7 + 0.6 * v) * (1.0 - 0.6 * joint), 0.0, 0.13 + 0.13 * v2 + 0.4 * joint);
  } else if (id < 2.5) {             // ceiling; walls: plaster above a dark lacquered dado
    if (p.y > 6.99) ml_set(m, vec3(0.2, 0.2, 0.22), 0.0, 0.85);
    else if (p.y < 1.0) ml_set(m, vec3(0.13, 0.125, 0.12), 0.0, 0.3);
    else ml_set(m, vec3(0.4, 0.385, 0.37), 0.0, 0.8);
  } else if (id < 3.5) {             // portal frames: honed stone
    ml_set(m, vec3(0.3, 0.29, 0.28), 0.0, 0.5);
  } else if (id < 4.5) {             // pedestals: five finishes
    float col = clamp(floor((p.x + 16.0) * 0.25), 0.0, 7.0);
    float k = mod(col + (p.z < 0.0 ? 0.0 : 3.0), 5.0);
    if (k < 0.5) ml_set(m, vec3(1.0, 0.71, 0.29), 1.0, 0.3);            // brushed gold
    else if (k < 1.5) ml_set(m, vec3(0.02, 0.02, 0.025), 0.0, 0.13);    // glossy black plastic
    else if (k < 2.5) ml_set(m, vec3(0.9, 0.9, 0.92), 1.0, 0.18);       // polished chrome
    else if (k < 3.5) ml_set(m, vec3(0.32, 0.31, 0.3), 0.0, 0.9);       // matte concrete
    else ml_set(m, vec3(0.95, 0.64, 0.54), 1.0, 0.26);                  // copper
  } else if (id < 5.5) {             // spot housing, glowing lens underneath
    ml_set(m, vec3(0.03), 0.0, 0.5);
    vec3 sc = ml_spotCentre(p.x);
    if (n.y < -0.5 && length(p.xz - sc.xz) < 0.07) m.emissive = (mod(sc.y, 2.0) > 0.5 ? ${v3(SPOT_WARM)} : ${v3(SPOT_COOL)}) * 12.0 * bulb;
  } else if (id < 6.5) {             // lattice bulb (stays in the cell of p)
    vec3 cnt = ml_count();
    vec3 size = (ML_HI - ML_LO) / cnt;
    ml_set(m, vec3(0.0), 0.0, 0.5);
    m.emissive = ml_bulbColor(ml_cell(p, size, cnt), cnt, size) * 12.0 * bulb;
  } else if (id < 7.5) {             // tube light
    ml_set(m, vec3(0.0), 0.0, 0.5);
    m.emissive = ml_zoneColor(ml_tubeIndex(p.x), false) * 8.0 * bulb;
  } else if (id < 8.5) {             // wisp
    float k = mod(ml_wispNear(p).y, 3.0);
    ml_set(m, vec3(0.0), 0.0, 0.5);
    m.emissive = (k < 0.5 ? ${v3(WISP_COLORS[0])} : k < 1.5 ? ${v3(WISP_COLORS[1])} : ${v3(WISP_COLORS[2])}) * 30.0 * bulb;
  } else {                           // specimens
    int i = int(id - 9.5);
    if (i == 0) ml_set(m, vec3(0.9, 0.9, 0.92), 1.0, 0.16);            // chrome
    else if (i == 1) ml_set(m, vec3(0.7, 0.08, 0.06), 0.0, 0.2);       // red lacquer
    else if (i == 2) ml_set(m, vec3(0.05, 0.2, 0.7), 0.0, 0.15);
    else if (i == 3) ml_set(m, vec3(1.0, 0.71, 0.29), 1.0, 0.24);      // gold
    else if (i == 4) ml_set(m, vec3(0.15, 0.55, 0.12), 0.0, 0.8);
    else if (i == 5) ml_set(m, vec3(0.8), 0.0, 0.12);
    else if (i == 6) ml_set(m, vec3(0.95, 0.64, 0.54), 1.0, 0.28);     // copper
    else if (i == 7) ml_set(m, vec3(0.45, 0.1, 0.6), 0.0, 0.15);
    else if (i == 8) ml_set(m, vec3(0.85, 0.35, 0.05), 0.0, 0.8);
    else if (i == 9) ml_set(m, vec3(0.56, 0.57, 0.58), 1.0, 0.3);      // steel
    else if (i == 10) ml_set(m, vec3(0.05, 0.5, 0.45), 0.0, 0.15);
    else if (i == 11) ml_set(m, vec3(0.8, 0.45, 0.5), 0.0, 0.8);
    else if (i == 12) ml_set(m, vec3(0.75, 0.7, 0.65), 0.0, 0.2);      // ivory, glossy
    else if (i == 13) ml_set(m, vec3(0.8, 0.65, 0.1), 0.0, 0.8);
    else if (i == 14) ml_set(m, vec3(0.9, 0.9, 0.92), 1.0, 0.2);       // chrome frame
    else ml_set(m, vec3(0.1, 0.6, 0.7), 0.0, 0.35);
  }
}

// night interior: no sun (the lights come from the light list), almost no ambient. classicSun = 1 adds an ambient and
// an unshadowed fill for the classic renderer (its sun cannot reach the closed hall).
void environment(inout Env e) {
  e.sunDir = normalize(vec3(0.3, 1.0, 0.25));
  e.sunColor = vec3(0.6, 0.62, 0.7) * classicSun;
  e.skyColor = vec3(0.003, 0.0035, 0.006) + vec3(0.10, 0.11, 0.14) * classicSun;
  e.bounceColor = vec3(0.0015) + vec3(0.03) * classicSun;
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
  description: 'A hall of SDF primitives at night, lit by about a thousand small coloured lights close to its surfaces (bulbs, wisps, tubes, spots).',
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
  scene: { maxDist: 60, maxSteps: 200, shadowSteps: 64, exposure: 1.4, background: [0.001, 0.001, 0.002], aoRadius: 0.3, shadowBias: 0.01,
           clipToBounds: true, restir: { maxLights: 1100, bloom: 0.35, bloomThreshold: 2.0, bloomRadius: 7 } },
  glsl: GLSL,
  lights,
  lightCount,
};
export default model;
