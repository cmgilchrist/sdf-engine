// engine/water: generic liquid shading (Fresnel, raymarched reflection / refraction against the scene SDF,
// Beer-Lambert absorption, scattering incl. the milky emulsion mode, foam mask). See water.glsl.js.
export { WATER_GLSL, waterDefines } from './water.glsl.js';

// Reference parameter sets (the Water struct fields; lengths in metres). `phase` = scattering anisotropy g: the scene
// behind the liquid fades with absorption + scattering * (1 - phase).
export const WATER_PRESETS = Object.freeze({
  water: Object.freeze({ ior: 1.333, absorption: [0.45, 0.09, 0.06], scattering: 0.2, phase: 0, albedo: [0.9, 0.95, 1.0], roughness: 0.03, foamColor: [0.95, 0.97, 1.0], foam: 1 }),
  emulsion: Object.freeze({ ior: 1.34, absorption: [4, 2, 1.5], scattering: 260, phase: 0.75, albedo: [0.86, 0.92, 0.97], roughness: 0.025, foamColor: [0.95, 0.97, 0.98], foam: 0.2 }),
  oil: Object.freeze({ ior: 1.47, absorption: [8, 30, 110], scattering: 0.5, phase: 0, albedo: [1.0, 0.9, 0.6], roughness: 0.02, foamColor: [0.95, 0.9, 0.75], foam: 0.15 }),
});
