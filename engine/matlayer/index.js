// engine/matlayer: generic material layer for SDF surfaces (opt-in; scenes that do not use it are untouched).
//   layer.js         createMaterialLayer(): assign / displace / decal / frame, apply(model) -> wrapped model, load()
//   nodes.js         node-style material API compiled to GLSL: inputs, math, noise, wear masks, surface / pbr / blend
//   noise.glsl.js    3D value / gradient / simplex noise, fBm, ridged, Worley (F1, F2, F2-F1, border distance)
//   surface.glsl.js  triplanar PBR sampling (texture arrays, whiteout normals, ray-differential LOD), curvature, decals
//   displace.js      bounded micro-displacement patterns with Lipschitz constants (cast, knurl, weld, grooves, custom)
//   decals.js        procedural decal images (2D SDF painter + stroke font)
//   textures.js      browser loader: PBR sets and decals -> mip-mapped, anisotropic texture arrays
//   assets/          six CC0 PBR sets (Poly Haven, see assets/README.md and the repository NOTICE)
// Typical use:  import * as M from '../../matlayer/index.js';   (docs/MATERIALS.md)
export * from './nodes.js';
export { createMaterialLayer, QUALITY_KNOBS, decalRows, rigidInverseRows } from './layer.js';
export * as displace from './displace.js';
export { DECAL_DESIGNS, makeDecalImage, createPainter, sd as decalSdf } from './decals.js';
export { SETS } from './assets/sets.js';
export { ML_NOISE_GLSL, ML_VALUE_LIP } from './noise.glsl.js';
export { ML_STRUCTS_GLSL, ML_TRIPLANAR_GLSL, ML_WEAR_GLSL, ML_DECAL_GLSL, ML_DISPLACE_GLSL } from './surface.glsl.js';
