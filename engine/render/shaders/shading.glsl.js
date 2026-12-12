// Shading helpers: bump from fbm gradient, luminance clamp, sampling (cosine / cone), sun angle, primary-hit state.

export const SHADING_HELPERS_GLSL = /* glsl */ `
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

`;

export const HIT_STATE_GLSL = /* glsl */ `
float gHitT = 1e9;   // primary hit distance (1e9 on a miss), read by the optional atmosphere() pass
#ifdef ENGINE_COUNT
vec4 gCnt = vec4(0.0);   // debug: map() evals of this sample (x primary incl. refinement, y shadow, z other)
#endif

`;
