// Fluid smoke-test page (driven by fluid.test.mjs): runs the solver without the renderer and exposes
// window.__fluidTest(opts) -> stats after stepping. Collider: the coolant demo machine, or a plain box floor.
import { createFluid } from '../fluid.js';
import { MACHINE_UNIFORMS, MACHINE_SDF_GLSL } from '../../examples/coolant/machine.glsl.js';

const gl = document.getElementById('c').getContext('webgl2', { antialias: false });
const BOX = { glsl: 'float boxSdf(vec3 p) { return min(p.y - 0.03, length(p - vec3(0.0, 0.08, 0.0)) - 0.04); }', uniforms: {}, sdf: 'boxSdf' };
const MACHINE = { glsl: MACHINE_SDF_GLSL, uniforms: MACHINE_UNIFORMS, sdf: 'mcSdf', sdfStatic: 'mcSdfStatic', velocity: 'mcVel' };

window.__fluidTest = ({ solver = 'mpm', quality = 'draft', frames = 30, collider = 'box', emit = true, stopAt = Infinity, every = 0 } = {}) => {
  const t0 = performance.now();
  const fluid = createFluid(gl, { bounds: [[-0.32, 0, -0.24], [0.32, 0.48, 0.24]], solver, quality, collider: collider === 'machine' ? MACHINE : BOX });
  if (collider === 'machine') fluid.setColliderUniforms({ mcHead: [0, 0.4, 0, 0], mcHeadVel: [0, 0, 0, 0] });
  fluid.setDrains([{ pos: [0.26, 0.016, 0.17], radius: 0.03 }]);
  const jet = [{ pos: [-0.1, 0.36, 0.05], dir: [0.5, -1, -0.2], speed: 1.8, radius: 0.008, rate: 4000, spread: 0.04 }];
  const series = [];
  const compileMs = performance.now() - t0;
  const t1 = performance.now();
  for (let f = 0; f < frames; f++) {
    fluid.setEmitters(emit && f < stopAt ? jet : []);
    fluid.step();
    if (every && (f + 1) % every === 0) series.push({ f: f + 1, ...fluid.readStats() });
  }
  const stats = fluid.readStats();
  const err = gl.getError();
  const out = { info: fluid.info, stats, series, glError: err, compileMs, stepMs: (performance.now() - t1) / frames };
  fluid.dispose();
  return out;
};
window.__ready = true;
