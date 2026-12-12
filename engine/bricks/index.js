// Sparse brick-map SDF storage.
// A coarse grid of occupied bricks (8^3 voxels plus a 1-voxel apron) holds a quantized narrow-band
// distance. Empty space returns a Lipschitz lower bound so a sphere tracer can skip it. The field
// stays a distance: trilinear inside a brick, apron samples so borders and gradients agree, LOD by
// ray-cone footprint, LRU residency under a byte budget. See README.md and docs/BRICKS.md.
export { BRICK_INTERP, interpError, quantDown, dequant, quantLevels, sdBox } from './quant.js';
export { bakeBrickMap, applyBudget, touchBrick, readAtlasCode, packGpu } from './bake.js';
export { sampleBrick, sampleLevel, levelForFootprint, trilinear } from './sample.js';
export { brickSampleGLSL, brickTextures } from './glsl.js';
export { createGpuField, bakeBrickMapGPU, checkGpuField } from './gpu.js';
export { compareMaps } from './compare.js';
export { probeBrickMap, imageDiff } from './probe.js';
