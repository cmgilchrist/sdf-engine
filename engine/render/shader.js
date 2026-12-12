// Shader variant builder for scene models (implicit.js/0.1.0 + scene extension; moved here from the vendored
// vendor/implicitjs/src/lib/scene/sceneShader.js). Builds the GLSL ES 3.00 programs (THREE.RawShaderMaterial + GLSL3):
//   accumulation pass: sphere-traced SDF scene -> linear HDR, blended into a half-float ping-pong target
//     (assembled from engine/render/shaders/* + engine/materials/* chunks; one variant per quality preset via #defines)
//   TAA resolve pass:  SCENE_TAA_FRAGMENT (shaders/taa.glsl.js)
//   display pass:      tonemap (engine/materials/tonemap.glsl.js) + gamma 2.2 + film grain + dithering -> canvas
// Quality (ENGINE_QUALITY define): 0 draft, 1 high (hybrid: stochastic sun-disc shadows + ray-traced ambient while
// accumulating, analytic soft shadows + tap AO while moving), 2 ultra (path traced: NEE sun disc, GGX/Lambert bounces,
// Russian roulette, environment radiance on escape).
// Techniques after Inigo Quilez (iquilezles.org): sphere tracing (+ over-relaxation, Keinert et al. 2014),
// footprint-scaled epsilon and tetrahedral normals, improved soft shadows (2018), 5-tap AO, better (height) fog,
// analytic-derivative value noise / fbm, polynomial smin.
import { implicitGlslLibrary, implicitCadUniformDeclarations, normalizeImplicitCadGlslFloatLiterals } from "../vendor/implicitjs/src/lib/implicitCad/render.js";
import { uniformsFromParams } from "../vendor/implicitjs/src/lib/implicitCad/model.js";
import { normalizeParameterDefinitions, normalizeParameterAnimations, normalizeParameterValues, parameterMapForDefinitions } from "../vendor/implicitjs/src/common/parameters.js";
import { MATERIAL_STRUCTS_GLSL, ENVIRONMENT_GLSL, BRDF_GLSL, MATERIAL_GLSL } from "../materials/material.glsl.js";
import { TONEMAP_GLSL } from "../materials/tonemap.glsl.js";
import { VERTEX_SHADER, ENGINE_UNIFORMS_GLSL, ENGINE_NOISE_GLSL, ENGINE_GLOBALS_GLSL } from "./shaders/prelude.glsl.js";
import { PIPELINE_HEADER_GLSL, MARCH_GLSL } from "./shaders/march.glsl.js";
import { AO_TAPS_GLSL, AO_RAY_GLSL } from "./shaders/ao.glsl.js";
import { SHADOW_GLSL } from "./shaders/shadow.glsl.js";
import { SHADING_HELPERS_GLSL, HIT_STATE_GLSL } from "./shaders/shading.glsl.js";
import { HYBRID_GLSL } from "./shaders/hybrid.glsl.js";
import { PATHTRACE_GLSL } from "./shaders/pathtrace.glsl.js";
import { MAIN_GLSL } from "./shaders/main.glsl.js";
import { TAA_FRAGMENT } from "./shaders/taa.glsl.js";
import { DISPLAY_HEAD_GLSL, DISPLAY_MAIN_GLSL } from "./shaders/display.glsl.js";
export { SCENE_QUALITY_PRESETS, QUALITY_PRESETS, QUALITIES, normalizeSceneQuality, normalizeQuality } from "./presets.js";

export const SCENE_DEFAULTS = Object.freeze({
  maxDist: 200,
  maxSteps: 192,
  shadowSteps: 64,
  exposure: 1,
  background: [0.02, 0.022, 0.026],
  aoRadius: 0.3,       // metres, largest AO tap distance
  shadowBias: 0.05,    // metres, shadow rays ignore occluders closer than this (detail-skipping models)
  shadowProxyStart: 0, // metres along shadow / AO rays before the model's mapShadow() proxy replaces map()
  clipToBounds: true,  // without sceneBounds(): clip primary/shadow rays to model.bounds box
  floatLiterals: false // true: run implicit.js int->float literal normalization over model GLSL
});

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

function normalizeBounds(b) {
  if (Array.isArray(b) && b.length === 2 && Array.isArray(b[0])) return { min: b[0].map(Number), max: b[1].map(Number) };
  if (b && Array.isArray(b.min) && Array.isArray(b.max)) return { min: b.min.map(Number), max: b.max.map(Number) };
  return null;
}

// Normalize a scene model module (implicit.js/0.1.0 + scene extension) without the CAD auto-bounds / sdf() path.
export function normalizeSceneModel(moduleValue) {
  const model = moduleValue?.default ?? moduleValue ?? {};
  const parameters = normalizeParameterDefinitions(model.params ?? model.parameters ?? {});
  const definition = {
    parameters,
    parameterMap: parameterMapForDefinitions(parameters),
    animations: normalizeParameterAnimations(model.animations ?? {}),
  };
  definition.defaultParameterValues = normalizeParameterValues(definition, {});
  const glslRaw = typeof model.glsl === "function" ? model.glsl({ params: definition.defaultParameterValues }) : (model.glsl ?? model.glslSource ?? "");
  const scene = { ...SCENE_DEFAULTS, ...(model.scene || {}) };
  if (model.scene?.aoRadius == null && Number.isFinite(+model.scene?.aoScale)) scene.aoRadius = +model.scene.aoScale;   // alias
  return {
    raw: model,
    name: String(model.name || "scene"),
    definition,
    bounds: normalizeBounds(model.bounds),
    scene,
    glsl: scene.floatLiterals ? normalizeImplicitCadGlslFloatLiterals(String(glslRaw)) : String(glslRaw),
  };
}

export function detectSceneFeatures(glsl) {
  const s = stripComments(glsl);
  return {
    hasSky: /\bvec3\s+sky\s*\(\s*vec3\s+\w+\s*\)/.test(s),
    hasAtmosphere: /\bvec4\s+atmosphere\s*\(/.test(s),
    hasEnv: /\bvoid\s+environment\s*\(\s*inout\s+Env\s+\w+\s*\)/.test(s),
    hasBounds: /\bbool\s+sceneBounds\s*\(/.test(s),
    hasMap: /\bvec2\s+map\s*\(\s*vec3\s+\w+\s*\)/.test(s),
    hasMaterial: /\bvoid\s+material\s*\(/.test(s),
    hasMapShadow: /\bfloat\s+mapShadow\s*\(\s*vec3/.test(s),
    hasMapShadowOn: /\bbool\s+mapShadowOn\s*\(\s*\)/.test(s),
    hasSceneRay: /\bvoid\s+sceneRay\s*\(/.test(s),
    hasShadowEnd: /\bfloat\s+sceneShadowEnd\s*\(\s*float/.test(s),
  };
}

// every chunk is a template literal that starts on a new line ("\n" + text); cat() joins chunks into one block
const cat = (...parts) => "\n" + parts.map((p) => p.slice(1)).join("");
export const SCENE_VERTEX_SHADER = VERTEX_SHADER;

// ---------------------------------------------------------------- engine GLSL blocks (order is part of the program)
const ENGINE_UNIFORMS = ENGINE_UNIFORMS_GLSL;
const ENGINE_NOISE = ENGINE_NOISE_GLSL;
const ENGINE_STRUCTS = cat(MATERIAL_STRUCTS_GLSL, ENGINE_GLOBALS_GLSL);
// pipeline: header -> environment -> primary march -> AO taps -> shadows -> shading helpers -> BRDF -> hit state ->
// material / fog -> AO ray -> hybrid (draft/high) | path tracer (ultra) -> main
const enginePipeline = (hybrid) => cat(PIPELINE_HEADER_GLSL, ENVIRONMENT_GLSL, MARCH_GLSL, AO_TAPS_GLSL, SHADOW_GLSL, SHADING_HELPERS_GLSL,
  BRDF_GLSL, HIT_STATE_GLSL, MATERIAL_GLSL, AO_RAY_GLSL,
  "\n#if ENGINE_QUALITY != 2\n", hybrid, "\n#else\n", PATHTRACE_GLSL, "\n#endif\n", MAIN_GLSL);
const ENGINE_PIPELINE = enginePipeline(HYBRID_GLSL);
// Optional model hook `float sceneShadowEnd(float ang)` (draft / high; the path tracer does not use it): called once per
// shadow ray, after sceneRay(). It returns a t along that ray past which every sample would give the soft-shadow
// estimator a clearance angle >= ang (1e20: unknown). The engine passes the angle below which a sample can still change
// the ray's visibility (two-sided penumbra: the disc's angular radius w + c; one-sided: 1 / k) and ends the ray once its
// next sample lies past that t: the samples left out could not have lowered min(angle) under the clamp, so the visibility
// is the one the full walk to the scene box returns. Models without the hook get the program text unchanged (the hook's
// three statements are spliced in here, not #ifdef'd in the shader source).
const splice = (src, from, to) => { if (!src.includes(from)) throw new Error("sceneShadowEnd: anchor not found"); return src.replace(from, to); };
const HYBRID_SHADOW_END_GLSL = [
  ["  bool rayNew = true, proxyOn = true;\n", "  bool rayNew = true, proxyOn = true;\n  float shEnd = 1e20;\n"],
  ["      rayNew = false;\n", "      if (rayNew && rayKind == 2) shEnd = sceneShadowEnd(sh.w > 0.0 ? sh.w + sh.c : 1.0 / sh.k);\n      rayNew = false;\n"],
  ["        float vis = engineShadowStep(sh, h.x);\n", "        float vis = engineShadowStep(sh, h.x);\n        if (vis < 0.0 && sh.t > shEnd) vis = engineShadowVis(sh);\n"],
].reduce((src, [from, to]) => splice(src, from, to), HYBRID_GLSL);
const ENGINE_PIPELINE_SHADOW_END = enginePipeline(HYBRID_SHADOW_END_GLSL);

export const SCENE_TAA_FRAGMENT = TAA_FRAGMENT;
export const SCENE_DISPLAY_FRAGMENT = cat(DISPLAY_HEAD_GLSL, TONEMAP_GLSL, DISPLAY_MAIN_GLSL);

// Extra model uniforms: scene.uniforms = { name: { type: 'float'|'int'|'vec2'|'vec3'|'vec4', count?: N } }.
// Declared after the param uniforms, before the model GLSL; default value zero; set with sr.setUniform(name, value).
export const SCENE_UNIFORM_SIZES = Object.freeze({ float: 1, int: 1, vec2: 2, vec3: 3, vec4: 4 });
export function normalizeSceneUniforms(u) {
  const out = {};
  for (const [name, d] of Object.entries(u || {})) {
    if (!/^[A-Za-z_]\w*$/.test(name)) throw new Error(`scene.uniforms: bad name "${name}"`);
    const type = String(d?.type || "float");
    if (!(type in SCENE_UNIFORM_SIZES)) throw new Error(`scene.uniforms.${name}: unsupported type "${type}"`);
    const count = d?.count != null ? Math.max(1, Math.floor(+d.count)) : 0;   // 0 = not an array
    out[name] = { type, count };
  }
  return out;
}
export function sceneExtraUniformDeclarations(u) {
  return Object.entries(normalizeSceneUniforms(u)).map(([k, d]) => `uniform ${d.type} ${k}${d.count ? `[${d.count}]` : ""};`).join("\n");
}

// Baked 3D textures: scene.textures3d = { name: { file (URL relative to the model module; needs opts.baseUrl /
// model.baseUrl) | url (absolute) | data (typed array), size: [nx, ny, nz], format: 'r16f' | 'r32f', filter: 'linear' |
// 'nearest', wrap: 'clamp' } }; x fastest, then y, then z. Declared as `uniform highp sampler3D <name>; uniform float
// <name>Ready;` with `#define ENGINE_TEX3D 1` (models guard their use with #ifdef ENGINE_TEX3D and test <name>Ready).
export function normalizeSceneTextures3d(t) {
  const out = {};
  for (const [name, d] of Object.entries(t || {})) {
    if (!/^[A-Za-z_]\w*$/.test(name)) throw new Error(`scene.textures3d: bad name "${name}"`);
    const size = Array.isArray(d?.size) ? d.size.map((x) => Math.max(1, Math.floor(+x))) : null;
    if (!size || size.length !== 3 || size.some((x) => !Number.isFinite(x))) throw new Error(`scene.textures3d.${name}: size must be [nx, ny, nz]`);
    const format = String(d.format || "r16f").toLowerCase();
    if (format !== "r16f" && format !== "r32f") throw new Error(`scene.textures3d.${name}: unsupported format "${format}"`);
    out[name] = { file: d.file ?? null, url: d.url ?? null, data: d.data ?? null, size, format,
      filter: String(d.filter || "linear").toLowerCase() === "nearest" ? "nearest" : "linear", wrap: "clamp" };
  }
  return out;
}

// 2D textures (e.g. dynamic heightfields): scene.textures2d = { name: { file | url | data, size: [nx, nz], format: 'r16f'
// (Uint16Array half floats) | 'r32f' (Float32Array) | 'rgba8' (Uint8Array, 4 per texel), filter: 'linear' | 'nearest',
// wrap: 'clamp' | 'repeat' } }; row-major, x fastest. Declared as `uniform highp sampler2D <name>; uniform float
// <name>Ready;` with `#define ENGINE_TEX2D 1`. sr.setTexture(name, data, { rows: [y0, y1] }) re-uploads rows y0..y1-1 only.
export function normalizeSceneTextures2d(t) {
  const out = {};
  for (const [name, d] of Object.entries(t || {})) {
    if (!/^[A-Za-z_]\w*$/.test(name)) throw new Error(`scene.textures2d: bad name "${name}"`);
    const size = Array.isArray(d?.size) ? d.size.map((x) => Math.max(1, Math.floor(+x))) : null;
    if (!size || size.length !== 2 || size.some((x) => !Number.isFinite(x))) throw new Error(`scene.textures2d.${name}: size must be [nx, nz]`);
    const format = String(d.format || "r16f").toLowerCase();
    if (format !== "r16f" && format !== "r32f" && format !== "rgba8") throw new Error(`scene.textures2d.${name}: unsupported format "${format}"`);
    out[name] = { file: d.file ?? null, url: d.url ?? null, data: d.data ?? null, size, format,
      filter: String(d.filter || "linear").toLowerCase() === "nearest" ? "nearest" : "linear",
      wrap: String(d.wrap || "clamp").toLowerCase() === "repeat" ? "repeat" : "clamp" };
  }
  return out;
}

// Build the accumulation fragment shader for a normalized scene model (normalizeSceneModel()).
export function buildSceneFragmentShader(sceneModel, { defines = {} } = {}) {
  const features = detectSceneFeatures(sceneModel.glsl);
  if (!features.hasMap) throw new Error(`scene model "${sceneModel.name}": GLSL must define vec2 map(vec3 p)`);
  const paramUniforms = uniformsFromParams(sceneModel.definition.parameters, sceneModel.definition.defaultParameterValues);
  const defs = { ...defines };
  if (features.hasSky) defs.HAS_SKY = 1;
  if (features.hasEnv) defs.HAS_ENV = 1;
  if (features.hasBounds) defs.HAS_BOUNDS = 1;
  if (features.hasAtmosphere) defs.HAS_ATMOS = 1;
  if (features.hasMapShadow) { defs.HAS_MAP_SHADOW = 1; defs.ENGINE_SHADOW_PROXY = 2; }   // 2: proxy used for shadow / AO rays past uShadowProxyStart only
  if (features.hasMapShadow && features.hasMapShadowOn) defs.HAS_MAP_SHADOW_ON = 1;
  if (features.hasSceneRay) defs.HAS_SCENE_RAY = 1;
  if (globalThis.__ENGINE_COUNT) defs.ENGINE_COUNT = 1;   // debug map()-eval counter (off unless a page sets it)
  const tex3d = normalizeSceneTextures3d(sceneModel.scene.textures3d);
  if (Object.keys(tex3d).length) defs.ENGINE_TEX3D = 1;
  const tex2d = normalizeSceneTextures2d(sceneModel.scene.textures2d);
  if (Object.keys(tex2d).length) defs.ENGINE_TEX2D = 1;
  const defineBlock = Object.entries(defs).map(([k, v]) => `#define ${k} ${v}`).join("\n");
  const materialStub = features.hasMaterial ? "" : "void material(float id, vec3 p, vec3 n, inout Mat m) {}\n";
  const source = [
    "precision highp float;",
    "precision highp int;",
    "precision highp sampler2D;",
    "precision highp sampler3D;",
    defineBlock,
    ENGINE_UNIFORMS,
    "// ---- model params",
    implicitCadUniformDeclarations(paramUniforms),
    "// ---- model extra uniforms (scene.uniforms)",
    sceneExtraUniformDeclarations(sceneModel.scene.uniforms),
    "// ---- baked 3D textures (scene.textures3d): <name>Ready is 0 until the upload finished",
    Object.keys(tex3d).map((k) => `uniform highp sampler3D ${k}; uniform float ${k}Ready;`).join("\n"),
    "// ---- 2D textures (scene.textures2d): <name>Ready is 0 until the first upload",
    Object.keys(tex2d).map((k) => `uniform highp sampler2D ${k}; uniform float ${k}Ready;`).join("\n"),
    "// ---- implicit.js GLSL library",
    implicitGlslLibrary(),
    ENGINE_NOISE,
    ENGINE_STRUCTS,
    "// ================================================================ model GLSL",
    sceneModel.glsl,
    materialStub,
    features.hasShadowEnd ? ENGINE_PIPELINE_SHADOW_END : ENGINE_PIPELINE,
  ].join("\n");
  return { source, features, paramUniforms };
}
