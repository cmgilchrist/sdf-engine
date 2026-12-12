// Coolant demo scene model: the generic benchtop mill (./machine.glsl.js) + the liquid of engine/fluid shaded by
// engine/water. The machine field is the renderer's map() AND the particle collider (same GLSL text).
import { MACHINE_UNIFORMS, MACHINE_SDF_GLSL, MACHINE_MATERIAL_GLSL } from './machine.glsl.js';
import { WATER_GLSL, waterDefines } from '../../water/index.js';
import { FLUID_RENDER_GLSL, FLUID_FILM_DECL } from '../../fluid/render.glsl.js';

// what engine/fluid needs to collide with the scene
export const COLLIDER = { glsl: MACHINE_SDF_GLSL, uniforms: MACHINE_UNIFORMS, sdf: 'mcSdf', sdfStatic: 'mcSdfStatic', velocity: 'mcVel' };

export default {
  schema: 'implicit.js/0.1.0',
  name: 'Coolant',
  description: 'A generic benchtop mill under flood and through-spindle coolant: GPU particle fluid, shallow-water pooling and thin-film sheeting, all raymarched.',
  units: 'm',
  params: {},
  animations: {},
  bounds: [[-0.33, -0.005, -0.25], [0.33, 0.49, 0.25]],
  scene: { maxDist: 6, maxSteps: 200, shadowSteps: 48, exposure: 1.0, background: [0.02, 0.022, 0.026], uniforms: MACHINE_UNIFORMS,
    aoRadius: 0.05, shadowBias: 0.002, relax: 1.25 },
  glsl: /* glsl */ `
${MACHINE_SDF_GLSL}
${MACHINE_MATERIAL_GLSL}
${FLUID_FILM_DECL}
vec2 map(vec3 p) { return mcMap(p); }
void material(float id, vec3 p, vec3 n, inout Mat m) { mcMaterial(id, p, n, m); fluidFilmMaterial(p, n, m); }
void environment(inout Env e) { mcEnvironment(e); }
vec3 sky(vec3 rd) { return mcSky(rd); }
${waterDefines()}
${WATER_GLSL}
${FLUID_RENDER_GLSL}
vec4 atmosphere(vec3 ro, vec3 rd, float tHit, Env e) { return fluidAtmosphere(ro, rd, tHit, e); }
// shadow / AO rays also see the particle liquid (jets and splashes cast soft shadows)
float mapShadow(vec3 p) { return min(mcSdf(p), fluidShadowDist(p)); }
`,
};
