// Primary-ray pass: pipeline header (outputs, PCG RNG), clip ranges, over-relaxed sphere tracing with safe fallback,
// tetrahedral normals.

export const PIPELINE_HEADER_GLSL = /* glsl */ `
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

`;

export const MARCH_GLSL = /* glsl */ `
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

`;
