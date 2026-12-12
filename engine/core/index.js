// engine/core public API: the SDF math kit (GLSL chunks) + its JS mirror (CPU eval / tests).
// GLSL chunk order: SDFKIT_CORE -> SDFKIT_BOUNDS -> SDFKIT_DEFORM -> SDFKIT_PATTERN -> SDFKIT_SPLINE (SDFKIT_GLSL = all),
// then optional KIT_REPEAT_GLSL (repetition + LOD) and KIT_LIPSCHITZ_GLSL (tracked ops); NOISE_GLSL is independent.
export { SDFKIT_CORE, SDFKIT_BOUNDS, SDFKIT_DEFORM, SDFKIT_PATTERN, SDFKIT_SPLINE, SDFKIT_GLSL, kitSplinePack, kitSplineGLSL } from './sdfkit.glsl.js';
export { NOISE_GLSL } from './noise.glsl.js';
export { KIT_REPEAT_GLSL } from './repeat.glsl.js';
export { KIT_LIPSCHITZ_GLSL } from './lipschitz.glsl.js';
export * as sdf from './sdf.js';
export * as field from './field.js';
