// Photoreal scene shader builder for implicit.js scene models (vendored extension, see ../../../README.md).
// Builds two GLSL ES 3.00 programs (THREE.RawShaderMaterial + THREE.GLSL3):
//   accumulation pass: sphere-traced SDF scene -> linear HDR, blended into a half-float ping-pong target
//   display pass:      ACES filmic tonemap + gamma 2.2 + film grain + dithering -> canvas
// Quality (ENGINE_QUALITY define): 0 draft, 1 high (hybrid: stochastic sun-disc shadows + ray-traced ambient while
// accumulating, analytic soft shadows + tap AO while moving), 2 ultra (path traced: NEE sun disc, GGX/Lambert bounces,
// Russian roulette, environment radiance on escape).
// Techniques after Inigo Quilez (iquilezles.org): sphere tracing (+ over-relaxation, Keinert et al. 2014),
// footprint-scaled epsilon and tetrahedral normals, improved soft shadows (2018), 5-tap AO, better (height) fog,
// analytic-derivative value noise / fbm, polynomial smin.
import { implicitGlslLibrary, implicitCadUniformDeclarations, normalizeImplicitCadGlslFloatLiterals } from "../implicitCad/render.js";
import { uniformsFromParams } from "../implicitCad/model.js";
import { normalizeParameterDefinitions, normalizeParameterAnimations, normalizeParameterValues, parameterMapForDefinitions } from "../../common/parameters.js";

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
  };
}

export const SCENE_VERTEX_SHADER = /* glsl */ `
in vec3 position;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

// ---------------------------------------------------------------- engine GLSL blocks
const ENGINE_UNIFORMS = /* glsl */ `
uniform vec2  uRes;          // internal render size (px) of the active viewport
uniform vec2  uJitter;       // sub-pixel jitter in px, [-0.5, 0.5]
uniform float uBlend;        // weight of this sample in the running average
uniform sampler2D uPrev;     // previous accumulation (linear HDR)
uniform vec3  uCamPos;
uniform mat3  uCamRot;       // camera-to-world rotation (columns: right, up, back)
uniform float uTanHalfFov;
uniform float iTime;
uniform int   uMaxSteps;
uniform int   uShadowSteps;
uniform int   uSecSteps;     // ultra: march steps per bounce ray
uniform int   uBounces;      // ultra: bounces after the primary hit
uniform float uMaxDist;
uniform vec3  uBackground;
uniform float uExposure;
uniform vec3  uBoundsMin;
uniform vec3  uBoundsMax;
uniform float uClipBounds;
uniform float uAoRadius;
uniform float uShadowBias;   // metres: ignore occluders closer than this along shadow rays
uniform float uSeed;         // per-sample random seed
uniform int   uFrame;        // per-sample integer seed (PCG stream)
uniform float uStochastic;   // 1 while accumulating: sun-disc jitter + ray-traced AO/ambient; 0 while moving (stable analytic estimates)
uniform float uFireflyClamp; // ultra: largest radiance one path may add per channel
uniform float uRelax;        // primary march over-relaxation omega (scene.relax; 1.25 default; up to ~3 for conservative fields)
uniform float uEpsScale;     // primary hit epsilon in pixel footprints (eps = uEpsScale * t * gPixel)
uniform float uShadowProxyStart; // metres along a shadow / AO ray before mapShadow() replaces map() (scene.shadowProxyStart)
// Loop start that the compiler cannot prove is 0 (always 0 at run time): models write for (int i = ENGINE_ZERO; i < 14; i++)
// so ANGLE/D3D (FXC) and other compilers do not unroll big loop bodies (Quilez's ZERO trick). Cuts D3D11 compile times.
#define ENGINE_ZERO min(uFrame, 0)
`;

const ENGINE_NOISE = /* glsl */ `
// ---- hashes (Dave Hoskins, hash without sine) ----
float hash11(float p) { p = fract(p * 0.1031); p *= p + 33.33; p *= p + p; return fract(p); }
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float hash13(vec3 p3) { p3 = fract(p3 * 0.1031); p3 += dot(p3, p3.zyx + 31.32); return fract((p3.x + p3.y) * p3.z); }
vec2 hash22(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }
vec3 hash33(vec3 p3) { p3 = fract(p3 * vec3(0.1031, 0.1030, 0.0973)); p3 += dot(p3, p3.yxz + 33.33); return fract((p3.xxy + p3.yxx) * p3.zyx); }

// ---- value noise with analytic derivatives (Quilez): returns (value in [-1,1], gradient) ----
vec4 noised3(vec3 x) {
  vec3 i = floor(x); vec3 w = fract(x);
  vec3 u = w * w * w * (w * (w * 6.0 - 15.0) + 10.0);
  vec3 du = 30.0 * w * w * (w * (w - 2.0) + 1.0);
  float a = hash13(i);
  float b = hash13(i + vec3(1, 0, 0));
  float c = hash13(i + vec3(0, 1, 0));
  float d = hash13(i + vec3(1, 1, 0));
  float e = hash13(i + vec3(0, 0, 1));
  float f = hash13(i + vec3(1, 0, 1));
  float g = hash13(i + vec3(0, 1, 1));
  float h = hash13(i + vec3(1, 1, 1));
  float k0 = a, k1 = b - a, k2 = c - a, k3 = e - a, k4 = a - b - c + d, k5 = a - c - e + g, k6 = a - b - e + f, k7 = -a + b + c - d + e - f - g + h;
  float v = k0 + k1 * u.x + k2 * u.y + k3 * u.z + k4 * u.x * u.y + k5 * u.y * u.z + k6 * u.z * u.x + k7 * u.x * u.y * u.z;
  vec3 g3 = du * vec3(k1 + k4 * u.y + k6 * u.z + k7 * u.y * u.z,
                      k2 + k5 * u.z + k4 * u.x + k7 * u.z * u.x,
                      k3 + k6 * u.x + k5 * u.y + k7 * u.x * u.y);
  return vec4(2.0 * v - 1.0, 2.0 * g3);
}
float noise3(vec3 x) {
  vec3 i = floor(x); vec3 w = fract(x);
  vec3 u = w * w * (3.0 - 2.0 * w);
  float n = mix(mix(mix(hash13(i), hash13(i + vec3(1, 0, 0)), u.x), mix(hash13(i + vec3(0, 1, 0)), hash13(i + vec3(1, 1, 0)), u.x), u.y),
                mix(mix(hash13(i + vec3(0, 0, 1)), hash13(i + vec3(1, 0, 1)), u.x), mix(hash13(i + vec3(0, 1, 1)), hash13(i + vec3(1, 1, 1)), u.x), u.y), u.z);
  return 2.0 * n - 1.0;
}
const mat3 ENGINE_M3 = mat3(0.00, 0.80, 0.60, -0.80, 0.36, -0.48, -0.60, -0.48, 0.64);
// fbm in ~[-1,1] (octave loops start at min(uFrame, 0): FXC cannot unroll them into 12 noise copies per call)
float fbm3(vec3 p, int oct) {
  float s = 0.0, a = 0.5, n = 0.0;
  for (int i = min(uFrame, 0); i < 12; i++) { if (i >= oct) break; s += a * noise3(p); n += a; a *= 0.5; p = ENGINE_M3 * p * 2.02; }
  return s / max(n, 1e-4);
}
float fbm3(vec3 p, float oct) { return fbm3(p, int(oct)); }
// ridged multifractal in ~[0,1] (1 on ridges)
float ridged3(vec3 p, int oct) {
  float s = 0.0, a = 0.5, n = 0.0, w = 1.0;
  for (int i = min(uFrame, 0); i < 12; i++) { if (i >= oct) break; float r = 1.0 - abs(noise3(p)); r *= r; s += a * r * w; n += a; w = clamp(r * 1.5, 0.0, 1.0); a *= 0.5; p = ENGINE_M3 * p * 2.03; }
  return s / max(n, 1e-4);
}
float ridged3(vec3 p, float oct) { return ridged3(p, int(oct)); }
// cellular: (F1, F2) euclidean distances to nearest feature points
vec2 voronoi3(vec3 p) {
  vec3 i = floor(p); vec3 f = fract(p);
  float f1 = 8.0, f2 = 8.0;
  for (int z = -1; z <= 1; z++) for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec3 g = vec3(float(x), float(y), float(z));
    vec3 r = g + hash33(i + g) - f;
    float d = dot(r, r);
    if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) { f2 = d; }
  }
  return sqrt(vec2(f1, f2));
}
// polynomial smooth min / max (Quilez, quadratic)
float smin(float a, float b, float k) { if (k <= 0.0) return min(a, b); float h = max(k - abs(a - b), 0.0) / k; return min(a, b) - h * h * k * 0.25; }
float smax(float a, float b, float k) { return -smin(-a, -b, k); }
`;

const ENGINE_STRUCTS = /* glsl */ `
struct Mat { vec3 albedo; float roughness; float metal; float spec; float sss; vec3 sssColor; vec3 emissive; float bump; float bumpFreq; float occ; };
struct Env { vec3 sunDir; vec3 sunColor; vec3 skyColor; vec3 bounceColor; vec3 fogColor; float fogDensity; float fogHeight; float fogFalloff;
             float sunScatter; float exposure; float shadowSoftness; float grain; float vignette; float rim;
             float sunAngle;      // angular radius of the sun disc (radians); <= 0: derived from shadowSoftness (0.5 / k)
             vec3 fillDir; vec3 fillColor; };   // optional second (fill) light, off when fillColor is 0
float gPixel;   // pixel footprint per metre of distance
float gRayT;    // distance from camera of the point being evaluated
float gRayS;    // distance along the current ray (shadow / AO / bounce rays: from their own origin; == gRayT for primary)
#define ENGINE_ZERO min(uFrame, 0)   // loop start compilers cannot unroll: for (int i = ENGINE_ZERO; i < N; i++)
int   gPass;    // 0 primary, 1 normal/material, 2 shadow + ultra bounce rays, 3 AO, 4 atmosphere
// ray / box slab test, available to model GLSL (e.g. inside sceneBounds())
bool engineBoxClip(vec3 ro, vec3 rd, vec3 bmin, vec3 bmax, out float t0, out float t1) {
  vec3 inv = 1.0 / rd;
  vec3 ta = (bmin - ro) * inv, tb = (bmax - ro) * inv;
  vec3 tn = min(ta, tb), tf = max(ta, tb);
  t0 = max(max(tn.x, tn.y), tn.z); t1 = min(min(tf.x, tf.y), tf.z);
  return t1 > max(t0, 0.0);
}
`;

const ENGINE_PIPELINE = /* glsl */ `
// ================================================================ engine pipeline
// ENGINE_QUALITY: 0 draft, 1 high (hybrid sphere tracer), 2 ultra (path tracer).
#ifndef ENGINE_QUALITY
#define ENGINE_QUALITY 1
#endif
#ifndef ENGINE_AO_TAPS
#define ENGINE_AO_TAPS 5
#endif
layout(location = 0) out vec4 fragColor;
// second colour attachment (the renderer's targets have two): x = primary hit distance of this sample (6e4 on a miss), read
// by the TAA resolve for reprojection; ignored where only one attachment is bound
layout(location = 1) out vec4 fragAux;

const float ENGINE_PI = 3.14159265;

// ---- random numbers: one PCG stream per pixel and sample (Jarzynski & Olano)
uint gRng = 0u;
uint enginePcg(uint v) { uint s = v * 747796405u + 2891336453u; uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u; return (w >> 22u) ^ w; }
float engineRand() { gRng = enginePcg(gRng); return float(gRng >> 8u) / 16777216.0; }
vec2 engineRand2() { return vec2(engineRand(), engineRand()); }

Env engineDefaultEnv() {
  Env e;
  e.sunDir = normalize(vec3(0.55, 0.75, 0.35));
  e.sunColor = vec3(3.0, 2.85, 2.6);
  e.skyColor = vec3(0.10, 0.11, 0.13);
  e.bounceColor = vec3(0.03, 0.028, 0.025);
  e.fogColor = vec3(0.5, 0.55, 0.6);
  e.fogDensity = 0.0; e.fogHeight = 0.0; e.fogFalloff = 0.1;
  e.sunScatter = 0.5; e.exposure = uExposure; e.shadowSoftness = 12.0;
  e.grain = 0.035; e.vignette = 0.25; e.rim = 0.3;
  e.sunAngle = 0.0; e.fillDir = vec3(-0.6, 0.3, 0.75); e.fillColor = vec3(0.0);
  return e;
}

vec3 engineSky(vec3 rd) {
#ifdef HAS_SKY
  return sky(rd);
#else
  return uBackground;
#endif
}


bool engineClip(vec3 ro, vec3 rd, out float t0, out float t1) {
  t0 = 0.0; t1 = uMaxDist;
#ifdef HAS_BOUNDS
  float a, b;
  if (!sceneBounds(ro, rd, a, b)) return false;
  t0 = max(a, 0.0); t1 = min(b, uMaxDist);
  return t1 > t0;
#else
  if (uClipBounds > 0.5) {
    float a, b;
    if (!engineBoxClip(ro, rd, uBoundsMin, uBoundsMax, a, b)) return false;
    t0 = max(a, 0.0); t1 = min(b, uMaxDist);
  }
  return t1 > t0;
#endif
}

// ---------------------------------------------------------------- ray state machines (one map() call site)
// Every ray of a pixel (primary march, normal taps, AO taps, shadow ray, AO ray; ultra: bounce rays) runs through ONE
// loop with ONE map() call (and one mapShadow() call when the model has that proxy): compilers that inline every call
// (FXC behind ANGLE / D3D11) otherwise duplicate the whole scene per call site, and unroll constant-bound loops, so all
// loops start at ENGINE_ZERO. The structs below hold one ray's state; *Step() advances it by one field sample.
// sceneRay(ro, rd, tmin, tmax, kind) (optional model hook) is called once whenever a new ray starts.

// Primary ray: sphere tracing with over-relaxation (Keinert et al.) + footprint-based epsilon.
// Fields that under-estimate distance (e.g. a relief scaled by 0.25 for safety) crawl near the surface; scene.relax
// raises omega there. A failed step (spheres do not overlap / landed inside) steps back and marches unrelaxed for a
// few steps, then relaxation resumes (unlike Keinert's one-way switch), so long grazing approaches stay fast.
struct EngMarch { float t, tmax, omega, stepLen, prevR, candT, candErr, candId; int calm, i; };
EngMarch engineMarchBegin(float tmin, float tmax) {
  EngMarch s;
  s.t = tmin; s.tmax = tmax; s.omega = uRelax; s.stepLen = 0.0; s.prevR = 0.0;
  s.candT = -1.0; s.candErr = 1e20; s.candId = -1.0; s.calm = 0; s.i = 0;
  return s;
}
// one sample h = map() at s.t: 0 marching, 1 hit (at s.t, id), -1 miss
int engineMarchStep(inout EngMarch s, vec2 h, out float id) {
  id = -1.0;
  float r = h.x, ar = abs(r);
  bool fail = s.omega > 1.0 && (r < 0.0 || (ar + s.prevR) < s.stepLen);   // overshot (or landed inside): step back, disable relaxation
  if (fail) { s.stepLen -= s.omega * s.stepLen; s.omega = 1.0; s.calm = 0; }
  else { s.stepLen = r * s.omega; if (s.omega < uRelax) { s.calm++; if (s.calm >= 4) s.omega = uRelax; } }
  s.prevR = ar;
  float eps = max(1e-4, s.t * gPixel * uEpsScale);
  if (!fail) {
    if (ar < s.candErr) { s.candErr = ar; s.candT = s.t; s.candId = h.y; }
    if (r < eps) { id = h.y; return 1; }
  }
  s.t += fail ? s.stepLen : max(s.stepLen, eps * 0.5);
  if (s.t > s.tmax) return -1;   // left the clip range: a clean miss
  s.i++;
  if (s.i < uMaxSteps) return 0;
  // accept near-misses only when the step budget ran out close to a surface (within ~1.5 px)
  if (s.candT > 0.0 && s.candErr < max(1e-4, s.candT * gPixel * 1.5)) { s.t = s.candT; id = s.candId; return 1; }
  return -1;
}

// Tetrahedral normal taps (Quilez): n = normalize(sum e_i * map(p + e_i * h)), h scaled with the pixel footprint
vec3 engineTetra(int i) { return 0.5773 * (2.0 * vec3(float(((i + 3) >> 1) & 1), float((i >> 1) & 1), float(i & 1)) - 1.0); }
float engineNormalEps(float t) { return max(2e-4, t * gPixel * 0.75); }

// N-tap ambient occlusion along the normal (5 taps; 3 in draft). Taps span the same distances (R/15 .. R*16/15,
// i.e. 0.02 .. 0.32 at the default R = 0.3; relative to scene.aoRadius at any scale) for any tap count, with
// per-distance falloff weights normalised to the 5-tap sum, so draft and high give the same mean occlusion. Tap
// distances are jittered per sample only while accumulating (it averages out); moving frames use fixed taps.
float engineAOJitter() { return uStochastic > 0.5 ? hash12(gl_FragCoord.xy + uSeed * 17.0) * 0.5 + 0.75 : 1.0; }
float engineAOTapH(int i, float jit) { return max(uAoRadius, 1e-3) * (float(i) / float(ENGINE_AO_TAPS - 1) + 1.0 / 15.0) * jit; }
float engineAOTapW(int i) { return pow(0.9, 4.0 * float(i) / float(ENGINE_AO_TAPS - 1)); }
float engineAOResolve(float occ, float wsum) { return clamp(1.0 - 0.45 * 4.0951 * (occ / wsum) / max(uAoRadius, 1e-3), 0.0, 1.0); }

// Improved soft shadows (Quilez 2018), k = penumbra sharpness.
// Occluders closer than uShadowBias are ignored (models may drop fine detail in the shadow pass, gPass == 2,
// which would otherwise put the shadow-ray origin inside the coarser surface -> black blotches).
// w > 0: two-sided penumbra of an area light of angular radius w (Quilez, penetrating soft-shadow variant): the ray
// keeps marching through the occluder, the angular clearance min(h / t) runs from -w (umbra) to +w (lit) and
// smoothstep maps it to visibility, so the penumbra is centred on the geometric shadow edge like the average of
// jittered sun-disc rays; c > 0 would shift the edge outwards (0 matches the accumulated image best, measured).
// The start offset is jittered only while accumulating; moving frames march deterministically (no shimmer).
// Shadow-ray minimum steps stay absolute (mint * 0.5 + 4 mm): scaling them down for small models needs a much larger
// uShadowSteps budget (draft / moving budgets run out before reaching the occluders -> brighter, budget-dependent look).
struct EngShadow { float t, tmax, mint, bias, k, w, c, res, ph, ang, tIn; bool outside; int i; };
EngShadow engineShadowBegin(float mint, float tmax, float k, float w, float c) {
  EngShadow s;
  s.t = mint * (uStochastic > 0.5 ? 1.0 + 0.5 * engineRand() : 1.25);
  s.tmax = tmax; s.mint = mint; s.bias = max(uShadowBias, mint); s.k = k; s.w = w; s.c = c;
  s.res = 1.0; s.ph = 1e20; s.ang = 1e20; s.tIn = -1.0; s.outside = false; s.i = 0;
  return s;
}
float engineShadowVis(EngShadow s) {
  if (s.w > 0.0) { float r = clamp((s.ang - s.c) / s.w, -1.0, 1.0); return 0.25 * (1.0 + r) * (1.0 + r) * (2.0 - r); }
  float res = clamp(s.res, 0.0, 1.0);
  return res * res * (3.0 - 2.0 * res);
}
// one sample h at s.t: the visibility when the ray is finished, -1 while marching
float engineShadowStep(inout EngShadow s, float h) {
  bool two = s.w > 0.0, fin = false;
  // until the ray has clearly left the surface it starts on (or is past the bias), treat hits as self-intersection:
  // offset origins can land inside thin displaced detail, which would otherwise print black speckles
  if (s.t < s.bias || !s.outside) { s.outside = s.outside || h > s.mint * 0.75; s.t += max(abs(h), s.mint * 0.5 + 0.002); s.ph = 1e20; }
  else {
    if (!two && h < 1e-4) return 0.0;
    float y = h * h / (2.0 * s.ph);
    // the 2018 triangle estimate assumes h <= 2*ph (step == distance); with the clamped minimum step h can
    // grow faster, which would collapse d to 0 and print false black speckles -> fall back to the classic h/t
    float a = y < h ? sqrt(h * h - y * y) / max(1e-5, s.t - y) : h / s.t;
    // (two-sided) inside the occluder: depth from the field or from the distance marched inside, whichever is
    // larger (fields that under-estimate distance, or are not signed inside, would otherwise never reach the umbra)
    if (h < 1e-4) { if (s.tIn < 0.0) s.tIn = s.t; a = -max(-h, s.t - s.tIn) / s.t; } else s.tIn = -1.0;
    s.ang = min(s.ang, a);
    s.res = min(s.res, s.k * a);
    s.ph = max(h, 1e-5);
    s.t += clamp(h, s.mint * 0.5 + 0.004, max(0.25, s.tmax * 0.05));
    fin = (two ? s.ang - s.c < -s.w : s.res < 1e-3) || s.t > s.tmax;
  }
  if (!fin) { s.i++; if (s.i < uShadowSteps) return -1.0; }
  return engineShadowVis(s);
}

// Normal perturbation from fbm gradient (analytic derivatives), faded with pixel footprint
vec3 engineBump(vec3 p, vec3 n, float amp, float freq, float t) {
#ifdef ENGINE_NO_BUMP
  return n;
#else
  float fp = t * gPixel * freq;            // noise periods per pixel
  float fade = 1.0 - smoothstep(0.15, 0.6, fp);
  if (amp <= 0.0 || fade <= 0.0) return n;
  vec3 g = vec3(0.0); vec3 q = p * freq; float a = 1.0, f = 1.0, nrm = 0.0;
  for (int i = ENGINE_ZERO; i < 3; i++) {
    float fo = 1.0 - smoothstep(0.15, 0.6, fp * f);
    g += a * f * fo * noised3(q).yzw;
    nrm += a * f;
    a *= 0.5; f *= 2.03; q = q * 2.03 + vec3(17.1, 3.7, 9.3);
  }
  g /= nrm;
  g -= dot(g, n) * n;
  return normalize(n - amp * fade * g);
#endif
}

float engineLum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

vec3 engineClampTo(vec3 c, vec3 ref, float k) { float l = engineLum(c), lr = max(engineLum(ref), 0.02) * k; return l > lr ? c * (lr / l) : c; }

// ---- sampling helpers
void engineBasis(vec3 n, out vec3 t, out vec3 b) {
  t = normalize(cross(abs(n.y) < 0.999 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0), n));
  b = cross(n, t);
}
vec3 engineCosineDir(vec3 n, vec2 xi) {
  vec3 t, b; engineBasis(n, t, b);
  float r = sqrt(xi.x), ph = 6.28318531 * xi.y;
  return normalize(t * (r * cos(ph)) + b * (r * sin(ph)) + n * sqrt(max(0.0, 1.0 - xi.x)));
}
// uniform direction inside a cone of angular radius ang around d (sun disc)
vec3 engineConeDir(vec3 d, float ang, vec2 xi) {
  if (ang <= 0.0) return d;
  vec3 t, b; engineBasis(d, t, b);
  float r = tan(ang) * sqrt(xi.x), ph = 6.28318531 * xi.y;
  return normalize(d + t * (r * cos(ph)) + b * (r * sin(ph)));
}
float engineSunAngle(Env e) { return e.sunAngle > 0.0 ? e.sunAngle : 0.5 / max(e.shadowSoftness, 0.5); }

// Environment radiance arriving from direction d (sun and fill excluded: they are sampled explicitly).
// Its cosine-weighted average over a hemisphere equals the analytic sky + bounce ambient of the moving
// path, so ray-traced ambient (high, accumulating) and path-traced bounces (ultra) keep the same energy.
vec3 engineEnvRadiance(vec3 d, Env e) {
  float s = max(0.55 + 0.675 * d.y, 0.0);
  vec3 skyL = e.skyColor * s;
#ifdef HAS_SKY
  skyL = mix(skyL, engineClampTo(sky(d), e.skyColor, 3.0) * s, 0.5);
#endif
  return skyL + e.bounceColor * 0.8 * max(0.5 - 0.75 * d.y, 0.0);
}

// GGX pieces (height-correlated Smith visibility, already divided by 4 NoL NoV)
float engineGgxD(float ndh, float a2) { float d = ndh * ndh * (a2 - 1.0) + 1.0; return a2 / (ENGINE_PI * d * d); }
float engineGgxVis(float ndv, float ndl, float a2) {
  float gv = ndl * sqrt(ndv * ndv * (1.0 - a2) + a2), gl = ndv * sqrt(ndl * ndl * (1.0 - a2) + a2);
  return 0.5 / max(gv + gl, 1e-5);
}
vec3 engineFresnel(float c, vec3 F0) { return F0 + (1.0 - F0) * pow(1.0 - c, 5.0); }
// specular response to a light of irradiance-scale col along l (same units as the albedo * col * ndl diffuse term)
vec3 engineSpecLight(vec3 nb, vec3 v, vec3 l, vec3 F0, float rough) {
  float ndl = dot(nb, l);
  if (ndl <= 0.0) return vec3(0.0);
  vec3 h = normalize(l + v);
  float a = max(rough * rough, 0.002), a2 = a * a;
  float ndv = clamp(dot(nb, v), 1e-3, 1.0);
  return ENGINE_PI * engineGgxD(clamp(dot(nb, h), 0.0, 1.0), a2) * engineGgxVis(ndv, ndl, a2) * engineFresnel(clamp(dot(v, h), 0.0, 1.0), F0) * ndl;
}

float gHitT = 1e9;   // primary hit distance (1e9 on a miss), read by the optional atmosphere() pass

Mat engineMat(float occ) {
  Mat m;
  m.albedo = vec3(0.8); m.roughness = 0.9; m.metal = 0.0; m.spec = 0.04; m.sss = 0.0; m.sssColor = vec3(-1.0);
  m.emissive = vec3(0.0); m.bump = 0.0; m.bumpFreq = 40.0; m.occ = occ;
  return m;
}

// sun diffuse lobe with the SSS wrap
vec3 engineSunDiffuse(Mat m, float ndl) {
  float s = clamp(m.sss, 0.0, 1.0), wrap = s * 0.5;
  float difW = clamp((ndl + wrap) / (1.0 + wrap), 0.0, 1.0);
  return mix(vec3(max(ndl, 0.0)), difW * mix(vec3(1.0), m.sssColor / max(m.albedo, vec3(1e-3)), s * (1.0 - max(ndl, 0.0))), s);
}

// distance fog with height falloff and sun in-scatter (Quilez "better fog")
vec3 engineFog(vec3 col, vec3 ro, vec3 rd, float t, Env e) {
  if (e.fogDensity <= 0.0) return col;
  float b = max(e.fogFalloff, 1e-4);
  float oy = ro.y - e.fogHeight;
  float ry = rd.y;
  float fa = abs(ry * b) < 1e-4 ? e.fogDensity * exp(-oy * b) * t
                                : e.fogDensity * exp(-oy * b) * (1.0 - exp(-t * ry * b)) / (ry * b);
  float fogAmt = 1.0 - exp(-max(fa, 0.0));
  float sunAmt = clamp(dot(rd, normalize(e.sunDir)), 0.0, 1.0);
  vec3 fogCol = e.fogColor + e.sunColor * e.sunScatter * 0.25 * pow(sunAmt, 8.0);
  return mix(col, fogCol, fogAmt);
}

// Stochastic ambient visibility (high, accumulating): one cosine-distributed short ray per sample.
// Linear obscurance in [0,1] (1 = open within uAoRadius * 2).
struct EngAORay { float s, R, mint, t; bool outside; int i; };
EngAORay engineAORayBegin(float t) {
  EngAORay a;
  a.R = max(uAoRadius, 1e-3) * 2.0; a.mint = max(min(2e-3, a.R * 0.1), t * gPixel * 2.0); a.s = a.mint; a.t = t; a.outside = false; a.i = 0;
  return a;
}
// one sample h at a.s: the visibility when finished, -1 while marching
float engineAORayStep(inout EngAORay a, float h) {
  if (a.s < a.mint * 2.0 || !a.outside) {
    a.outside = a.outside || h > a.mint * 0.75;
    a.s += max(abs(h), a.mint * 0.5 + min(0.001, a.R * 0.05));
    if (a.s > a.R) return 1.0;
  } else {
    if (h < max(1e-4, (a.t + a.s) * gPixel * 0.5)) return clamp(a.s / a.R, 0.0, 1.0);
    a.s += h;
    if (a.s > a.R) return 1.0;
  }
  a.i++;
  return a.i < 24 ? -1.0 : clamp(a.s / a.R, 0.0, 1.0);
}

#if ENGINE_QUALITY != 2
// ---------------------------------------------------------------- draft / high: hybrid sphere tracer
// One state machine around one map() call: 0 primary march, 1 normal taps, 2 AO taps, 6 shading setup (material,
// bump, sun direction; outside the inner loop), 3 shadow ray, 7 ambient-ray setup, 4 AO ray (accumulating only), 5 done.
vec3 engineRender(vec3 ro, vec3 rd, Env e) {
  gHitT = 1e9;
  vec3 bg = engineSky(rd);
  float t0, t1;
  if (!engineClip(ro, rd, t0, t1)) return bg;
  // t0 = where the primary march starts (the one place to raise it, e.g. from a depth pre-pass)
  bool stoch = ENGINE_QUALITY >= 1 && uStochastic > 0.5;
  vec3 v = -rd;
  EngMarch mr = engineMarchBegin(t0, t1);
  EngShadow sh;
  EngAORay ar;
  int st = 0, j = 0;
  float t = t0, hitId = -1.0, hN = 0.0, aoJit = 1.0, occSum = 0.0, wSum = 0.0, occ = 1.0, sha = 0.0, aoVis = 1.0;
  vec3 p = ro, n = vec3(0.0), nb = vec3(0.0, 1.0, 0.0), so = ro, aoD = vec3(0.0, 1.0, 0.0);
  vec3 l = normalize(e.sunDir);
  Mat m = engineMat(1.0);
  // accumulating: jitter the sun direction inside its disc (converges to the area-light penumbra), each ray with a
  // sharp analytic penumbra (k). Moving / draft: one deterministic two-sided penumbra of the disc's angular radius,
  // centred on the shadow edge, so still and moving frames match (no pop when the camera stops).
  float k = clamp(max(e.shadowSoftness, 0.5) * 4.0, 16.0, 256.0), sunAng = engineSunAngle(e);
  vec3 rayO = ro, rayD = rd;
  float rayT0 = t0, rayT1 = t1;
  int rayKind = 0;
  bool rayNew = true, proxyOn = true;
  int budget = uMaxSteps + uShadowSteps + ENGINE_AO_TAPS + 32;   // every state ends on its own budget first
  // outer loop: the shading setup (material, bump, sun direction) runs between the inner loop's two passes, outside
  // the loop that holds the map() call (keeps that loop body small)
  for (int ph = ENGINE_ZERO; ph < 3; ph++) {
    for (int it = ENGINE_ZERO; it < budget; it++) {
#ifdef HAS_SCENE_RAY
      if (rayNew) sceneRay(rayO, rayD, rayT0, rayT1, rayKind);
#endif
      rayNew = false;
      vec3 q;
      if (st == 0) { gPass = 0; gRayT = mr.t; gRayS = mr.t; q = ro + rd * mr.t; }
      else if (st == 1) { gPass = 1; gRayT = t; gRayS = t; q = p + engineTetra(j) * hN; }
      else if (st == 2) { gPass = 3; gRayT = t; gRayS = t; q = p + n * engineAOTapH(j, aoJit); }
      else if (st == 3) { gPass = 2; gRayT = t; gRayS = sh.t; q = so + l * sh.t; }
      else { gPass = 3; gRayT = t; gRayS = ar.s; q = p + aoD * ar.s; }
      vec2 h;
#ifdef HAS_MAP_SHADOW
      // proxy: shadow ray / AO ray only, once clear of the start surface; AO taps need the true surface
      if (proxyOn && st >= 3 && gRayS >= uShadowProxyStart) h = vec2(mapShadow(q), 0.0); else
#endif
      h = map(q);
      if (st == 0) {
        float id;
        int r = engineMarchStep(mr, h, id);
        if (r < 0) return bg;
        if (r > 0) {
          t = mr.t; hitId = id; gHitT = t; p = ro + rd * t; hN = engineNormalEps(t); st = 1; j = 0;
#ifdef HAS_MAP_SHADOW_ON
          gPass = 1; gRayT = t; gRayS = t;
          proxyOn = mapShadowOn();   // once per pixel, after the primary hit
#endif
        }
      } else if (st == 1) {
        n += engineTetra(j) * h.x;
        j++;
        if (j == 4) {
          n = normalize(n);
          if (dot(n, v) < 0.0) n = normalize(n + v * (0.01 - dot(n, v)));   // keep normals facing the camera
          aoJit = engineAOJitter(); st = 2; j = 0;
        }
      } else if (st == 2) {
        float w = engineAOTapW(j);
        occSum += (engineAOTapH(j, aoJit) - h.x) * w; wSum += w;
        j++;
        if (j == ENGINE_AO_TAPS) { occ = engineAOResolve(occSum, wSum); st = 6; }
      } else if (st == 3) {
        float vis = engineShadowStep(sh, h.x);
        if (vis >= 0.0) { sha = vis; st = 7; }
      } else {
        float vis = engineAORayStep(ar, h.x);
        if (vis >= 0.0) { aoVis = vis; st = 5; }
      }
      if (st >= 5) break;
    }
    // inner budget exhausted (not reached: every state ends on its own budget first)
    if (st < 3) return bg;
    if (st == 3) { sha = engineShadowVis(sh); st = 7; }
    if (st == 4) { aoVis = clamp(ar.s / ar.R, 0.0, 1.0); st = 5; }
    if (st == 6) {
      // ---- shading setup, then the shadow ray if the sun can reach the surface
      m = engineMat(occ);
      gPass = 1; gRayT = t; gRayS = t;
      material(hitId, p, n, m);
      if (m.sssColor.x < 0.0) m.sssColor = m.albedo;
      nb = engineBump(p, n, m.bump, m.bumpFreq, t);
      if (stoch) l = engineConeDir(l, sunAng, engineRand2());
      vec3 sunDif = engineSunDiffuse(m, dot(nb, l));
      st = 7;
      if (max(sunDif.r, max(sunDif.g, sunDif.b)) > 0.0 && max(e.sunColor.r, max(e.sunColor.g, e.sunColor.b)) > 0.0) {
        float off = max(2e-3, t * gPixel * 2.0);
        so = p + n * off;
        float s0, s1;
        if (engineClip(so, l, s0, s1)) {
          sh = engineShadowBegin(off, s1, k, stoch ? 0.0 : tan(min(sunAng, 1.2)), 0.0);
          st = 3; rayNew = true; rayO = so; rayD = l; rayT0 = off; rayT1 = s1; rayKind = 2;
        } else sha = 1.0;
      }
    }
    if (st == 7) {
      // accumulating: one cosine-distributed ambient ray per sample; else done
      st = 5;
      if (stoch) {
        aoD = engineCosineDir(nb, engineRand2());
        if (dot(aoD, n) < 0.0) aoD = reflect(aoD, n);
        ar = engineAORayBegin(t);
        st = 4; rayNew = true; rayO = p; rayD = aoD; rayT0 = ar.mint; rayT1 = ar.R; rayKind = 3;
      }
    }
    if (st == 5) break;
  }

  float occM = clamp(m.occ, 0.0, 1.0);
  float occK = occ > 1e-3 ? clamp(occM / occ, 0.0, 1.0) : 1.0;   // the model's own cavity darkening on top of the AO
  float ndl = dot(nb, l);
  float ndv = clamp(dot(nb, v), 1e-3, 1.0);
  vec3 sunDif = engineSunDiffuse(m, ndl);
  vec3 sha3 = pow(vec3(sha), vec3(1.0, 1.15, 1.4));   // warm penumbra (Quilez colored shadow trick)

  vec3 F0 = mix(vec3(m.spec), m.albedo, m.metal);
  vec3 specSun = engineSpecLight(nb, v, l, F0, m.roughness);
  vec3 Fv = F0 + (1.0 - F0) * pow(1.0 - ndv, 5.0) * (1.0 - m.roughness * 0.7);
  vec3 kd = (1.0 - Fv) * (1.0 - m.metal);

  vec3 lin = e.sunColor * sunDif * sha3;
  occ = occM;
  if (stoch) {
    // environment radiance along the ambient ray times its short-range visibility
    lin += engineEnvRadiance(aoD, e) * aoVis * occK;
  } else {
    float hemi = clamp(0.55 + 0.45 * nb.y, 0.0, 1.0);
    vec3 amb = e.skyColor * hemi;
#ifdef HAS_SKY
    vec3 sd = normalize(vec3(nb.x * 0.6, max(nb.y, 0.0) + 0.4, nb.z * 0.6));
    amb = mix(amb, engineClampTo(sky(sd), e.skyColor, 3.0) * hemi, 0.5);
#endif
    float bnc = clamp(0.5 - 0.5 * nb.y, 0.0, 1.0) * (0.6 + 0.4 * clamp(dot(nb, -normalize(vec3(l.x, 0.0, l.z) + 1e-4)), 0.0, 1.0));
    lin += amb * occ;
    lin += e.bounceColor * bnc * occ;
  }
  // optional fill light: unshadowed, ambient-occluded
  if (max(e.fillColor.r, max(e.fillColor.g, e.fillColor.b)) > 0.0) {
    vec3 fl = normalize(e.fillDir);
    lin += e.fillColor * max(dot(nb, fl), 0.0) * occ;
  }
  vec3 col = m.albedo * kd * lin;
  // subsurface: back-lit translucency
  col += clamp(m.sss, 0.0, 1.0) * m.sssColor * e.sunColor * pow(clamp(dot(rd, l), 0.0, 1.0), 4.0) * 0.25 * occ * (0.3 + 0.7 * sha);
  // specular: sun + sky reflection
  col += e.sunColor * specSun * sha3;
  vec3 r = reflect(rd, nb);
  vec3 refl = engineClampTo(engineSky(r), e.skyColor + e.sunColor * 0.05, 8.0);
  float rocc = occ * smoothstep(-0.2, 0.2, r.y + 0.1);
  col += refl * Fv * rocc * mix(1.0, 0.08, m.roughness);
  // rim
  col += e.rim * pow(1.0 - ndv, 4.0) * occ * mix(m.albedo, vec3(1.0), 0.5) * (e.skyColor * 2.0 + e.sunColor * 0.05);
  col += m.emissive;
  return engineFog(col, ro, rd, t, e);
}


#else
// ---------------------------------------------------------------- ultra: path tracer
// Primary hit, then up to uBounces bounces (one lobe per bounce: GGX specular or cosine diffuse, chosen by weight;
// Russian roulette after the first bounce). Next-event estimation toward the sun disc (or the fill light) with a
// jittered direction and a near-hard shadow ray at every vertex; escaped bounce rays see engineEnvRadiance().
// No AO approximation: occlusion and interreflection come from the paths.
// Inner loop: ONE map() site for every ray and tap (primary / bounce / shadow casts, normal taps, primary AO taps),
// left on events; outer loop: event handling (primary material, NEE + bounce sampling) outside the map() loop.

// kind 0 primary (full detail), 1 bounce, 2 shadow (both coarse pass, leave-the-start-surface logic).
// Result (t, id, visibility): t < 0 => miss; visibility = Quilez classic k*h/t penumbra term for shadow rays.
struct EngCast { vec3 o, d; float tmin, tmax, camDist, k, t, bias, res, lastH, candT, candErr, candId; bool outside; int kind, steps, i; };
EngCast engineCastBegin(vec3 o, vec3 d, float tmin, float tmax, float camDist, int kind, float k) {
  EngCast c;
  c.o = o; c.d = d; c.tmin = tmin; c.tmax = tmax; c.camDist = camDist; c.kind = kind; c.k = k;
  c.steps = kind == 0 ? uMaxSteps : (kind == 1 ? uSecSteps : uShadowSteps);
  c.t = kind == 2 ? tmin * (1.0 + 0.5 * engineRand()) : tmin;
  c.bias = kind == 2 ? max(uShadowBias, tmin) : tmin * 2.0;
  c.outside = kind == 0;
  c.res = 1.0; c.lastH = 1e20; c.candT = -1.0; c.candErr = 1e20; c.candId = -1.0; c.i = 0;
  return c;
}
// one sample h at c.t: true when the ray is finished (result in r)
bool engineCastStep(inout EngCast c, vec2 h, out vec3 r) {
  r = vec3(-1.0, -1.0, 1.0);
  bool fin = false;
  if (c.kind != 0 && (c.t < c.bias || !c.outside)) {
    c.outside = c.outside || h.x > c.tmin * 0.75;
    c.t += max(abs(h.x), c.tmin * 0.5 + 0.002);
    fin = c.t > c.tmax;
  } else {
    float eps = c.kind == 0 ? max(1e-4, c.t * gPixel * 0.5) : (c.kind == 1 ? max(2e-4, (c.camDist + c.t) * gPixel * 0.75) : 1e-4);
    if (abs(h.x) < c.candErr) { c.candErr = abs(h.x); c.candT = c.t; c.candId = h.y; }
    if (h.x < eps) { r = vec3(c.t, h.y, 0.0); return true; }
    if (c.kind == 2) { c.res = min(c.res, c.k * h.x / c.t); c.t += clamp(h.x, c.tmin * 0.5 + 0.004, max(0.25, c.tmax * 0.05)); }
    else c.t += max(h.x, eps * 0.5);
    c.lastH = h.x;
    if (c.t > c.tmax) { r = vec3(-1.0, -1.0, clamp(c.res, 0.0, 1.0)); return true; }
  }
  if (!fin) { c.i++; if (c.i < c.steps) return false; }
  if (c.kind == 0 && c.candT > 0.0 && c.candErr < max(1e-4, c.candT * gPixel * 1.5)) r = vec3(c.candT, c.candId, 0.0);
  // budget exhausted hugging a surface (crevices): count as a hit so cavities do not leak sky light
  else if (c.kind == 1 && c.outside && c.t < c.tmax && c.lastH < max(2e-3, (c.camDist + c.t) * gPixel * 8.0)) r = vec3(c.t, 0.0, 0.0);
  else r = vec3(-1.0, -1.0, clamp(c.res, 0.0, 1.0));
  return true;
}

vec3 enginePathTrace(vec3 ro, vec3 rd, Env e) {
  gHitT = 1e9;
  vec3 bg = engineSky(rd);
  float t0, t1;
  if (!engineClip(ro, rd, t0, t1)) return bg;
  // t0 = where the primary march starts (the one place to raise it, e.g. from a depth pre-pass)
  EngCast c = engineCastBegin(ro, rd, t0, t1, 0.0, 0, 1.0);
  // inner states: 0 ray cast, 1 normal taps, 2 AO taps (primary hit only)
  int mode = 0, j = 0;
  bool rayNew = true, primary = true, proxyOn = true;
  float camDist = 0.0, hN = 0.0, aoJit = 1.0, occSum = 0.0, wSum = 0.0, occK = 1.0, hitId = -1.0;
  vec3 pos = ro, n = vec3(0.0, 1.0, 0.0), nb = n, v = -rd, dir = rd, cr = vec3(-1.0);
  Mat m = engineMat(1.0);
  // bounce vertices reuse the primary material (one material per path: right for single-material sculptures,
  // an approximation for multi-material scenes; indirect light only)
  float rough = 1.0, sss = 0.0;
  vec3 F0 = vec3(0.04), diffC = vec3(0.0);
  vec3 rad = vec3(0.0), thr = vec3(1.0);
  float kHard = clamp(max(e.shadowSoftness, 0.5) * 4.0, 24.0, 256.0);
  float sunAng = engineSunAngle(e);
  bool hasFill = max(e.fillColor.r, max(e.fillColor.g, e.fillColor.b)) > 0.0;
  vec3 pend = vec3(0.0), bO = vec3(0.0), bD = vec3(0.0);
  float pendK = kHard, bTmin = 0.0;
  int depth = 0;
  bool haveBounce = false;
  int budget = max(uMaxSteps, max(uShadowSteps, uSecSteps)) + ENGINE_AO_TAPS + 8;

  for (int ev = ENGINE_ZERO; ev < 32; ev++) {   // one event per iteration: primary hit, shadow result, bounce result
    // ---- inner loop: march / tap until the next event
    int what = 0;   // 1 primary hit shaded-ready, 2 shadow ray done, 3 bounce hit ready, 4 bounce escaped, -1 primary miss
    for (int it = ENGINE_ZERO; it < budget; it++) {
#ifdef HAS_SCENE_RAY
      if (rayNew) sceneRay(c.o, c.d, c.tmin, c.tmax, c.kind);
#endif
      rayNew = false;
      vec3 q;
      if (mode == 0) { gPass = c.kind == 0 ? 0 : 2; gRayT = c.camDist + c.t; gRayS = c.t; q = c.o + c.d * c.t; }
      else if (mode == 1) { gPass = 1; gRayT = camDist; q = pos + engineTetra(j) * hN; }
      else { gPass = 3; gRayT = camDist; q = pos + n * engineAOTapH(j, aoJit); }
      vec2 h;
#ifdef HAS_MAP_SHADOW
      if (proxyOn && mode == 0 && c.kind == 2 && c.t >= uShadowProxyStart) h = vec2(mapShadow(q), 0.0); else
#endif
      h = map(q);
      if (mode == 0) {
        if (engineCastStep(c, h, cr)) {
          if (c.kind == 2) { what = 2; break; }
          if (cr.x < 0.0) { what = c.kind == 0 ? -1 : 4; break; }
          if (c.kind == 0) {
            camDist = cr.x; gHitT = camDist; pos = ro + rd * camDist; hitId = cr.y;
#ifdef HAS_MAP_SHADOW_ON
            gPass = 1; gRayT = camDist; gRayS = camDist;
            proxyOn = mapShadowOn();
#endif
          }
          else { pos = c.o + c.d * cr.x; camDist += cr.x; dir = c.d; v = -c.d; }
          hN = engineNormalEps(camDist); n = vec3(0.0); mode = 1; j = 0;
        }
      } else if (mode == 1) {
        n += engineTetra(j) * h.x;
        j++;
        if (j == 4) {
          n = normalize(n);
          if (primary) {
            if (dot(n, v) < 0.0) n = normalize(n + v * (0.01 - dot(n, v)));
            aoJit = engineAOJitter(); mode = 2; j = 0;
          } else {
            if (dot(n, v) < 0.0) n = -n;   // coarse-pass hit seen from inside: shade the side the ray came from
            nb = n; what = 3; break;
          }
        }
      } else {
        float w = engineAOTapW(j);
        occSum += (engineAOTapH(j, aoJit) - h.x) * w; wSum += w;
        j++;
        if (j == ENGINE_AO_TAPS) { what = 1; break; }
      }
    }
    if (what == -1) return bg;
    if (what == 0) break;   // (not reached: every ray ends on its own budget first)
    if (what == 4) { rad += thr * engineEnvRadiance(c.d, e); break; }
    if (what == 2) {
      if (cr.x < 0.0) { float sv = cr.z * cr.z * (3.0 - 2.0 * cr.z); rad += pend * sv; }
      if (!haveBounce) break;
      haveBounce = false;
      float s0, s1;
      if (!engineClip(bO, bD, s0, s1)) { rad += thr * engineEnvRadiance(bD, e); break; }
      c = engineCastBegin(bO, bD, bTmin, s1, camDist, 1, pendK); mode = 0; rayNew = true;
      continue;
    }
    if (what == 1) {
      // ---- primary hit: material once (the material may read m.occ as a cavity mask)
      float occ0 = engineAOResolve(occSum, wSum);
      m = engineMat(occ0);
      gPass = 1; gRayT = camDist;
      material(hitId, pos, n, m);
      if (m.sssColor.x < 0.0) m.sssColor = m.albedo;
      occK = occ0 > 1e-3 ? clamp(m.occ / occ0, 0.0, 1.0) : 1.0;   // the model's extra cavity darkening only
      nb = engineBump(pos, n, m.bump, m.bumpFreq, camDist);
      rough = clamp(m.roughness, 0.045, 1.0);
      F0 = mix(vec3(m.spec), m.albedo, m.metal);
      diffC = m.albedo * (1.0 - m.metal);
      sss = clamp(m.sss, 0.0, 1.0);
      rad = m.emissive;
      primary = false;
    }
    // ---- shade the vertex (what == 1 primary, 3 bounce): NEE + bounce sampling
    {
      float ndv = clamp(dot(nb, v), 1e-3, 1.0);
      vec3 Fv = F0 + (max(vec3(1.0 - rough), F0) - F0) * pow(1.0 - ndv, 5.0);   // roughness-aware Schlick
      float off = max(2e-3, camDist * gPixel * 2.0);
      // next-event estimation: the sun disc or (when present) the fill light, picked by luminance
      pend = vec3(0.0);
      vec3 l = normalize(e.sunDir);
      float pSun = 1.0;
      if (hasFill) { float ls = engineLum(e.sunColor), lf = engineLum(e.fillColor); pSun = ls / max(ls + lf, 1e-6); }
      bool pickSun = engineRand() < pSun;
      vec3 lc = pickSun ? e.sunColor / max(pSun, 1e-6) : e.fillColor / max(1.0 - pSun, 1e-6);
      if (max(lc.r, max(lc.g, lc.b)) > 0.0) {
        l = pickSun ? engineConeDir(l, sunAng, engineRand2()) : normalize(e.fillDir);
        float ndl = dot(nb, l);
        vec3 sd = (pickSun && depth == 0) ? engineSunDiffuse(m, ndl) : vec3(max(ndl, 0.0));
        vec3 sp = engineSpecLight(nb, v, l, F0, rough);
        vec3 hv = normalize(l + v);
        pend = thr * lc * (diffC * (1.0 - engineFresnel(clamp(dot(v, hv), 0.0, 1.0), F0)) * sd + sp);
        if (depth == 0 && pickSun) pend += thr * sss * m.sssColor * lc * pow(clamp(dot(dir, l), 0.0, 1.0), 4.0) * 0.25;
        pendK = pickSun ? kHard : 8.0;
      }
      // the bounce: one lobe by weight; rough dielectrics skip the specular bounce (firefly source)
      haveBounce = false;
      if (depth < uBounces) {
        float wSpec = (rough > 0.6 && m.metal < 0.5) ? 0.0 : engineLum(Fv), wDiff = engineLum(diffC * (1.0 - Fv));
        float wSum = wSpec + wDiff;
        if (wSum > 1e-5) {
          vec2 xi = engineRand2();
          vec3 L;
          bool ok = true;
          if (engineRand() * wSum < wSpec) {
            float a = rough * rough, a2 = a * a;
            float ct = sqrt((1.0 - xi.x) / (1.0 + (a2 - 1.0) * xi.x)), st = sqrt(max(0.0, 1.0 - ct * ct)), ph = 6.28318531 * xi.y;
            vec3 tt, bb; engineBasis(nb, tt, bb);
            vec3 H = normalize(tt * (st * cos(ph)) + bb * (st * sin(ph)) + nb * ct);
            L = reflect(-v, H);
            float ndl = dot(nb, L);
            ok = ndl > 0.0 && dot(L, n) > 0.0;
            if (ok) {
              float vdh = max(dot(v, H), 1e-4), ndh = max(dot(nb, H), 1e-4);
              thr *= engineFresnel(vdh, F0) * (engineGgxVis(ndv, ndl, a2) * 4.0 * ndl * vdh / ndh) * (wSum / wSpec);
            }
          } else {
            L = engineCosineDir(nb, xi);
            if (dot(L, n) <= 0.0) L = reflect(L, n);
            vec3 H = normalize(L + v);
            thr *= diffC * (1.0 - engineFresnel(clamp(dot(v, H), 0.0, 1.0), F0)) * (wSum / wDiff) * (depth == 0 ? occK : 1.0);
          }
          if (ok && depth >= 1) {   // Russian roulette from the second bounce on
            float surv = clamp(max(thr.r, max(thr.g, thr.b)), 0.05, 1.0);
            if (engineRand() > surv) ok = false; else thr /= surv;
          }
          if (ok) { haveBounce = true; bO = pos + n * off; bD = L; bTmin = off; }
        }
      }
      depth++;
      // next ray: the shadow ray if there is light to test, else the bounce
      bool casting = false;
      if (max(pend.r, max(pend.g, pend.b)) > 0.0) {
        vec3 so = pos + n * off;
        float s0, s1;
        if (engineClip(so, l, s0, s1)) { c = engineCastBegin(so, l, off, s1, camDist, 2, pendK); casting = true; }
        else { rad += pend; pend = vec3(0.0); }
      }
      if (!casting) {
        if (!haveBounce) break;
        haveBounce = false;
        float s0, s1;
        if (!engineClip(bO, bD, s0, s1)) { rad += thr * engineEnvRadiance(bD, e); break; }
        c = engineCastBegin(bO, bD, bTmin, s1, camDist, 1, pendK);
      }
      mode = 0; rayNew = true;
    }
  }
  rad = min(rad, vec3(uFireflyClamp));
  return engineFog(rad, ro, rd, gHitT, e);
}
#endif

void main() {
  vec2 frag = gl_FragCoord.xy;
  gRng = enginePcg(uint(frag.x) ^ enginePcg(uint(frag.y) ^ enginePcg(uint(uFrame) + 0x9e3779b9u)));
  vec2 ndc = (frag + uJitter) / uRes * 2.0 - 1.0;
  float aspect = uRes.x / uRes.y;
  vec3 rd = normalize(uCamRot * vec3(ndc.x * aspect * uTanHalfFov, ndc.y * uTanHalfFov, -1.0));
  vec3 ro = uCamPos;
  gPixel = 2.0 * uTanHalfFov / uRes.y;
  gRayT = 0.0; gPass = 0;
  Env e = engineDefaultEnv();
#ifdef HAS_ENV
  environment(e);
#endif
  e.sunDir = normalize(e.sunDir);
#if ENGINE_QUALITY == 2
  vec3 col = enginePathTrace(ro, rd, e);
#else
  vec3 col = engineRender(ro, rd, e);
#endif
#ifdef HAS_ATMOS
  // participating media (dust, plumes): premultiplied colour + opacity composited over the surface / sky
  gPass = 4; gRayT = 0.0;
  vec4 atm = atmosphere(ro, rd, gHitT, e);
  col = col * (1.0 - clamp(atm.a, 0.0, 1.0)) + atm.rgb;
#endif
  col *= e.exposure;
  // vignette (linear, before tonemap)
  vec2 q = frag / uRes;
  float vig = pow(16.0 * q.x * q.y * (1.0 - q.x) * (1.0 - q.y), 0.25);
  col *= mix(1.0, vig, clamp(e.vignette, 0.0, 1.0));
  if (any(isnan(col)) || any(isinf(col))) col = vec3(0.0);
  col = clamp(col, 0.0, 256.0);
  vec4 prev = texelFetch(uPrev, ivec2(frag), 0);
  fragColor = vec4(mix(prev.rgb, col, uBlend), e.grain);
  fragAux = vec4(min(gHitT, 6e4), 0.0, 0.0, 1.0);
}
`;

// Temporal accumulation (TAAU) for moving frames, at FULL output resolution. Each moving frame renders one sample per internal
// pixel, jittered (Halton) by uJitter internal px, at the adaptive internal scale, with its hit distance in a second
// attachment. Per output pixel:
//   current  = Gaussian-weighted (sigma ~0.3 internal px) 3x3 of the jittered samples around the pixel centre, weighted by
//              depth similarity to the nearest one (upsampling without dark halos from misses)
//   history  = previous output, reprojected through the nearest sample's hit distance into the previous camera
//              (misses: by direction), 5-tap Catmull-Rom
//   clip     = history clipped toward the 3x3 neighbourhood box in YCoCg of c / (1 + max(c)) (blend in linear HDR, in the
//              compressed space only for very bright pixels): min/max box, widened when upsampling, for camera-only motion where the
//              history's depth matches; variance box within min/max when geometry changes or at silhouettes
//   blend    = (1 - feedback) scaled by how close the nearest sample is to the pixel centre (in output px, TAAU); 1 when
//              the reprojection leaves the screen, raised toward 1 when the history's distance does not match
//              (disocclusion), feedback lowered with large motion. Geometry changes (time, params) lower uFeedback (JS).
// uMode 1: reset (history = current); 2: copy uCur (viewport uCurSize, bilinear) -> output (seeds the history from a still
// image / the still prior from the history). Output: rgb + grain (a), aux.x = hit distance of the pixel.
export const SCENE_TAA_FRAGMENT = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uCur;      // current sample(s), internal viewport at the lower left of a full-size target
uniform sampler2D uCurAux;   // x: hit distance (>= 3e4: miss)
uniform sampler2D uHist;     // history, full output resolution
uniform sampler2D uHistAux;
uniform vec2 uCurSize;       // internal viewport (px)
uniform vec2 uOutRes;
uniform vec2 uJitter;        // jitter of the current samples (internal px)
uniform int uMode;
uniform float uFeedback;
uniform float uClipWiden;    // 1: camera-only motion (history trusted where its depth matches: the clip box widens with the
                             // upscale factor); 0: geometry changing (tight clip)
uniform vec3 uCamPos;
uniform mat3 uCamRot;
uniform float uTanHalfFov;
uniform float uAspect;
uniform vec3 uPrevCamPos;
uniform mat3 uPrevCamRot;
uniform float uPrevTanHalfFov;
uniform float uPrevAspect;
layout(location = 0) out vec4 fragColor;
layout(location = 1) out vec4 fragAux;
const float MISS = 3e4;
vec3 toY(vec3 c) {
  c = max(c, 0.0);
  c /= 1.0 + max(c.r, max(c.g, c.b));
  return vec3(dot(c, vec3(0.25, 0.5, 0.25)), dot(c, vec3(0.5, 0.0, -0.5)), dot(c, vec3(-0.25, 0.5, -0.25)));
}
vec3 fromY(vec3 y) {
  vec3 c = max(vec3(y.x + y.y - y.z, y.x + y.z, y.x - y.y - y.z), 0.0);
  return c / max(1.0 - max(c.r, max(c.g, c.b)), 1e-3);
}
// 5-tap Catmull-Rom (Jimenez): corners dropped, renormalised
vec3 histCR(vec2 uv) {
  vec2 ts = vec2(textureSize(uHist, 0));
  vec2 sp = uv * ts;
  vec2 t1 = floor(sp - 0.5) + 0.5;
  vec2 f = sp - t1;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 p0 = (t1 - 1.0) / ts, p3 = (t1 + 2.0) / ts, p12 = (t1 + w2 / w12) / ts;
  float a = w12.x * w0.y, b = w0.x * w12.y, c = w12.x * w12.y, d = w3.x * w12.y, e = w12.x * w3.y;
  vec3 r = texture(uHist, vec2(p12.x, p0.y)).rgb * a + texture(uHist, vec2(p0.x, p12.y)).rgb * b + texture(uHist, p12).rgb * c
         + texture(uHist, vec2(p3.x, p12.y)).rgb * d + texture(uHist, vec2(p12.x, p3.y)).rgb * e;
  return max(r / (a + b + c + d + e), 0.0);
}
vec3 clipBox(vec3 h, vec3 lo, vec3 hi) {
  vec3 c = 0.5 * (lo + hi), e = 0.5 * (hi - lo) + 1e-5;
  vec3 v = h - c;
  vec3 a = abs(v / e);
  float m = max(a.x, max(a.y, a.z));
  return m > 1.0 ? c + v / m : h;
}
void main() {
  vec2 frag = gl_FragCoord.xy;
  vec2 uv = frag / uOutRes;
  if (uMode == 2) {
    vec2 ts = vec2(textureSize(uCur, 0));
    vec2 q = clamp(uv * uCurSize, vec2(0.5), uCurSize - 0.5) / ts;
    vec4 c = texture(uCur, q);
    fragColor = vec4(max(c.rgb, 0.0), c.a);
    fragAux = vec4(texelFetch(uCurAux, ivec2(min(uv * uCurSize, uCurSize - 1.0)), 0).x, 0.0, 0.0, 1.0);
    return;
  }
  // ---- current: 3x3 jittered samples around the output pixel centre
  vec2 ip = uv * uCurSize;
  ivec2 base = ivec2(floor(ip - uJitter));
  ivec2 kmax = ivec2(uCurSize) - 1;
  vec3 sum = vec3(0.0), m1 = vec3(0.0), m2 = vec3(0.0), mn = vec3(1e9), mx = vec3(-1e9);
  vec3 ys[9]; float ts[9], ws[9];
  float d2min = 1e9, tNear = MISS, grain = 0.0;
  for (int i = 0; i < 9; i++) {
    ivec2 k = clamp(base + ivec2(i % 3 - 1, i / 3 - 1), ivec2(0), kmax);
    vec4 c = texelFetch(uCur, k, 0);
    vec3 y = toY(c.rgb);
    float t = texelFetch(uCurAux, k, 0).x;
    vec2 d = ip - (vec2(k) + 0.5 + uJitter);
    float d2 = dot(d, d);
    ys[i] = y; ts[i] = t; ws[i] = exp(-6.0 * d2);
    m1 += y; m2 += y * y; mn = min(mn, y); mx = max(mx, y);
    if (d2 < d2min) { d2min = d2; tNear = t; grain = c.a; }
  }
  // reconstruction weighted by depth similarity to the nearest sample: silhouettes stay hard edges of the surface the
  // pixel belongs to (no dark halo from background misses / other surfaces), the history anti-aliases them over frames
  vec3 sum0 = vec3(0.0);
  float wsum = 0.0;
  bool nearMiss = tNear >= MISS;
  for (int i = 0; i < 9; i++) {
    bool m = ts[i] >= MISS;
    float sim = nearMiss || m ? (m == nearMiss ? 1.0 : 0.0) : 1.0 - smoothstep(0.02, 0.06, abs(ts[i] - tNear) / max(tNear, 1e-4));
    float w = ws[i] * sim;
    sum0 += ys[i] * w; wsum += w;
  }
  vec3 cur = sum0 / max(wsum, 1e-6);
  float s = uCurSize.y / uOutRes.y;
  // ---- reprojection into the previous camera
  vec2 ndc = uv * 2.0 - 1.0;
  vec3 rd = normalize(uCamRot * vec3(ndc.x * uAspect * uTanHalfFov, ndc.y * uTanHalfFov, -1.0));
  bool miss = tNear >= MISS;
  vec3 wp = uCamPos + rd * tNear;
  vec3 pl = transpose(uPrevCamRot) * (miss ? rd : wp - uPrevCamPos);
  float dExp = miss ? MISS : length(wp - uPrevCamPos);
  vec2 puv = pl.xy / (max(-pl.z, 1e-6) * uPrevTanHalfFov * vec2(uPrevAspect, 1.0)) * 0.5 + 0.5;
  bool onScreen = pl.z < 0.0 && all(greaterThanEqual(puv, vec2(0.0))) && all(lessThanEqual(puv, vec2(1.0)));
  float alpha = 1.0;
  vec3 res = cur;
  if (uMode == 0 && onScreen) {
    // disocclusion: best match of the history's 2x2 hit distances against the expected one
    vec2 hts = vec2(textureSize(uHistAux, 0));
    ivec2 hb = ivec2(floor(puv * hts - 0.5));
    ivec2 hm = ivec2(hts) - 1;
    // (or against any of the 3x3 current samples: at a silhouette the nearest sample need not be this pixel's surface
    // when upsampling; a surface that is still in the neighbourhood is an edge, not a disocclusion -> left to the clip)
    float errE = 1e9, errN = 1e9;
    for (int j = 0; j < 4; j++) {
      float hd = texelFetch(uHistAux, clamp(hb + ivec2(j & 1, j >> 1), ivec2(0), hm), 0).x;
      bool hmiss = hd >= MISS;
      errE = min(errE, miss || hmiss ? (miss == hmiss ? 0.0 : 1.0) : abs(hd - dExp) / max(dExp, 1e-4));
      for (int i = 0; i < 9; i++) {
        bool m = ts[i] >= MISS;
        errN = min(errN, m || hmiss ? (m == hmiss ? 0.0 : 1.0) : abs(hd - ts[i]) / max(ts[i], 1e-4));
      }
    }
    errN = min(errN, errE);
    // tolerance grows with the upscale factor (the nearest sample is up to ~0.7 / s output px away on sloped surfaces).
    // disocc: the history's surface is nowhere in the neighbourhood -> rejected; edge: it is in the neighbourhood but not
    // this pixel's own surface -> tight clip and a higher current weight (anti-aliased edge, no trail)
    float lo0 = min(0.03 / s, 0.15), hi0 = min(0.12 / s, 0.35);
    // geometry changing (no motion vectors): only the pixel's own surface counts, else moving objects would keep the
    // background they uncovered (translucent objects) whenever it is still in their neighbourhood
    float disocc = smoothstep(lo0, hi0, mix(errE, errN, uClipWiden));
    float edge = smoothstep(lo0, hi0, errE);
    float motion = length((puv - uv) * uOutRes);
    float fb = uFeedback - 0.1 * clamp(motion / 48.0, 0.0, 1.0);
    float conf = exp(-2.0 * d2min / (s * s));   // nearest sample's closeness to this output pixel
    alpha = clamp((1.0 - fb) * (0.25 + 1.5 * conf), 0.0, 1.0);
    alpha = max(mix(alpha, 1.0, disocc), mix(alpha, 0.4, edge));
    vec3 mean = m1 / 9.0, sd = sqrt(max(m2 / 9.0 - mean * mean, 0.0));
    // camera-only motion with a matching depth: the history is the same surface, so the min/max box (keeps 1-px dark
    // creases the variance box would lift) grown with the upscale factor (one internal sample covers 1/s^2 output px:
    // x2 at s = 0.5, x4 at s = 0.25); geometry changing or at silhouettes: variance box within min/max
    float trust = uClipWiden * (1.0 - edge);
    vec3 lo = min(mix(max(mn, mean - 1.25 * sd), mn, trust), cur), hi = max(mix(min(mx, mean + 1.25 * sd), mx, trust), cur);
    float widen = trust * (0.25 + clamp(1.0 / s - 1.0, 0.0, 3.0));
    vec3 bc = 0.5 * (lo + hi), be = 0.5 * (hi - lo) * (1.0 + widen);
    vec3 h = clipBox(toY(histCR(puv)), bc - be, bc + be);
    res = mix(h, cur, alpha);
    // blend in linear HDR (an average in the compressed space is biased dark against the still accumulation); keep the
    // compressed-space blend where the current frame is far brighter (firefly-like highlights do not flash)
    vec3 lin = mix(fromY(h), fromY(cur), alpha);
    float k = smoothstep(0.5, 0.9, max(cur.x, h.x));
    res = mix(toY(lin), res, k);
  }
  vec3 o = fromY(res);
  if (any(isnan(o)) || any(isinf(o))) o = fromY(cur);
  fragColor = vec4(o, grain);
  fragAux = vec4(tNear, 0.0, 0.0, 1.0);
}
`;

export const SCENE_DISPLAY_FRAGMENT = /* glsl */ `
precision highp float;
uniform sampler2D uAccum;
uniform vec2 uUvScale;     // internal viewport / target size
uniform vec2 uUvMax;       // clamp to avoid bleeding past the internal viewport
uniform vec2 uOutRes;
uniform float uGrainSeed;
uniform int uTonemap;      // 0 ACES fitted (default), 1 Khronos PBR Neutral (the GSL viewer's)
out vec4 fragColor;
float h12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
// Catmull-Rom bicubic in 9 bilinear taps (after Jimenez / TheRealMJP). Tap positions are clamped to the internal
// viewport (texel centres 0.5 .. uUvMax) so nothing outside it bleeds in; the result is clamped to the 2x2 texel
// neighbourhood (no negative-lobe ringing around bright HDR highlights).
vec4 catmullRom(vec2 uv) {
  vec2 ts = vec2(textureSize(uAccum, 0));
  vec2 lo = 0.5 / ts;
  vec2 sp = uv * ts;
  vec2 t1 = floor(sp - 0.5) + 0.5;
  vec2 f = sp - t1;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 p0 = clamp((t1 - 1.0) / ts, lo, uUvMax);
  vec2 p3 = clamp((t1 + 2.0) / ts, lo, uUvMax);
  vec2 p12 = clamp((t1 + w2 / w12) / ts, lo, uUvMax);
  vec4 r = (texture(uAccum, vec2(p0.x, p0.y)) * w0.x + texture(uAccum, vec2(p12.x, p0.y)) * w12.x + texture(uAccum, vec2(p3.x, p0.y)) * w3.x) * w0.y
         + (texture(uAccum, vec2(p0.x, p12.y)) * w0.x + texture(uAccum, vec2(p12.x, p12.y)) * w12.x + texture(uAccum, vec2(p3.x, p12.y)) * w3.x) * w12.y
         + (texture(uAccum, vec2(p0.x, p3.y)) * w0.x + texture(uAccum, vec2(p12.x, p3.y)) * w12.x + texture(uAccum, vec2(p3.x, p3.y)) * w3.x) * w3.y;
  ivec2 mx = ivec2(uUvMax * ts);   // last texel of the internal viewport
  ivec2 b = clamp(ivec2(t1 - 0.5), ivec2(0), mx);
  ivec2 b1 = min(b + 1, mx);
  vec4 c00 = texelFetch(uAccum, b, 0), c10 = texelFetch(uAccum, ivec2(b1.x, b.y), 0);
  vec4 c01 = texelFetch(uAccum, ivec2(b.x, b1.y), 0), c11 = texelFetch(uAccum, b1, 0);
  return clamp(r, min(min(c00, c10), min(c01, c11)), max(max(c00, c10), max(c01, c11)));
}
// ACES fitted (Stephen Hill)
vec3 aces(vec3 c) {
  const mat3 I = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
  const mat3 O = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
  c = I * c;
  vec3 a = c * (c + 0.0245786) - 0.000090537;
  vec3 b = c * (0.983729 * c + 0.4329510) + 0.238081;
  return clamp(O * (a / b), 0.0, 1.0);
}
// Khronos PBR Neutral: identity up to 0.76, then a hue-preserving shoulder
vec3 pbrNeutral(vec3 c) {
  float x = min(c.r, min(c.g, c.b));
  float off = x < 0.08 ? x - 6.25 * x * x : 0.04;
  c -= off;
  float peak = max(c.r, max(c.g, c.b));
  if (peak < 0.76) return c;
  float d = 0.24;
  float np = 1.0 - d * d / (peak + d - 0.76);
  c *= np / peak;
  float g = 1.0 - 1.0 / (0.15 * (peak - np) + 1.0);
  return clamp(mix(c, vec3(np), g), 0.0, 1.0);
}
void main() {
  vec2 uv = gl_FragCoord.xy / uOutRes * uUvScale;
  // reduced internal resolution (adaptive scale while moving): Catmull-Rom upscale, else a plain 1:1 fetch
  vec4 a = (uUvScale.x < 0.999 || uUvScale.y < 0.999) ? catmullRom(uv) : texture(uAccum, min(uv, uUvMax));
  vec3 c = uTonemap == 1 ? pbrNeutral(max(a.rgb, 0.0)) : aces(max(a.rgb, 0.0));
  c = pow(c, vec3(1.0 / 2.2));
  // film grain: luminance-weighted, strongest in mid-tones
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float g = h12(gl_FragCoord.xy + fract(uGrainSeed * 0.6180339) * 1000.0) + h12(gl_FragCoord.xy * 1.731 + fract(uGrainSeed * 0.381966) * 1000.0) - 1.0;
  c += g * clamp(a.a, 0.0, 1.0) * (0.15 + 1.6 * l * (1.0 - l));
  // triangular dither (1 LSB of 8-bit) to kill banding
  float d = h12(gl_FragCoord.xy + 71.3 + uGrainSeed) + h12(gl_FragCoord.xy * 0.913 + 13.7 + uGrainSeed) - 1.0;
  c += d / 255.0;
  fragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
`;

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
    ENGINE_PIPELINE,
  ].join("\n");
  return { source, features, paramUniforms };
}

// Quality presets, explicit budgets (tuned for 1920x1080 at 60 fps on a discrete RTX laptop GPU in high while moving).
//   steps / shadowSteps           still (accumulating) primary / shadow march caps
//   movingSteps / movingShadowSteps   caps while the camera / params / time change (single samples, adaptive scale)
//   aoTaps                        ENGINE_AO_TAPS (compile-time; ultra's moving frames use the high program's taps)
//   resScale                      internal resolution of still frames (1 = full drawing buffer)
//   movingMinScale / movingMaxScale   range of the adaptive internal scale while moving
//   eps / movingEps               primary hit epsilon in pixel footprints
//   maxSamples                    accumulation stops here (no GPU work once converged)
//   priorWeight                   weight of the deterministic first still frame (avoids a flash of 1-spp noise)
//   ultra: bounces, secSteps (bounce-ray march cap), fireflyClamp
// Step rule: a model's scene.maxSteps / scene.shadowSteps say how many steps its field needs (the sandworm's
// under-estimating field declares 400 / 96; most models 160-220 / 48-80). Every preset number is a cap on top of that:
// effective = min(preset value, model value). So high/ultra still run the model's own maxSteps (up to 400), and a model
// that declares fewer steps than a preset never gets more than it asked for (moving included).
export const SCENE_QUALITY_PRESETS = Object.freeze({
  draft: Object.freeze({ defines: { ENGINE_QUALITY: 0, ENGINE_AO_TAPS: 3, ENGINE_NO_BUMP: 1, QUALITY_LOW: 1 }, aoTaps: 3,
    steps: 160, shadowSteps: 32, movingSteps: 128, movingShadowSteps: 24, resScale: 1, movingMinScale: 0.4, movingMaxScale: 1,
    eps: 1.5, movingEps: 2.0, maxSamples: 64, priorWeight: 0 }),
  high: Object.freeze({ defines: { ENGINE_QUALITY: 1, ENGINE_AO_TAPS: 5 }, aoTaps: 5,
    steps: 400, shadowSteps: 64, movingSteps: 240, movingShadowSteps: 40, resScale: 1, movingMinScale: 0.5, movingMaxScale: 1,
    eps: 0.75, movingEps: 1.25, maxSamples: 256, priorWeight: 2 }),
  ultra: Object.freeze({ defines: { ENGINE_QUALITY: 2, ENGINE_AO_TAPS: 5 }, aoTaps: 5,
    steps: 400, shadowSteps: 64, movingSteps: 240, movingShadowSteps: 40, resScale: 1, movingMinScale: 0.5, movingMaxScale: 1,
    eps: 0.75, movingEps: 1.25, maxSamples: 1024, priorWeight: 4,
    bounces: 2, secSteps: 160, fireflyClamp: 16 }),
});

export function normalizeSceneQuality(q) {
  q = String(q ?? "").toLowerCase();
  if (q === "low") return "draft";
  return Object.prototype.hasOwnProperty.call(SCENE_QUALITY_PRESETS, q) ? q : "high";
}
