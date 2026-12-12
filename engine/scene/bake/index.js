// Copyright (c) 2026 Colin M. Gilchrist, MIT (see /LICENSE).
// engine/scene/bake: baked distance textures (R16F 3D grids of a static GLSL distance function), browser-safe parts.
// The node baker is bake.node.mjs (not re-exported here: it imports node / playwright modules).
export { toHalf, fromHalf, packHalf, unpackHalf } from './half.js';
export { bakedFieldGLSL, bakedTextureEntry, sampleBakedJS } from './bake.glsl.js';
