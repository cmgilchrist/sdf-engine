// engine/fluid: GPU particle fluid for SDF scenes. Solvers (MLS-MPM default, PBF baseline), SDF collision against the
// scene field, shallow-water heightfield with drains, thin film on surfaces, the renderer chunk and the machine-coolant
// preset. See docs/FLUID.md.
export { createFluid, FLUID_PRESETS } from './fluid.js';
export { attachFluid } from './attach.js';
export { FLUID_RENDER_GLSL, FLUID_FILM_DECL } from './render.glsl.js';
export { createCoolant, nozzleExit, COOLANT_FLUIDS } from './coolant.js';

// Feature detection. The simulation runs as WebGL2 GPGPU in the renderer's context (see docs/FLUID.md for why WebGPU
// compute is not used yet); `webgpu` only reports that the browser exposes it.
export function fluidSupport(gl) {
  const colorFloat = !!gl?.getExtension('EXT_color_buffer_float');
  const floatBlend = !!gl?.getExtension('EXT_float_blend');
  const drawBuffers = gl ? gl.getParameter(gl.MAX_DRAW_BUFFERS) : 0;
  const webgl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
  return {
    backend: webgl2 && colorFloat ? 'webgl2' : null,
    mpm: webgl2 && colorFloat && drawBuffers >= 5,           // MLS-MPM: 5 particle attachments
    pbf: webgl2 && colorFloat && floatBlend,                 // PBF: MAX-blended index grid in 32-bit floats
    scatter: floatBlend ? 'rgba32f' : 'rgba16f',             // precision of the additive scatter targets
    webgpu: typeof navigator !== 'undefined' && !!navigator.gpu,
  };
}
