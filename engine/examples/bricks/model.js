// Scene model for a baked brick map of the sculpture plaza.
// eval 0: brick sample. eval 1: the full analytic loop over every cell. eval 2: bricks, then the
// exact 2x2-cell field inside `hybrid` metres of the surface (fieldNear == true field below
// FLD_CAP2, and `hybrid` is clamped under it). relax is 1: over-relaxation is not covered by the
// Lipschitz proof. Shadows and AO use the brick field for brick and hybrid; the analytic mode
// marches the full field so the comparison stays honest.
// map() returns the distance only. material() runs once per pixel and gets the exact id (slab or
// cell, and which part of the sculpture) from the 2x2-cell field at the hit position.
import { brickSampleGLSL, brickTextures } from '../../bricks/index.js';

const f = (x) => {
  const s = Math.fround(+x).toPrecision(8);
  return /[.eE]/.test(s) ? s : s + '.0';
};

export function createBrickModel(map, field) {
  const tex = brickTextures(map);
  const E = map.levels[0].E;
  const b = field.bounds;
  const pad = 0.5;
  const lo = [b.min[0] - pad, b.min[1] - pad, b.min[2] - pad];
  const hi = [b.max[0] + pad, b.max[1] + pad, b.max[2] + pad];
  const capNear = field.capNear ?? 1;
  const hybridMax = Math.min(1, Math.floor(capNear * 0.9 * 100) / 100);
  const hybrid0 = Math.min(hybridMax, Math.max(0.05, E * 2));
  const sampler = brickSampleGLSL(map);
  // The tight sampler puts the surface on the interpolant's zero set (not fattened by E).
  const draw = sampler.includes('brkSampleTight') ? 'brkSampleTight' : 'brkSample';
  const glsl = /* glsl */ `
${field.glslLive}
${sampler}
const vec3 FLD_SUN = vec3(-0.58, 0.375, -0.72);
const vec3 FLD_HAZE = vec3(0.80, 0.71, 0.62);

float brkFoot() {
  if (lod < 0.5) return 0.0;
  return max(gRayT, 0.0) * gPixel * max(lodScale, 1.0);
}
vec2 map(vec3 p) {
  float d;
  if (eval > 0.5 && eval < 1.5) {
    d = fieldSlow(p);
  } else {
    d = brkSampleReady() > 0.5 ? ${draw}(p, brkFoot()) : fieldFast(p);
    // The brick value is a lower bound, so the true distance is at least d. Inside the band the
    // 2x2-cell field is the true distance (band < FLD_CAP2).
    if (eval > 1.5 && abs(d) < min(hybrid, ${f(hybridMax)})) d = fieldNear(p);
  }
  return vec2(d, 0.0);
}
bool mapShadowOn() { return eval < 0.5 || eval > 1.5; }
float mapShadow(vec3 p) {
  return brkSampleReady() > 0.5 ? ${draw}(p, 0.0) : fieldFast(p);
}
bool sceneBounds(vec3 ro, vec3 rd, out float t0, out float t1) {
  return engineBoxClip(ro, rd, vec3(${f(lo[0])}, ${f(lo[1])}, ${f(lo[2])}), vec3(${f(hi[0])}, ${f(hi[1])}, ${f(hi[2])}), t0, t1);
}
vec3 sky(vec3 rd) {
  float up = clamp(rd.y, 0.0, 1.0);
  vec3 c = mix(FLD_HAZE, vec3(0.17, 0.34, 0.70), 1.0 - pow(1.0 - up, 9.0));
  float s = max(dot(rd, normalize(FLD_SUN)), 0.0);
  c += vec3(1.0, 0.72, 0.42) * (0.35 * pow(s, 8.0) + 1.2 * pow(s, 200.0));
  return c;
}
void fldPlaza(vec3 pos, inout Mat m) {
  // Colour only: the slab stays flat. Pavers are half a cell wide and centred on the sculptures.
  float ts = FLD_SP * 0.5;
  vec2 uv = pos.xz / ts + 0.5;
  vec2 cell = floor(uv);
  vec2 fr = fract(uv);
  float foot = max(gRayT, 0.0) * gPixel;
  float keep = 1.0 / (1.0 + foot * foot * 400.0);        // fade the pattern before it aliases
  float tone = kit_hash12(cell + 17.0);
  float chk = mod(cell.x + cell.y, 2.0);
  float edge = min(min(fr.x, 1.0 - fr.x), min(fr.y, 1.0 - fr.y)) * ts;
  float w = 0.018 + foot;
  float grout = (1.0 - smoothstep(w, w * 2.0 + 0.01, edge)) * min(1.0, 0.03 / (foot + 0.004));
  float broad = 0.5 + 0.5 * sin(pos.x * 0.11 + 1.3 * sin(pos.z * 0.07)) * sin(pos.z * 0.09 + 1.7);
  vec3 a = mix(vec3(0.50, 0.44, 0.37), vec3(0.60, 0.54, 0.45), broad);
  a *= 1.0 + keep * (0.16 * (tone - 0.5) + 0.07 * (chk - 0.5));
  a = mix(a, a * vec3(0.92, 0.80, 0.70), keep * step(0.86, tone));   // the odd red-brown paver
  m.albedo = mix(a, a * 0.45, grout);
  m.roughness = mix(0.82, 0.95, tone);
  m.metal = 0.0;
  m.spec = 0.04;
}
void material(float id, vec3 pos, vec3 n, inout Mat m) {
  vec3 hit = fldId(pos);
  if (hit.x < -0.5) { fldPlaza(pos, m); return; }
  uint h = fldPalette(int(hit.x + 0.5));
  float u = float(h & 1023u) / 1024.0;
  float v = float((h >> 10u) & 1023u) / 1024.0;
  int pick = int((h >> 20u) & 3u);
  bool base = hit.y < 0.5;
  m.metal = 0.0;
  m.spec = 0.04;
  vec3 granite = vec3(0.26, 0.26, 0.27) * (0.85 + 0.3 * v);
  if (u < 0.26) {                                   // limestone
    m.albedo = mix(vec3(0.66, 0.60, 0.50), vec3(0.56, 0.53, 0.48), v);
    m.roughness = 0.86;
    if (base) m.albedo *= 0.72;
  } else if (u < 0.46) {                            // terracotta on granite
    m.albedo = base ? granite : mix(vec3(0.66, 0.30, 0.17), vec3(0.54, 0.24, 0.15), v);
    m.roughness = base ? 0.7 : 0.74;
  } else if (u < 0.64) {                            // dark bronze
    m.albedo = mix(vec3(0.62, 0.40, 0.20), vec3(0.42, 0.30, 0.18), v) * (base ? 0.7 : 1.0);
    m.metal = 1.0;
    m.roughness = mix(0.30, 0.46, v);
  } else if (u < 0.82) {                            // white marble
    m.albedo = vec3(0.86, 0.85, 0.81) * (base ? 0.8 : 1.0);
    m.roughness = 0.32;
  } else {                                          // painted accent on granite
    vec3 acc = pick == 0 ? vec3(0.06, 0.20, 0.62) : pick == 1 ? vec3(0.72, 0.06, 0.07)
             : pick == 2 ? vec3(0.88, 0.58, 0.04) : vec3(0.04, 0.46, 0.42);
    m.albedo = base ? granite : acc;
    m.roughness = base ? 0.7 : 0.38;
  }
}
void environment(inout Env e) {
  e.sunDir = normalize(FLD_SUN);
  e.sunColor = vec3(3.8, 2.8, 1.75);
  e.skyColor = vec3(0.24, 0.33, 0.52);
  e.bounceColor = vec3(0.26, 0.21, 0.15);
  e.fogColor = FLD_HAZE;
  e.fogDensity = 0.009;
  e.fogHeight = 0.0;
  e.fogFalloff = 0.10;
  e.sunScatter = 0.8;
  e.exposure = 1.0;
  e.shadowSoftness = 6.0;
  e.sunAngle = 0.012;
}
`;
  return {
    schema: 'implicit.js/0.1.0',
    name: 'Brick field',
    description: 'Sparse brick-map of a plaza of procedural sculptures. eval 0 bricks, 1 analytic, 2 hybrid.',
    units: 'm',
    params: {
      eval: { type: 'number', label: 'Field (0 brick, 1 analytic, 2 hybrid)', min: 0, max: 2, step: 1, default: 0 },
      hybrid: { type: 'number', label: 'Hybrid band (m)', min: 0, max: hybridMax, step: 0.01, default: +hybrid0.toFixed(3) },
      lod: { type: 'number', label: 'LOD (1 on)', min: 0, max: 1, step: 1, default: 1 },
      lodScale: { type: 'number', label: 'LOD footprint scale', min: 1, max: 24, step: 0.5, default: 1 },
      mb: { type: 'number', label: 'VRAM budget MB (0 = all)', min: 0, max: 64, step: 0.5, default: 0 },
    },
    animations: {},
    bounds: [lo, hi],
    scene: {
      maxDist: Math.max(90, Math.ceil(Math.hypot(hi[0] - lo[0], hi[2] - lo[2]) + 40)),
      // Caps every engine quality preset (effective steps = min(preset, this)).
      // High moving is 240 on the engine's own budget; lower this if a measured High frame exceeds 16.6 ms.
      maxSteps: 240,
      shadowSteps: 64,
      relax: 1,
      shadowProxyStart: 0,
      aoRadius: 0.6,
      shadowBias: 0.002,
      exposure: 1.0,
      background: [0.80, 0.71, 0.62],
      clipToBounds: true,
      textures2d: tex.textures2d,
      textures3d: tex.textures3d,
    },
    glsl,
  };
}
