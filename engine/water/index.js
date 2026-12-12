// engine/water: generic liquid shading (Fresnel, raymarched reflection / refraction against the scene SDF,
// Beer-Lambert absorption, scattering incl. the milky emulsion mode, foam mask). See water.glsl.js.
export { WATER_GLSL, waterDefines } from './water.glsl.js';

// Reference parameter sets (the Water struct fields; lengths in metres).
export const WATER_PRESETS = Object.freeze({
  water: Object.freeze({ ior: 1.333, absorption: [0.45, 0.09, 0.06], scattering: 0.2, albedo: [0.9, 0.95, 1.0], roughness: 0.03, foamColor: [0.95, 0.97, 1.0], foam: 1 }),
  emulsion: Object.freeze({ ior: 1.34, absorption: [3, 1.5, 2], scattering: 260, albedo: [0.93, 0.96, 0.94], roughness: 0.06, foamColor: [0.97, 0.98, 0.97], foam: 0.6 }),
  oil: Object.freeze({ ior: 1.47, absorption: [4, 9, 30], scattering: 2, albedo: [1.0, 0.9, 0.6], roughness: 0.03, foamColor: [0.95, 0.9, 0.75], foam: 0.25 }),
});
