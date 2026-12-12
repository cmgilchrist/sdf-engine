// Dry machine scene model: the generic benchtop mill of ./machine.glsl.js alone (no coolant).
import { MACHINE_UNIFORMS, MACHINE_SDF_GLSL, MACHINE_MATERIAL_GLSL } from './machine.glsl.js';

export default {
  schema: 'implicit.js/0.1.0',
  name: 'Benchtop mill (dry)',
  description: 'A generic benchtop mill built from SDF primitives: enclosure, chip trough, T-slot table, vise, workpiece and a moving spindle head.',
  units: 'm',
  params: {},
  animations: {},
  bounds: [[-0.33, -0.005, -0.25], [0.33, 0.49, 0.25]],
  scene: { maxDist: 6, maxSteps: 200, shadowSteps: 48, exposure: 1.0, background: [0.02, 0.022, 0.026], uniforms: MACHINE_UNIFORMS,
    aoRadius: 0.05, shadowBias: 0.002, relax: 1.25 },
  glsl: /* glsl */ `
${MACHINE_SDF_GLSL}
${MACHINE_MATERIAL_GLSL}
vec2 map(vec3 p) { return mcMap(p); }
void material(float id, vec3 p, vec3 n, inout Mat m) { mcMaterial(id, p, n, m); }
void environment(inout Env e) { mcEnvironment(e); }
vec3 sky(vec3 rd) { return mcSky(rd); }
`,
};
