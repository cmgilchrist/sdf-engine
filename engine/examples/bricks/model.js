// Scene model for a baked brick map of the sculpture field.
// eval 0: brick sample. eval 1: the full analytic loop (no sphere cull). eval 2: bricks, then the
// culled analytic field inside `hybrid` metres of the surface. relax is 1: over-relaxation is not
// covered by the Lipschitz proof. Shadows and AO use the brick field for brick and hybrid; the
// analytic mode marches the full field so the comparison stays honest.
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
  const hybrid0 = Math.max(0.05, E * 2);
  const glsl = /* glsl */ `
${field.glslLive}
${brickSampleGLSL(map)}
const float FLD_E = ${f(E)};

float brkFoot() {
  if (lod < 0.5) return 0.0;
  return max(gRayT, 0.0) * gPixel * max(lodScale, 1.0);
}
vec2 map(vec3 p) {
  float d;
  if (eval > 0.5 && eval < 1.5) {
    d = fieldSlow(p);
  } else {
    d = brkSampleReady() > 0.5 ? brkSample(p, brkFoot()) : fieldFast(p);
    if (eval > 1.5 && abs(d) < hybrid) d = fieldFast(p);
  }
  float slab = fldGround(p);
  float id = abs(d - slab) <= (FLD_E + 0.03) ? 0.0 : 1.0;
  return vec2(d, id);
}
bool mapShadowOn() { return eval < 0.5 || eval > 1.5; }
float mapShadow(vec3 p) {
  return brkSampleReady() > 0.5 ? brkSample(p, 0.0) : fieldFast(p);
}
bool sceneBounds(vec3 ro, vec3 rd, out float t0, out float t1) {
  return engineBoxClip(ro, rd, vec3(${f(lo[0])}, ${f(lo[1])}, ${f(lo[2])}), vec3(${f(hi[0])}, ${f(hi[1])}, ${f(hi[2])}), t0, t1);
}
void material(float id, vec3 pos, vec3 n, inout Mat m) {
  if (id < 0.5) {
    float g = 0.5 + 0.5 * sin(pos.x * 0.35 + pos.z * 0.22);
    m.albedo = mix(vec3(0.42, 0.40, 0.36), vec3(0.55, 0.50, 0.42), g);
    m.roughness = 0.92;
  } else {
    uint h = fldHashU(uint(int(floor(pos.x / FLD_SP)) + 80) * 374761393u ^ uint(int(floor(pos.z / FLD_SP)) + 80) * 668265263u);
    float u = float(h >> 8u) / 16777216.0;
    vec3 clay = vec3(0.58, 0.34, 0.22);
    vec3 stone = vec3(0.48, 0.50, 0.48);
    vec3 sand = vec3(0.70, 0.55, 0.34);
    m.albedo = mix(clay, mix(stone, sand, smoothstep(0.55, 0.8, u)), smoothstep(0.2, 0.45, u));
    m.roughness = mix(0.55, 0.82, u);
  }
  m.metal = 0.0;
  m.spec = 0.04;
}
void environment(inout Env e) {
  e.sunDir = normalize(vec3(0.42, 0.68, 0.32));
  e.sunColor = vec3(2.4, 2.15, 1.75);
  e.skyColor = vec3(0.38, 0.48, 0.62);
  e.bounceColor = vec3(0.22, 0.18, 0.14);
  e.fogColor = vec3(0.62, 0.66, 0.72);
  e.fogDensity = 0.012;
  e.fogHeight = 1.2;
  e.fogFalloff = 0.35;
  e.exposure = 1.05;
  e.shadowSoftness = 4.0;
  e.sunAngle = 0.004;
}
`;
  return {
    schema: 'implicit.js/0.1.0',
    name: 'Brick field',
    description: 'Sparse brick-map of a field of exact primitives. eval 0 bricks, 1 analytic, 2 hybrid.',
    units: 'm',
    params: {
      eval: { type: 'number', label: 'Field (0 brick, 1 analytic, 2 hybrid)', min: 0, max: 2, step: 1, default: 0 },
      hybrid: { type: 'number', label: 'Hybrid band (m)', min: 0, max: 1, step: 0.01, default: +hybrid0.toFixed(3) },
      lod: { type: 'number', label: 'LOD (1 on)', min: 0, max: 1, step: 1, default: 1 },
      lodScale: { type: 'number', label: 'LOD footprint scale', min: 1, max: 24, step: 0.5, default: 1 },
      mb: { type: 'number', label: 'VRAM budget MB (0 = all)', min: 0, max: 64, step: 0.5, default: 0 },
    },
    animations: {},
    bounds: [lo, hi],
    scene: {
      maxDist: 90,
      // Caps every engine quality preset (effective steps = min(preset, this)).
      // High moving is 240 on the engine's own budget; lower this if a measured High frame exceeds 16.6 ms.
      maxSteps: 240,
      shadowSteps: 64,
      relax: 1,
      shadowProxyStart: 0,
      aoRadius: 0.45,
      shadowBias: 0.002,
      exposure: 1.05,
      background: [0.55, 0.62, 0.72],
      clipToBounds: true,
      textures2d: tex.textures2d,
      textures3d: tex.textures3d,
    },
    glsl,
  };
}
