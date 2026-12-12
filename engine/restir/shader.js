// Program sources of the ReSTIR direct-lighting pipeline. Scene passes (G-buffer, RIS + temporal reuse, spatial reuse +
// shading) splice the scene model's GLSL (map(), material(), environment(), optional hooks) between the engine's own
// chunks exactly like engine/render/shader.js does for the accumulation program, then add this module's chunks instead
// of the hybrid / path-trace pipeline. Denoiser, compose, TAA resolve and display passes are scene-independent; the TAA
// resolve and the display pass are the engine's own (engine/render/shaders), used unchanged.
import { implicitGlslLibrary, implicitCadUniformDeclarations } from '../vendor/implicitjs/src/lib/implicitCad/render.js';
import { uniformsFromParams } from '../vendor/implicitjs/src/lib/implicitCad/model.js';
import { MATERIAL_STRUCTS_GLSL, ENVIRONMENT_GLSL, BRDF_GLSL, MATERIAL_GLSL } from '../materials/material.glsl.js';
import { VERTEX_SHADER, ENGINE_UNIFORMS_GLSL, ENGINE_NOISE_GLSL, ENGINE_GLOBALS_GLSL } from '../render/shaders/prelude.glsl.js';
import { PIPELINE_HEADER_GLSL, MARCH_GLSL } from '../render/shaders/march.glsl.js';
import { AO_TAPS_GLSL } from '../render/shaders/ao.glsl.js';
import { SHADOW_GLSL } from '../render/shaders/shadow.glsl.js';
import { SHADING_HELPERS_GLSL, HIT_STATE_GLSL } from '../render/shaders/shading.glsl.js';
import { detectSceneFeatures, sceneExtraUniformDeclarations, SCENE_TAA_FRAGMENT, SCENE_DISPLAY_FRAGMENT } from '../render/shader.js';
import { RESTIR_UTIL_GLSL, RESTIR_LIGHTS_GLSL } from './shaders/common.glsl.js';
import { GBUFFER_GLSL } from './shaders/gbuffer.glsl.js';
import { RIS_GLSL, SPATIAL_GLSL, RESOLVE_GLSL } from './shaders/reservoir.glsl.js';
import { TEMPORAL_FRAGMENT, ATROUS_FRAGMENT, COMPOSE_FRAGMENT } from './shaders/denoise.glsl.js';
import { BLOOM_DOWN_FRAGMENT, BLOOM_BLUR_FRAGMENT, BLOOM_ADD_FRAGMENT } from './shaders/bloom.glsl.js';

const VERSION = '#version 300 es\n';
export const RESTIR_VERTEX_SHADER = VERSION + VERTEX_SHADER;

function stripComments(src) { return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, ''); }

// Features of a scene model's GLSL: the engine's optional hooks plus this module's restirPrevPos().
export function detectRestirFeatures(glsl) {
  return { ...detectSceneFeatures(glsl), hasMotion: /\bvec3\s+restirPrevPos\s*\(/.test(stripComments(glsl)) };
}

// Everything up to and including the engine chunks the reservoir passes build on (same order as the engine's
// accumulation program: uniforms, params, library, noise, structs, model GLSL, pipeline header ... material).
function sceneHead(sm, defines) {
  const f = detectRestirFeatures(sm.glsl);
  if (!f.hasMap) throw new Error(`restir: scene model "${sm.name}": GLSL must define vec2 map(vec3 p)`);
  if (Object.keys(sm.scene.textures3d || {}).length || Object.keys(sm.scene.textures2d || {}).length) {
    throw new Error('restir: scene textures (scene.textures3d / textures2d) are not supported by this renderer yet');
  }
  const defs = { ENGINE_QUALITY: 1, ENGINE_AO_TAPS: 5, ...defines };
  if (f.hasSky) defs.HAS_SKY = 1;
  if (f.hasEnv) defs.HAS_ENV = 1;
  if (f.hasBounds) defs.HAS_BOUNDS = 1;
  if (f.hasMapShadow) { defs.HAS_MAP_SHADOW = 1; defs.ENGINE_SHADOW_PROXY = 2; }
  if (f.hasMapShadow && f.hasMapShadowOn) defs.HAS_MAP_SHADOW_ON = 1;
  if (f.hasSceneRay) defs.HAS_SCENE_RAY = 1;
  if (f.hasMotion) defs.HAS_RESTIR_MOTION = 1;
  const paramUniforms = uniformsFromParams(sm.definition.parameters, sm.definition.defaultParameterValues);
  return [
    VERSION + 'precision highp float;',
    'precision highp int;',
    'precision highp sampler2D;',
    'precision highp sampler3D;',
    Object.entries(defs).map(([k, v]) => `#define ${k} ${v}`).join('\n'),
    ENGINE_UNIFORMS_GLSL,
    'uniform float uRestirDt;   // seconds since the previous frame (restirPrevPos)',
    implicitCadUniformDeclarations(paramUniforms),
    sceneExtraUniformDeclarations(sm.scene.uniforms),
    implicitGlslLibrary(),
    ENGINE_NOISE_GLSL,
    MATERIAL_STRUCTS_GLSL,
    ENGINE_GLOBALS_GLSL,
    '// ================================================================ model GLSL',
    sm.glsl,
    f.hasMaterial ? '' : 'void material(float id, vec3 p, vec3 n, inout Mat m) {}\n',
    PIPELINE_HEADER_GLSL, ENVIRONMENT_GLSL, MARCH_GLSL, AO_TAPS_GLSL, SHADOW_GLSL, SHADING_HELPERS_GLSL, BRDF_GLSL,
    HIT_STATE_GLSL, MATERIAL_GLSL, RESTIR_UTIL_GLSL,
  ].join('\n');
}

// kind: 'gbuffer' | 'ris' | 'spatial' | 'resolve' (half-resolution lighting -> full-resolution illumination) (defines: RESTIR_AREA, RESTIR_UNBIASED, RESTIR_INIT_VIS, RESTIR_PLAIN, ENGINE_AO_TAPS)
export function buildRestirSceneFragment(sm, kind, defines = {}) {
  const head = sceneHead(sm, defines);
  if (kind === 'gbuffer') return head + GBUFFER_GLSL;
  if (kind === 'ris') return head + RESTIR_LIGHTS_GLSL + RIS_GLSL;
  if (kind === 'spatial') return head + RESTIR_LIGHTS_GLSL + SPATIAL_GLSL;
  if (kind === 'resolve') return head + RESTIR_LIGHTS_GLSL + RESOLVE_GLSL;
  throw new Error(`restir: unknown scene pass "${kind}"`);
}

const withDefines = (src, defines) => VERSION + Object.entries(defines || {}).map(([k, v]) => `#define ${k} ${v}\n`).join('') + src;
export const restirTemporalFragment = () => withDefines(TEMPORAL_FRAGMENT);
export const restirAtrousFragment = (radius = 1) => withDefines(ATROUS_FRAGMENT, { RESTIR_ATROUS_R: radius >= 2 ? 2 : 1 });
export const restirComposeFragment = () => withDefines(COMPOSE_FRAGMENT);
export const restirTaaFragment = () => VERSION + SCENE_TAA_FRAGMENT;
export const restirDisplayFragment = () => VERSION + SCENE_DISPLAY_FRAGMENT;
export const restirBloomDownFragment = () => VERSION + BLOOM_DOWN_FRAGMENT;
export const restirBloomBlurFragment = () => VERSION + BLOOM_BLUR_FRAGMENT;
export const restirBloomAddFragment = () => VERSION + BLOOM_ADD_FRAGMENT;
