// engine/stepsdf: STEP-to-SDF runtime. Loads converted library entries (primitive lists + brick-grid
// SDF atlas), instances them per kinematic link (engine/kinematics), builds a per-link BVH over part
// bounds and raymarches everything in one fullscreen pass. No model data ships with the engine:
// entries come from a URL folder or a user-picked folder (source.js).
export { StepSdfScene, StepSdfScene as default } from './scene.js';
export { urlSource, filesLibrary, fetchIndex } from './source.js';
export { buildBVH } from './bvh.js';
export { makeDemo } from './demo.js';
export { TEX_W, fullscreenVertex, marchFragment, presentFragment } from './shader.js';
