// engine/render: the GPU SDF raymarching renderer (WebGL2 through three.js; everything stays raymarched).
//   renderer.js      createSceneRenderer(THREE, webglRenderer, model, opts): progressive accumulation, adaptive internal
//                    scale while moving, TAA, display; renderShot() for fixed-spp offline frames
//   shader.js        scene-model normalisation + shader variant builder (one program per quality preset, #defines)
//   shaders/*.glsl.js  pipeline chunks: prelude, march (primary), ao, shadow, shading, hybrid (draft/high), pathtrace
//                    (ultra), main, taa (resolve), display (upscale + tonemap)
//   presets.js       quality presets as data (draft / high / ultra)
//   textures.js      baked 3D distance textures + 2D textures (dirty-row uploads)
//   gpu.js           GPU info, timer queries (per-pass timing: opts.passTimers -> sr.passMs)
//   worldperf.glsl.js  world-layer per-ray terrain march helpers
export { createSceneRenderer, createSceneRenderer as createRenderer } from './renderer.js';
export * from './shader.js';
export * from './gpu.js';
export { createSceneTextures } from './textures.js';
export { WORLDPERF_HELPERS, worldPerfGlsl } from './worldperf.glsl.js';
