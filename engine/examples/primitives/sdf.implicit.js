// SDF LIBRARY — a raymarched specimen gallery of exact GLSL signed-distance primitives and operators.
// 32 specimens on four rows of pedestals (primitives, primitives with bounds, operators, blends + repetition),
// each one the closed-form field itself (Quilez catalogue formulas, the same ones engine/core/sdf.js implements in JS),
// sphere-traced directly: no polygonization. Shared kit_* functions (engine/core/sdfkit.glsl.js) are used where the kit
// has them; the rest of the catalogue lives here as sdl_*.
//
// Layout (metres, Y up): pedestal centres x = (col - 3.5) * 0.62, z = (row - 1.5) * 0.95; specimens float at
// y = 0.202 and turn slowly (angle = 0.25 t + 0.4 row). Name plates are a stroke font drawn into the floor
// material (labels cost nothing in map()).
//
// map() cost: one pedestal cell per sample (cell lookup + the two nearest neighbour cells as a cheap bound),
// one specimen inside a bounding box, a floor plane; sceneBounds() clips rays to the slab 0 <= y <= 0.45.
import { SDFKIT_GLSL } from '../../core/index.js';

// ---------------------------------------------------------------- specimen table (row-major, 8 per row)
export const SPECIMENS = [
  ['Sphere', 'exact'], ['Box', 'exact'], ['Round Box', 'exact'], ['Box Frame', 'exact'], ['Torus', 'exact'], ['Capped Torus', 'exact'], ['Link', 'exact'], ['Capsule', 'exact'],
  ['Capped Cylinder', 'exact'], ['Rounded Cylinder', 'exact'], ['Capped Cone', 'exact'], ['Round Cone', 'exact'], ['Hex Prism', 'exact'], ['Octahedron', 'exact'], ['Cut Sphere', 'exact'], ['Ellipsoid', 'bound'],
  ['Revolution', 'exact'], ['Extrusion', 'exact'], ['Elongation', 'exact'], ['Onion', 'exact'], ['Rounding', 'exact'], ['Subtract', 'bound'], ['Intersect', 'bound'], ['Xor', 'exact outside'],
  ['Smooth Union', 'quadratic'], ['Cubic Blend', 'cubic'], ['Circular Blend', 'circular'], ['Material Blend', 'mix factor'], ['Smooth Subtract', 'quadratic'], ['Smooth Intersect', 'quadratic'], ['Limited Repetition', 'exact'], ['Angular Repetition', 'exact'],
];
export const ROWS = ['Primitives', 'Primitives · bounds', 'Operators', 'Blends · repetition'];
const DX = 0.62, DZ = 0.95, COLS = 8;

// ---------------------------------------------------------------- stroke font (5 x 7 grid, polylines)
const GLYPHS = {
  A: '0,0 0,4 1,6 3,6 4,4 4,0;0,3 4,3', B: '0,0 0,6 3,6 4,5 4,4 3,3 0,3;3,3 4,2 4,1 3,0 0,0', C: '4,5 3,6 1,6 0,4 0,2 1,0 3,0 4,1',
  D: '0,0 0,6 2,6 4,4 4,2 2,0 0,0', E: '4,6 0,6 0,0 4,0;0,3 3,3', F: '4,6 0,6 0,0;0,3 3,3', G: '4,4 3,6 1,6 0,4 0,2 1,0 3,0 4,2 4,3 2,3',
  H: '0,0 0,6;4,0 4,6;0,3 4,3', I: '1,6 3,6;2,6 2,0;1,0 3,0', J: '4,6 4,1 3,0 1,0 0,1', K: '0,0 0,6;4,6 1,3 0,3;1,3 4,0',
  L: '0,6 0,0 4,0', M: '0,0 0,6 2,3 4,6 4,0', N: '0,0 0,6 4,0 4,6', O: '1,0 0,2 0,4 1,6 3,6 4,4 4,2 3,0 1,0',
  P: '0,0 0,6 3,6 4,5 4,4 3,3 0,3', Q: '1,0 0,2 0,4 1,6 3,6 4,4 4,2 3,0 1,0;2,2 4,0', R: '0,0 0,6 3,6 4,5 4,4 3,3 0,3;2,3 4,0',
  S: '4,5 3,6 1,6 0,5 0,4 1,3 3,3 4,2 4,1 3,0 1,0 0,1', T: '0,6 4,6;2,6 2,0', U: '0,6 0,2 1,0 3,0 4,2 4,6', V: '0,6 2,0 4,6',
  W: '0,6 1,0 2,3 3,0 4,6', X: '0,0 4,6;0,6 4,0', Y: '0,6 2,3 4,6;2,3 2,0', Z: '0,6 4,6 0,0 4,0', ' ': '', '·': '2,3 2,3',
};
const CHARS = Object.keys(GLYPHS);
const segs = [], goff = [], gcnt = [];
for (const c of CHARS) {
  goff.push(segs.length);
  for (const line of GLYPHS[c].split(';').filter(Boolean)) {
    const pts = line.trim().split(/\s+/).map((s) => s.split(',').map(Number));
    if (pts.length === 1) pts.push(pts[0]);
    for (let i = 0; i + 1 < pts.length; i++) segs.push(pts[i][0] | (pts[i][1] << 3) | (pts[i + 1][0] << 6) | (pts[i + 1][1] << 9));
  }
  gcnt.push(segs.length - goff[goff.length - 1]);
}
// labels: 0..31 specimen names, 32..63 tags, 64..67 row titles
// per label: text start, length, glyph-unit size (m), centre x, baseline-centre z, align (0 centre, 1 right), colour index
const ADV = 6;   // glyph advance in grid units (4 wide + 2 gap)
const txt = [], LB = [];
function label(text, unit, x, z, align, col, maxW) {
  const s = text.toUpperCase();
  const w = (s.length * ADV - 2) * unit;
  if (maxW && w > maxW) unit *= maxW / w;
  LB.push({ start: txt.length, len: s.length, unit, x, z, align, col });
  for (const ch of s) txt.push(Math.max(0, CHARS.indexOf(ch)));
}
SPECIMENS.forEach(([name], i) => { const r = Math.floor(i / COLS), c = i % COLS; label(name, 0.0058, (c - 3.5) * DX, (r - 1.5) * DZ + 0.315, 0, 0, 0.52); });
SPECIMENS.forEach(([, tag], i) => { const r = Math.floor(i / COLS), c = i % COLS; label(tag, 0.0034, (c - 3.5) * DX, (r - 1.5) * DZ + 0.37, 0, tag.startsWith('bound') ? 2 : 1, 0.5); });
ROWS.forEach((name, r) => label(name, 0.0155, -3.5 * DX - 0.33, (r - 1.5) * DZ + 0.06, 1, 1, 1.6));
const f = (x) => (Math.round(x * 1e6) / 1e6).toFixed(6);
const ia = (name, a) => `const int ${name}[${a.length}] = int[${a.length}](${a.join(', ')});`;
const fa = (name, a) => `const float ${name}[${a.length}] = float[${a.length}](${a.map(f).join(', ')});`;
const FONT_GLSL = [
  ia('SDL_SEG', segs), ia('SDL_GOFF', goff), ia('SDL_GCNT', gcnt), ia('SDL_TXT', txt),
  ia('SDL_LSTART', LB.map((l) => l.start)), ia('SDL_LLEN', LB.map((l) => l.len)), fa('SDL_LUNIT', LB.map((l) => l.unit)),
  fa('SDL_LX', LB.map((l) => l.x)), fa('SDL_LZ', LB.map((l) => l.z)), ia('SDL_LALIGN', LB.map((l) => l.align)), ia('SDL_LCOL', LB.map((l) => l.col)),
].join('\n');

const lin = (hex) => { const n = parseInt(hex.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); };
const v3 = (hex) => `vec3(${lin(hex).map(f).join(', ')})`;

const GLSL = /* glsl */ `
${SDFKIT_GLSL}
${FONT_GLSL}

const float SDL_DX = ${f(DX)}, SDL_DZ = ${f(DZ)};
const float SDL_Y = 0.202;          // specimen centre height (pad 0.04 + R 0.15 + 0.012)
const float SDL_R = 0.15;           // nominal specimen half size
const float SDL_PADR = 0.226;       // pedestal radius
const vec3 SDL_METAL = ${v3('#8a939e')};
const vec3 SDL_BLEND_A = ${v3('#b8c2cc')};
const vec3 SDL_BLEND_B = ${v3('#c2672a')};
const vec3 SDL_PAD = ${v3('#141b26')};
const vec3 SDL_FLOOR = ${v3('#0b0f16')};
const vec3 SDL_CYAN = ${v3('#39c6ff')};
const vec3 SDL_AMBER = ${v3('#ffb547')};
const vec3 SDL_INK = ${v3('#e9eef5')};
const vec3 SDL_BG = ${v3('#04060b')};

// ================================================================ catalogue primitives not in the kit (iq, exact)
float sdl_boxFrame(vec3 p, vec3 b, float e) {
  p = abs(p) - b; vec3 q = abs(p + e) - e;
  return min(min(length(max(vec3(p.x, q.y, q.z), 0.0)) + min(max(p.x, max(q.y, q.z)), 0.0),
                 length(max(vec3(q.x, p.y, q.z), 0.0)) + min(max(q.x, max(p.y, q.z)), 0.0)),
                 length(max(vec3(q.x, q.y, p.z), 0.0)) + min(max(q.x, max(q.y, p.z)), 0.0));
}
float sdl_cappedTorus(vec3 p, vec2 sc, float ra, float rb) {
  p.x = abs(p.x);
  float k = (sc.y * p.x > sc.x * p.y) ? dot(p.xy, sc) : length(p.xy);
  return sqrt(dot(p, p) + ra * ra - 2.0 * ra * k) - rb;
}
float sdl_link(vec3 p, float le, float r1, float r2) {
  vec3 q = vec3(p.x, max(abs(p.y) - le, 0.0), p.z);
  return length(vec2(length(q.xy) - r1, q.z)) - r2;
}
float sdl_roundedCylinder(vec3 p, float ra, float rb, float h) {
  vec2 d = vec2(length(p.xz) - ra + rb, abs(p.y) - h + rb);
  return min(max(d.x, d.y), 0.0) + length(max(d, 0.0)) - rb;
}
// axis Y, half height h, radius r1 at y = -h, r2 at y = +h
float sdl_cappedCone(vec3 p, float h, float r1, float r2) {
  vec2 q = vec2(length(p.xz), p.y);
  vec2 k1 = vec2(r2, h), k2 = vec2(r2 - r1, 2.0 * h);
  vec2 ca = vec2(q.x - min(q.x, (q.y < 0.0) ? r1 : r2), abs(q.y) - h);
  vec2 cb = q - k1 + k2 * clamp(dot(k1 - q, k2) / dot(k2, k2), 0.0, 1.0);
  float s = (cb.x < 0.0 && ca.y < 0.0) ? -1.0 : 1.0;
  return s * sqrt(min(dot(ca, ca), dot(cb, cb)));
}
float sdl_roundCone(vec3 p, float r1, float r2, float h) {
  float b = (r1 - r2) / h, a = sqrt(1.0 - b * b);
  vec2 q = vec2(length(p.xz), p.y);
  float k = dot(q, vec2(-b, a));
  if (k < 0.0) return length(q) - r1;
  if (k > a * h) return length(q - vec2(0.0, h)) - r2;
  return dot(q, vec2(a, b)) - r1;
}
float sdl_hexPrism(vec3 p, vec2 h) {
  const vec3 k = vec3(-0.8660254, 0.5, 0.57735);
  p = abs(p);
  p.xy -= 2.0 * min(dot(k.xy, p.xy), 0.0) * k.xy;
  vec2 d = vec2(length(p.xy - vec2(clamp(p.x, -k.z * h.x, k.z * h.x), h.x)) * sign(p.y - h.x), p.z - h.y);
  return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}
float sdl_octahedron(vec3 p, float s) {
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
float sdl_cutSphere(vec3 p, float r, float h) {
  float w = sqrt(r * r - h * h);
  vec2 q = vec2(length(p.xz), p.y);
  float s = max((h - r) * q.x * q.x + w * w * (h + r - 2.0 * q.y), h * q.x - w * q.y);
  return (s < 0.0) ? length(q) - r : (q.x < w) ? h - q.y : length(q - vec2(w, h));
}
// exact 2D polygon (up to 8 vertices)
float sdl_poly(vec2 p, vec2 v[8], int n) {
  float d = dot(p - v[0], p - v[0]), s = 1.0;
  for (int i = 0, j = n - 1; i < 8; j = i, i++) {
    if (i >= n) break;
    vec2 e = v[j] - v[i], w = p - v[i];
    vec2 b = w - e * clamp(dot(w, e) / dot(e, e), 0.0, 1.0);
    d = min(d, dot(b, b));
    bvec3 c = bvec3(p.y >= v[i].y, p.y < v[j].y, e.x * w.y > e.y * w.x);
    if (all(c) || all(not(c))) s = -s;
  }
  return s * sqrt(d);
}
float sdl_extrude(float d2, float z, float h) { vec2 w = vec2(d2, abs(z) - h); return min(max(w.x, w.y), 0.0) + length(max(w, 0.0)); }
float sdl_extrudeR(float d2, float z, float h, float r) { vec2 w = vec2(d2 + r, abs(z) - h + r); return min(max(w.x, w.y), 0.0) + length(max(w, 0.0)) - r; }
// smooth minimum family, k = blend thickness (engine/core/sdf.js normalization: smin(a, a, k) = a - k)
float sdl_sminQuad(float a, float b, float k) { return kit_smin(a, b, 4.0 * k); }
float sdl_sminCubic(float a, float b, float k) { k *= 6.0; float h = max(k - abs(a - b), 0.0) / k; return min(a, b) - h * h * h * k / 6.0; }
float sdl_sminCirc(float a, float b, float k) { k *= 1.0 / (1.0 - sqrt(0.5)); float h = max(k - abs(a - b), 0.0) / k; return min(a, b) - k * 0.5 * (1.0 + h - sqrt(1.0 - h * (h - 2.0))); }
// quadratic smooth min with a material mix factor (0 = a, 1 = b)
vec2 sdl_sminBlend(float a, float b, float k) {
  float h = 1.0 - min(abs(a - b) / (4.0 * k), 1.0), w = h * h, m = w * 0.5, s = w * k;
  return a < b ? vec2(a - s, m) : vec2(b - s, 1.0 - m);
}
float sdl_repLim(float x, float s, float lo, float hi) { return x - s * clamp(floor(x / s + 0.5), lo, hi); }
vec2 sdl_repAngle(vec2 p, float n) {
  float sp = 6.28318530718 / n;
  float a = floor(atan(p.y, p.x) / sp + 0.5) * sp;
  return kit_rot2(-a) * p;   // rotate p into the sector centred on +x
}

// ================================================================ specimens (local frame: centre at origin, y up)
// returns (distance, blend factor) ; blend factor only meaningful for Material Blend
vec2 sdl_specimen(int i, vec3 p) {
  const float R = SDL_R;
  float d = 1e9, m = 0.0;
  if (i < 8) {
    if (i == 0) d = kit_sdSphere(p, R);
    else if (i == 1) d = kit_sdBox(p, vec3(R * 0.8));
    else if (i == 2) d = kit_sdRoundBox(p, vec3(R * 0.85), 0.03);
    else if (i == 3) d = sdl_boxFrame(p, vec3(R * 0.85), 0.018);
    else if (i == 4) d = kit_sdTorus(p, vec2(R * 0.75, 0.045));
    else if (i == 5) d = sdl_cappedTorus(vec3(p.x, -p.y, p.z), vec2(sin(2.1), cos(2.1)), R * 0.75, 0.04);
    else if (i == 6) d = sdl_link(p, 0.06, 0.06, 0.028);
    else d = kit_sdCapsule(p, vec3(-0.09, -0.09, 0.0), vec3(0.09, 0.09, 0.0), 0.05);
  } else if (i < 16) {
    if (i == 8) d = kit_sdCylY(p, R * 0.75, R * 0.85);
    else if (i == 9) d = sdl_roundedCylinder(p, R * 0.75, 0.035, R * 0.85);
    else if (i == 10) d = sdl_cappedCone(p, R * 0.85, R * 0.85, R * 0.3);
    else if (i == 11) d = sdl_roundCone(p + vec3(0.0, 0.08, 0.0), 0.09, 0.035, 0.17);
    else if (i == 12) d = sdl_hexPrism(p, vec2(R * 0.8, R * 0.6));
    else if (i == 13) d = sdl_octahedron(p, R * 1.1);
    else if (i == 14) d = sdl_cutSphere(p, R, 0.05);
    else d = kit_sdEllipsoid(p, vec3(R, R * 0.6, R * 0.8));
  } else if (i < 24) {
    if (i == 16) {          // revolution of a 2D profile about Y
      vec2 v[8] = vec2[8](vec2(0.0, -0.14), vec2(0.13, -0.14), vec2(0.13, -0.11), vec2(0.05, -0.06), vec2(0.05, 0.08), vec2(0.1, 0.14), vec2(0.0, 0.14), vec2(0.0));
      d = sdl_poly(vec2(length(p.xz), p.y), v, 7);
    } else if (i == 17) {   // extrusion of an L polygon (rounded edges)
      vec2 v[8] = vec2[8](vec2(-0.14, -0.14), vec2(0.14, -0.14), vec2(0.14, -0.08), vec2(-0.06, -0.08), vec2(-0.06, 0.14), vec2(-0.14, 0.14), vec2(0.0), vec2(0.0));
      d = sdl_extrudeR(sdl_poly(p.xy, v, 6), p.z, 0.05, 0.008);
    } else if (i == 18) {   // elongated torus
      vec3 q = abs(p) - vec3(0.07, 0.0, 0.0);
      d = kit_sdTorus(max(q, 0.0), vec2(0.06, 0.03)) + min(max(q.x, max(q.y, q.z)), 0.0);
    } else if (i == 19) d = max(abs(abs(kit_sdSphere(p, R * 0.85)) - 0.02) - 0.008, -p.z);   // onion twice, cut open
    else if (i == 20) d = sdl_octahedron(p, R * 0.8) - 0.03;
    else if (i == 21) d = max(kit_sdRoundBox(p, vec3(R * 0.8), 0.01), -kit_sdSphere(p, R * 1.02));
    else if (i == 22) d = max(kit_sdBox(p, vec3(R * 0.8)), kit_sdSphere(p, R * 1.08));
    else { float a = kit_sdBox(p, vec3(R * 0.8)), b = kit_sdSphere(p, R * 1.02); d = max(min(a, b), -max(a, b)); }
  } else {
    if (i == 24) d = sdl_sminQuad(kit_sdSphere(p - vec3(-0.06, 0.0, 0.0), 0.08), kit_sdSphere(p - vec3(0.06, 0.0, 0.0), 0.08), 0.03);
    else if (i == 25) d = sdl_sminCubic(kit_sdSphere(p - vec3(-0.06, 0.0, 0.0), 0.08), kit_sdSphere(p - vec3(0.06, 0.0, 0.0), 0.08), 0.03);
    else if (i == 26) d = sdl_sminCirc(kit_sdBox(p + vec3(0.0, 0.08, 0.0), vec3(0.14, 0.03, 0.1)), kit_sdCylY(p, 0.035, 0.12), 0.03);
    else if (i == 27) {
      vec2 r = sdl_sminBlend(kit_sdSphere(p - vec3(-0.06, 0.0, 0.0), 0.08), kit_sdRoundBox(p - vec3(0.06, 0.0, 0.0), vec3(0.07), 0.015), 0.035);
      d = r.x; m = r.y;
    }
    else if (i == 28) d = -sdl_sminQuad(-kit_sdRoundBox(p, vec3(0.12), 0.01), kit_sdSphere(p - vec3(0.0, 0.17, 0.0), 0.15), 0.02);
    else if (i == 29) d = -sdl_sminQuad(-kit_sdBox(p, vec3(0.12)), -kit_sdSphere(p, 0.15), 0.02);
    else if (i == 30) d = kit_sdRoundBox(vec3(sdl_repLim(p.x, 0.07, -2.0, 2.0), p.y, sdl_repLim(p.z, 0.07, -1.0, 1.0)), vec3(0.025, 0.06, 0.025), 0.006);
    else {
      vec2 o = sdl_repAngle(p.xz, 8.0);
      d = min(kit_sdCylY(p, 0.07, 0.04), kit_sdRoundBox(vec3(o.x - 0.1, p.y, o.y), vec3(0.035, 0.03, 0.018), 0.006));
    }
  }
  return vec2(d, m);
}

// cell of p: (col, row) clamped to the board
ivec2 sdl_cell(vec2 xz) {
  return ivec2(clamp(floor(xz.x / SDL_DX + 4.0), 0.0, 7.0), clamp(floor(xz.y / SDL_DZ + 2.0), 0.0, 3.0));
}
vec2 sdl_centre(ivec2 c) { return vec2((float(c.x) - 3.5) * SDL_DX, (float(c.y) - 1.5) * SDL_DZ); }
float sdl_angle(int row) { return iTime * 0.25 + float(row) * 0.4; }
vec3 sdl_local(vec3 p, ivec2 c) {
  vec2 cc = sdl_centre(c);
  vec3 q = vec3(p.x - cc.x, p.y - SDL_Y, p.z - cc.y);
  q.xz = kit_rot2(sdl_angle(c.y)) * q.xz;   // undo the specimen's turn
  return q;
}
// pedestal: rounded disc with a recessed glowing rim ring
vec2 sdl_pad(vec3 p, vec2 cc) {
  vec3 q = p - vec3(cc.x, 0.02, cc.y);
  float rr = length(q.xz);
  float pad = sdl_roundedCylinder(q, SDL_PADR + 0.004 * clamp(-q.y / 0.02, -1.0, 1.0), 0.004, 0.02);
  float ring = length(vec2(rr - (SDL_PADR - 0.012), q.y - 0.0205)) - 0.0032;
  return ring < pad ? vec2(ring, 3.0) : vec2(pad, 2.0);
}

vec2 map(vec3 p) {
  vec2 res = vec2(p.y, 1.0);                 // studio floor
  if (p.y > 0.5) return vec2(p.y - 0.41, 0.0);    // above every specimen: plane bound
  ivec2 c = sdl_cell(p.xz);
  vec2 cc = sdl_centre(c);
  vec2 l = p.xz - cc;
  // nearest neighbour cells bound everything outside this cell (content radius < 0.25 around each centre)
  float nb = 1e9;
  int nx = c.x + (l.x > 0.0 ? 1 : -1), nz = c.y + (l.y > 0.0 ? 1 : -1);
  if (nx >= 0 && nx <= 7) nb = min(nb, length(p.xz - sdl_centre(ivec2(nx, c.y))) - 0.25);
  if (nz >= 0 && nz <= 3) nb = min(nb, length(p.xz - sdl_centre(ivec2(c.x, nz))) - 0.25);
  if (nb < res.x) res = vec2(max(nb, 0.002), 0.0);   // bound only; never a surface
  vec2 pad = sdl_pad(p, cc);
  if (pad.x < res.x) res = pad;
  vec3 q = sdl_local(p, c);
  float b = kit_sdBox(q, vec3(0.205));
  if (b < res.x) {
    int i = c.y * 8 + c.x;
    vec2 s = sdl_specimen(i, q);
    if (s.x < res.x) res = vec2(s.x, i == 27 ? 5.0 + 0.9 * s.y : 4.0);
  }
  return res;
}

bool sceneBounds(vec3 ro, vec3 rd, out float t0, out float t1) {
  return engineBoxClip(ro, rd, vec3(-60.0, -1.0, -60.0), vec3(60.0, 0.45, 60.0), t0, t1);
}

// ================================================================ name plates (stroke font in the floor)
float sdl_segD(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return length(pa - ba * h);
}
// distance (glyph units) from uv to the strokes of label li; uv origin = text left, baseline
float sdl_label(int li, vec2 uv) {
  int n = SDL_LLEN[li];
  float ci = floor(uv.x / 6.0);
  if (ci < 0.0 || ci >= float(n) || uv.y < -2.0 || uv.y > 8.0) return 1e3;
  int g = SDL_TXT[SDL_LSTART[li] + int(ci)];
  vec2 q = uv - vec2(ci * 6.0, 0.0);
  float d = 1e3;
  int o = SDL_GOFF[g], k = SDL_GCNT[g];
  for (int s = 0; s < 16; s++) {
    if (s >= k) break;
    int e = SDL_SEG[o + s];
    vec2 a = vec2(float(e & 7), float((e >> 3) & 7)), b = vec2(float((e >> 6) & 7), float((e >> 9) & 7));
    d = min(d, sdl_segD(q, a, b));
  }
  return d;
}
// coverage + colour of the plate text at floor point xz (0 when no text)
vec4 sdl_text(vec2 xz, float fw) {
  ivec2 c = sdl_cell(xz);
  int li[3] = int[3](c.y * 8 + c.x, 32 + c.y * 8 + c.x, 64 + c.y);
  vec4 res = vec4(0.0);
  for (int j = 0; j < 3; j++) {
    int i = li[j];
    float u = SDL_LUNIT[i];
    float w = (float(SDL_LLEN[i]) * 6.0 - 2.0) * u;
    float x0 = SDL_LALIGN[i] == 1 ? SDL_LX[i] - w : SDL_LX[i] - 0.5 * w;
    // text lies flat, read from the front (+Z): glyph y runs toward -z; stretched 1.35x in depth for the oblique view
    vec2 uv = vec2((xz.x - x0) / u, (SDL_LZ[i] - xz.y) / (u * 1.35) + 3.0);
    float d = sdl_label(i, uv) * u;
    float sw = u * (i >= 64 ? 0.5 : 0.52);
    float cov = 1.0 - smoothstep(sw - fw, sw + fw, d);
    if (cov > res.a) {
      int ci = SDL_LCOL[i];
      vec3 col = ci == 0 ? SDL_INK * 0.9 : ci == 1 ? SDL_CYAN * 1.1 : SDL_AMBER * 1.1;
      res = vec4(col, cov);
    }
  }
  return res;
}

void material(float id, vec3 p, vec3 n, inout Mat m) {
  if (id < 1.5) {                    // studio floor: dark sealed concrete, faint grid, name plates
    float g = kit_hash12(floor(p.xz * 90.0));
    m.albedo = SDL_FLOOR * (0.9 + 0.2 * g);
    m.roughness = 0.55; m.metal = 0.0; m.spec = 0.03;
    m.bump = 0.06; m.bumpFreq = 60.0;
    float fw = max(gRayT * gPixel * 0.9, 1e-4);
    vec4 t = sdl_text(p.xz, fw);
    m.emissive = t.rgb * t.a;
    m.albedo *= 1.0 - 0.6 * t.a;
  } else if (id < 2.5) {             // pedestal: matte anodised dark
    m.albedo = SDL_PAD; m.roughness = 0.6; m.metal = 0.25; m.spec = 0.04;
  } else if (id < 3.5) {             // rim ring: cyan light strip
    m.albedo = vec3(0.02); m.roughness = 0.3; m.emissive = SDL_CYAN * 2.4;
  } else if (id < 4.5) {             // specimens: bead-blasted steel
    m.albedo = mix(SDL_METAL * 1.9, vec3(0.5), 0.3); m.metal = 0.6; m.roughness = 0.34; m.spec = 0.04;
    m.bump = 0.004; m.bumpFreq = 900.0;
  } else {                           // material blend: steel -> copper by the smooth-min mix factor
    float k = clamp((id - 5.0) / 0.9, 0.0, 1.0);
    m.albedo = mix(SDL_BLEND_A * 1.1, SDL_BLEND_B * 1.2, smoothstep(0.0, 1.0, k));
    m.metal = 0.6; m.roughness = mix(0.28, 0.36, k); m.spec = 0.04;
  }
}

// studio: dark void, soft boxes overhead for the metal reflections (above the horizon of every view)
vec3 sky(vec3 rd) {
  vec3 c = SDL_BG;
  float up = smoothstep(-0.02, 0.35, rd.y);
  c += vec3(0.10, 0.12, 0.15) * up;                                         // dim studio dome
  vec2 bx = abs(vec2(rd.x - 0.1, rd.z - 0.2)) - vec2(0.45, 0.32);              // big overhead soft box (front-right)
  float box = (1.0 - smoothstep(-0.06, 0.06, max(bx.x, bx.y))) * smoothstep(0.45, 0.7, rd.y);
  float stripL = (1.0 - smoothstep(0.03, 0.09, abs(rd.x + 0.72))) * smoothstep(0.0, 0.25, rd.y) * (1.0 - smoothstep(0.55, 0.75, rd.y));
  float stripR = (1.0 - smoothstep(0.03, 0.09, abs(rd.z + 0.75))) * smoothstep(0.0, 0.25, rd.y) * (1.0 - smoothstep(0.55, 0.75, rd.y));
  return c + vec3(1.0, 0.98, 0.95) * 2.2 * box + vec3(1.0, 0.8, 0.58) * 0.9 * stripL + vec3(0.55, 0.8, 1.0) * 0.6 * stripR;
}

void environment(inout Env e) {
  e.sunDir = normalize(vec3(0.55, 1.0, 0.75));
  e.sunColor = vec3(3.1, 3.0, 2.8);
  e.skyColor = vec3(0.13, 0.145, 0.17);
  e.bounceColor = vec3(0.012, 0.014, 0.02);
  e.fillDir = normalize(vec3(-0.5, 0.35, -0.8));     // warm rim from behind-left
  e.fillColor = vec3(1.0, 0.76, 0.48) * 0.55;
  e.fogColor = SDL_BG; e.fogDensity = 0.06; e.fogHeight = 0.0; e.fogFalloff = 0.01;
  e.sunScatter = 0.0;
  e.shadowSoftness = 9.0;
  e.vignette = 0.3;
  e.rim = 0.15;
  e.grain = 0.02;
}
`;

export default {
  schema: 'implicit.js/0.1.0',
  name: 'SDF Library',
  description: 'A raymarched gallery of exact signed-distance primitives, bounds, operators, smooth blends and repetition: 32 closed-form fields, sphere-traced directly.',
  units: 'm',
  params: {},
  animations: {},
  bounds: [[-3.6, -0.01, -1.9], [2.6, 0.45, 1.9]],
  scene: { maxDist: 40, maxSteps: 220, shadowSteps: 72, exposure: 1.0, background: lin('#04060b'), aoRadius: 0.06, shadowBias: 0.002 },
  glsl: GLSL,
};
