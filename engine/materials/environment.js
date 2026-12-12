// Lighting environment as data: the engine's default Env (engineDefaultEnv() in material.glsl.js, mirrored here for
// tools / UI) and the per-model scene defaults that shape lighting (background, exposure, AO radius). Models override
// the Env in GLSL (void environment(inout Env e)) and the scene block in their module (scene: { ... }).
export const DEFAULT_ENV = Object.freeze({
  sunDir: [0.55, 0.75, 0.35],   // normalised in the shader
  sunColor: [3.0, 2.85, 2.6],
  skyColor: [0.10, 0.11, 0.13],
  bounceColor: [0.03, 0.028, 0.025],
  fogColor: [0.5, 0.55, 0.6],
  fogDensity: 0, fogHeight: 0, fogFalloff: 0.1,
  sunScatter: 0.5, exposure: 1 /* uExposure */, shadowSoftness: 12,
  grain: 0.035, vignette: 0.25, rim: 0.3,
  sunAngle: 0 /* <= 0: 0.5 / shadowSoftness */, fillDir: [-0.6, 0.3, 0.75], fillColor: [0, 0, 0],
});
