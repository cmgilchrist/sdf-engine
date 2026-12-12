// Shared shader prelude: the fullscreen vertex shader, engine uniforms, hashes, per-ray globals.

// fullscreen triangle
export const VERTEX_SHADER = /* glsl */ `
in vec3 position;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

// engine-owned uniforms of the accumulation program (set by engine/render/renderer.js)
export const ENGINE_UNIFORMS_GLSL = /* glsl */ `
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

// hashes, value noise / fbm with analytic derivatives, smin/smax (available to model GLSL)
export const ENGINE_NOISE_GLSL = /* glsl */ `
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

// per-ray globals (gPixel, gRayT, gRayS, gPass) and engineBoxClip()
export const ENGINE_GLOBALS_GLSL = /* glsl */ `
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
