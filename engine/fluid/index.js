// engine/fluid: GPU particle fluid for SDF scenes. Solvers (MLS-MPM default, PBF baseline), SDF collision against the
// scene field, shallow-water heightfield with drains, thin film on surfaces, the renderer chunk and the machine-coolant
// preset. See docs/FLUID.md.
export { createFluid, FLUID_PRESETS } from './fluid.js';
export { attachFluid } from './attach.js';
export { FLUID_RENDER_GLSL, FLUID_FILM_DECL } from './render.glsl.js';
export { createCoolant, nozzleExit, COOLANT_FLUIDS } from './coolant.js';
