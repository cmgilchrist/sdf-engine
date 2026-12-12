// Generic benchtop mill (SDF primitives only): enclosure + sloped chip trough with a drain, T-slot table, vise + workpiece,
// and a moving head (casting, spindle nose, two coolant nozzle tubes) with a spinning holder + fluted end mill.
// Units metres, y up. Everything lies in x [-0.32, 0.32], y [0, 0.48], z [-0.24, 0.24]; front (+z) and top are open.
//
// MACHINE_SDF_GLSL is self-contained (builtins + its own mc* helpers + the two uniforms below, which the INCLUDER
// declares), so it compiles both in the renderer and in a particle-simulation shader.
//   mcHead    xyz = world translation of link `zAxis` (spindle nose face centre), w = spindle angle (rad, about +y)
//   mcHeadVel xyz = head velocity (m/s), w = spindle angular velocity (rad/s, about +y)
// Material ids: 1 enclosure paint, 2 trough floor, 3 window glass, 4 table (+ pedestal), 5 vise, 6 workpiece,
//               7 head casting, 8 spindle nose, 9 tool holder (spins), 10 end mill (spins), 11 nozzle tubes.

export const MACHINE_UNIFORMS = { mcHead: { type: 'vec4' }, mcHeadVel: { type: 'vec4' } };

export const MACHINE_SDF_GLSL = /* glsl */ `
float mcBox(vec3 p, vec3 c, vec3 h) { vec3 q = abs(p - c) - h; return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0); }
// capped cylinder about the y axis through the origin, y in [y0, y1]
float mcCylY(vec3 p, float r, float y0, float y1) {
  vec2 d = vec2(length(p.xz) - r, abs(p.y - 0.5 * (y0 + y1)) - 0.5 * (y1 - y0));
  return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}
float mcCapsule(vec3 p, vec3 a, vec3 b, float r) {
  vec3 pa = p - a, ba = b - a;
  return length(pa - ba * clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0)) - r;
}
// trough floor height (slopes ~3 cm toward the drain at (0.26, ., 0.17))
float mcFloorY(vec2 xz) { return 0.031 - 0.04 * xz.x - 0.03 * xz.y; }

// static solids: (distance, id)
vec2 mcMapStatic(vec3 p) {
  float dOuter = mcBox(p, vec3(0.0, 0.24, 0.0), vec3(0.32, 0.24, 0.24));
  // sloped trough floor with a drain cup
  float dFloor = (p.y - mcFloorY(p.xz)) * 0.99875;
  dFloor = max(dFloor, -mcCylY(p - vec3(0.26, 0.0, 0.17), 0.022, 0.004, 0.06));
  vec2 r = vec2(max(dFloor, dOuter), 2.0);
  // back wall (window recess 10 mm), side walls, low front lip
  float dBack = max(p.z + 0.22, -mcBox(p, vec3(0.0, 0.30, -0.22), vec3(0.19, 0.10, 0.010)));
  float dWall = min(min(dBack, 0.30 - abs(p.x)), max(0.225 - p.z, p.y - 0.055));
  dWall = max(dWall, dOuter);
  if (dWall < r.x) r = vec2(dWall, 1.0);
  // table group (table, pedestal, vise, workpiece): bound x +-0.22, y 0..0.19, z +-0.12
  float dG = mcBox(p, vec3(0.0, 0.095, 0.0), vec3(0.22, 0.095, 0.12));
  if (dG > 0.02) { if (dG < r.x) r = vec2(dG, 4.0); return r; }
  float zs = p.z - 0.06 * clamp(floor(p.z / 0.06 + 0.5), -1.0, 1.0);
  float dSlot = max(abs(zs) - 0.006, 0.093 - p.y);                        // three T-slots along x, 7 mm deep
  float dTab = max(mcBox(p, vec3(0.0, 0.08, 0.0), vec3(0.22, 0.02, 0.12)), -dSlot);
  dTab = min(dTab, mcBox(p, vec3(0.0, 0.03, 0.0), vec3(0.13, 0.03, 0.085)));   // pedestal
  if (dTab < r.x) r = vec2(dTab, 4.0);
  // vise group: bound x +-0.09, y 0.10..0.19, z -0.06..0.105
  float dV = mcBox(p, vec3(0.0, 0.145, 0.0225), vec3(0.09, 0.045, 0.0825));
  if (dV > 0.015) { if (dV < r.x) r = vec2(dV, 5.0); return r; }
  vec3 pz = vec3(p.x, p.y, abs(p.z));
  float dVise = mcBox(p, vec3(0.0, 0.1125, 0.0), vec3(0.09, 0.0125, 0.06));                 // base
  dVise = min(dVise, mcBox(pz, vec3(0.0, 0.150, 0.0475), vec3(0.068, 0.023, 0.0105)) - 0.002);   // fixed + moving jaw
  dVise = min(dVise, mcCapsule(p, vec3(0.0, 0.143, 0.058), vec3(0.0, 0.143, 0.098), 0.007));   // screw
  if (dVise < r.x) r = vec2(dVise, 5.0);
  float dWork = mcBox(p, vec3(0.0, 0.1575, 0.0), vec3(0.059, 0.0315, 0.034)) - 0.001;       // workpiece, top y = 0.19
  if (dWork < r.x) r = vec2(dWork, 6.0);
  return r;
}

// moving solids: (distance, id); q = p - head origin (spindle nose face centre, tool axis = -y)
vec2 mcMapMoving(vec3 p) {
  vec3 q = p - mcHead.xyz;
  float dB = mcBox(q, vec3(0.0, 0.005, -0.0765), vec3(0.063, 0.086, 0.1395));
  if (dB > 0.02) return vec2(dB, 7.0);
  float d = mcBox(q, vec3(0.0, 0.06, 0.0), vec3(0.058, 0.028, 0.058)) - 0.002;                // head casting
  d = min(d, mcBox(q, vec3(0.0, 0.06, -0.1375), vec3(0.035, 0.025, 0.0775)));               // ram toward the back wall
  vec2 r = vec2(d, 7.0);
  d = mcCylY(q, 0.03, 0.0, 0.032);                                                         // spindle nose
  if (d < r.x) r = vec2(d, 8.0);
  d = mcCapsule(vec3(abs(q.x), q.y, q.z), vec3(0.058, 0.032, 0.043), vec3(0.034, -0.015, 0.025), 0.004);   // nozzles
  if (d < r.x) r = vec2(d, 11.0);
  d = min(mcCylY(q, 0.022, -0.012, 0.0), mcCylY(q, 0.015, -0.035, -0.012));                 // holder (spins)
  if (d < r.x) r = vec2(d, 9.0);
  d = mcCylY(q, 0.008, -0.08, -0.035);                                                     // end mill envelope
  if (d < 0.003) {
    // three helical flutes (30 deg helix): twisted grooves, scaled to stay a lower bound (twist stretch <= 1.28 here)
    float cs = cos(mcHead.w), sn = sin(mcHead.w);
    vec2 l = vec2(cs * q.x - sn * q.z, sn * q.x + cs * q.z);
    float a = mod(atan(l.y, l.x) + 72.0 * q.y, 2.0943951) - 1.0471976;
    vec2 f = length(l) * vec2(cos(a), sin(a));
    float g = max(length(f - vec2(0.0092, 0.0)) - 0.0042, q.y + 0.046);
    d = max(d, -g) * 0.72;
  }
  if (d < r.x) r = vec2(d, 10.0);
  return r;
}

float mcSdfStatic(vec3 p) { return mcMapStatic(p).x; }
float mcSdfMoving(vec3 p) { return mcMapMoving(p).x; }
float mcSdf(vec3 p) { return min(mcMapStatic(p).x, mcMapMoving(p).x); }

// velocity (m/s) of the solid nearest to p
vec3 mcVel(vec3 p) {
  vec2 m = mcMapMoving(p);
  if (mcMapStatic(p).x <= m.x) return vec3(0.0);
  vec3 v = mcHeadVel.xyz;
  if (m.y > 8.5 && m.y < 10.5) { vec3 rr = p - mcHead.xyz; v += mcHeadVel.w * vec3(rr.z, 0.0, -rr.x); }
  return v;
}

vec2 mcMap(vec3 p) {
  vec2 r = mcMapStatic(p);
  if (r.y < 1.5 && p.z < -0.226 && abs(p.x) < 0.187 && abs(p.y - 0.30) < 0.097) r.y = 3.0;   // window glass
  vec2 m = mcMapMoving(p);
  return m.x < r.x ? m : r;
}
`;

// Renderer-only chunk (uses the engine's Mat / Env / hash helpers).
export const MACHINE_MATERIAL_GLSL = /* glsl */ `
void mcMaterial(float id, vec3 p, vec3 n, inout Mat m) {
  m.metal = 0.0; m.spec = 0.04;
  if (id < 1.5) {                       // enclosure: satin grey-blue paint
    m.albedo = vec3(0.40, 0.46, 0.52); m.roughness = 0.42;
    m.bump = 0.002; m.bumpFreq = 500.0;
  } else if (id < 2.5) {                // trough: darker paint, dark drain cup
    float dr = length(p.xz - vec2(0.26, 0.17));
    m.albedo = mix(vec3(0.02), vec3(0.26, 0.29, 0.32), smoothstep(0.019, 0.024, dr)); m.roughness = 0.38;
  } else if (id < 3.5) {                // window: dark glossy glass
    m.albedo = vec3(0.012, 0.016, 0.02); m.roughness = 0.06; m.spec = 0.08; m.bump = 0.0;
  } else if (id < 4.5) {                // table: brushed steel (ground along x); pedestal: cast paint
    if (p.y < 0.0595) { m.albedo = vec3(0.22, 0.24, 0.26); m.roughness = 0.5; }
    else {
      float br = hash12(vec2(floor(p.z * 2500.0), floor(p.y * 2500.0)));
      m.albedo = vec3(0.60, 0.61, 0.63) * (0.85 + 0.3 * br); m.metal = 0.45; m.roughness = 0.32 + 0.1 * br;
      if (p.y < 0.0995 && p.y > 0.0925) m.albedo *= 0.45;        // slot interiors
    }
  } else if (id < 5.5) {                // vise: dark blue-grey anodised base, steel jaws and screw
    if (p.y < 0.1255) { m.albedo = vec3(0.10, 0.16, 0.27); m.metal = 0.5; m.roughness = 0.4; }
    else { m.albedo = vec3(0.33, 0.34, 0.36); m.metal = 0.5; m.roughness = 0.3; }
  } else if (id < 6.5) {                // workpiece: aluminium, faint tool marks on the top
    float tm = 0.5 + 0.5 * sin(p.x * 2600.0 + 3.0 * sin(p.z * 180.0));
    m.albedo = vec3(0.86, 0.87, 0.89) * (p.y > 0.1895 ? 0.9 + 0.1 * tm : 0.95); m.metal = 0.45; m.roughness = 0.3;
  } else if (id < 7.5) {                // head casting: warm white paint
    m.albedo = vec3(0.68, 0.67, 0.62); m.roughness = 0.4;
    m.bump = 0.002; m.bumpFreq = 500.0;
  } else if (id < 8.5) {                // spindle nose: dark steel
    m.albedo = vec3(0.30, 0.31, 0.33); m.metal = 0.6; m.roughness = 0.3;
  } else if (id < 9.5) {                // holder: polished steel
    m.albedo = vec3(0.66, 0.67, 0.69); m.metal = 0.7; m.roughness = 0.2;
  } else if (id < 10.5) {               // end mill: carbide
    m.albedo = vec3(0.34, 0.34, 0.37); m.metal = 0.7; m.roughness = 0.22;
  } else {                              // nozzles: black plastic
    m.albedo = vec3(0.015); m.roughness = 0.38; m.spec = 0.05;
  }
}

// machine work light: soft key from the upper front-left, cool fill from the front-right, no fog
void mcEnvironment(inout Env e) {
  e.sunDir = normalize(vec3(-0.22, 0.85, 0.55));
  e.sunColor = vec3(2.7, 2.6, 2.45);
  e.sunAngle = 0.07;
  e.shadowSoftness = 6.0;
  e.skyColor = vec3(0.40, 0.42, 0.45);
  e.bounceColor = vec3(0.09, 0.09, 0.09);
  e.fillDir = normalize(vec3(0.65, 0.3, 0.7));
  e.fillColor = vec3(0.42, 0.48, 0.58) * 0.7;
  e.fogDensity = 0.0; e.sunScatter = 0.0;
  e.vignette = 0.2; e.rim = 0.1; e.grain = 0.015;
}

// dim neutral shop background with one soft overhead light panel (for the metal reflections)
vec3 mcSky(vec3 rd) {
  vec3 c = mix(vec3(0.018, 0.02, 0.024), vec3(0.20, 0.21, 0.23), smoothstep(-0.3, 0.8, rd.y));
  float panel = smoothstep(0.80, 0.95, dot(rd, normalize(vec3(-0.22, 0.85, 0.55))));
  return c + vec3(1.0, 0.98, 0.94) * 1.3 * panel;
}
`;
