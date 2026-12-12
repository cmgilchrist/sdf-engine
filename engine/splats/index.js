// Gaussian-splat backdrop for the SDF engine. Scenes configure a cloud, a transform and a preset;
// nothing in here names a particular scene.
export {
  parsePly, parseSplat, parseGaussian, loadGaussian, writeSplat, decimate, fitCount, SH_C0,
} from './format.js';
export { syntheticRoom, ROOM } from './synthetic.js';
export { makeTransform, fitGround, transformPoint } from './transform.js';
export { projectSplat, splatInFront, rayDistance } from './project.js';
export { evalSh, shDegreeFromRest, shCoeffsFor, shDcColor, SH_C1, SH_C2, SH_C3 } from './sh.js';
export { createSorter, bitonicSort } from './sort.js';
export { packData, packSh, baseColor, TEX_W } from './pack.js';
export { SPLAT_PRESETS, splatPreset } from './presets.js';
export { createSplatCompositor } from './composite.js';
export { createGpuSorter } from './gpu-sort.js';
