// engine/restir: ReSTIR direct lighting for many lights + SVGF-style denoiser (WebGL2 fragment passes, raymarched SDFs).
//   renderer.js        createRestirRenderer(canvas | gl, model, opts): G-buffer, reservoir passes, denoiser, TAA, display
//   lights.js          light objects -> packed light table + alias table (power-proportional selection)
//   presets.js         draft / high / ultra cost knobs, modes ('restir' | 'plain' | 'reference')
//   shader.js          program sources (scene model GLSL spliced between engine chunks and the passes below)
//   shaders/*.glsl.js  common (G-buffer decode, light samples, shadow ray), gbuffer, reservoir (RIS + temporal, spatial +
//                      shading), denoise (temporal accumulation, a-trous, compose)
//   bench.mjs, render.mjs, tools/   GPU benchmark, stills + video, FLIP / SSIM metrics and the quality comparison
// Docs: docs/RESTIR.md. Demo: engine/examples/manylights.
export { createRestirRenderer } from './renderer.js';
export { createLightTable, buildAliasTable, aliasPick, lightPower, LIGHT_TYPES } from './lights.js';
export { RESTIR_PRESETS, RESTIR_QUALITIES, RESTIR_MODES, resolveRestirSettings, normalizeRestirQuality } from './presets.js';
export { buildRestirSceneFragment, detectRestirFeatures } from './shader.js';
