// engine/matlayer: procedural noise library (GLSL ES 3.00), `ml_` prefix. Evaluated at the 3D hit point (world or link
// space), so there are no seams and no stretch on any SDF surface.
//   hashing      ml_pcg3 (integer PCG3D, Jarzynski & Olano 2020): identical on every GPU, no fract(sin()) banding
//   bases        ml_value (quintic value noise), ml_gradient (Perlin gradient noise), ml_simplex (3D simplex); all ~[-1, 1]
//   fractals     ml_fbm{Value,Gradient,Simplex}(p, oct, lacunarity, gain, fw), ml_ridged(p, oct, lacunarity, gain, fw)
//   cellular     ml_worley(p, jitter) -> (F1, F2, cell id, distance to the cell border)
// Band limit: every fractal takes fw = the pixel footprint in units of p (footprint in metres x frequency). Octaves
// whose period falls under ~2 pixels fade out, so procedural detail does not shimmer under motion (the analytic
// counterpart of mip mapping). Pass 0.0 to disable.
// Lipschitz constants (per unit of p; used by displace.js, checked numerically in test/matlayer.test.mjs):
//   ML_VALUE_LIP = 2 * 1.875 * sqrt(3): lattice values in [-1, 1] (difference <= 2), quintic fade slope <= 1.875, 3 axes.

export const ML_VALUE_LIP = 2 * 1.875 * Math.sqrt(3);

export const ML_NOISE_GLSL = /* glsl */ `
// ================================================================ engine/matlayer noise
uvec3 ml_pcg3(uvec3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
vec3 ml_h3(ivec3 i) { return vec3(ml_pcg3(uvec3(i))) * (1.0 / 4294967296.0); }
float ml_h1(ivec3 i) { return float(ml_pcg3(uvec3(i)).x) * (1.0 / 4294967296.0); }
vec3 ml_g3(ivec3 i) { return normalize(ml_h3(i) * 2.0 - 1.0 + 1e-6); }
const mat3 ML_ROT = mat3(0.00, 0.80, 0.60, -0.80, 0.36, -0.48, -0.60, -0.48, 0.64);   // octave rotation (orthonormal)

// value noise in [-1, 1], quintic fade (C2)
float ml_value(vec3 x) {
  vec3 fl = floor(x); ivec3 i = ivec3(fl); vec3 w = x - fl;
  vec3 u = w * w * w * (w * (w * 6.0 - 15.0) + 10.0);
  return 2.0 * mix(mix(mix(ml_h1(i), ml_h1(i + ivec3(1, 0, 0)), u.x), mix(ml_h1(i + ivec3(0, 1, 0)), ml_h1(i + ivec3(1, 1, 0)), u.x), u.y),
                   mix(mix(ml_h1(i + ivec3(0, 0, 1)), ml_h1(i + ivec3(1, 0, 1)), u.x), mix(ml_h1(i + ivec3(0, 1, 1)), ml_h1(i + ivec3(1, 1, 1)), u.x), u.y), u.z) - 1.0;
}
// gradient (Perlin) noise in ~[-1, 1], quintic fade
float ml_gradient(vec3 x) {
  vec3 fl = floor(x); ivec3 i = ivec3(fl); vec3 w = x - fl;
  vec3 u = w * w * w * (w * (w * 6.0 - 15.0) + 10.0);
  float a = dot(ml_g3(i), w), b = dot(ml_g3(i + ivec3(1, 0, 0)), w - vec3(1, 0, 0));
  float c = dot(ml_g3(i + ivec3(0, 1, 0)), w - vec3(0, 1, 0)), d = dot(ml_g3(i + ivec3(1, 1, 0)), w - vec3(1, 1, 0));
  float e = dot(ml_g3(i + ivec3(0, 0, 1)), w - vec3(0, 0, 1)), f = dot(ml_g3(i + ivec3(1, 0, 1)), w - vec3(1, 0, 1));
  float g = dot(ml_g3(i + ivec3(0, 1, 1)), w - vec3(0, 1, 1)), h = dot(ml_g3(i + ivec3(1, 1, 1)), w - vec3(1, 1, 1));
  return 1.5 * mix(mix(mix(a, b, u.x), mix(c, d, u.x), u.y), mix(mix(e, f, u.x), mix(g, h, u.x), u.y), u.z);
}
// 3D simplex noise in ~[-1, 1] (skewed tetrahedral lattice, 4 corners instead of 8; r^2 = 0.5 kernel, C1 everywhere)
float ml_simplex(vec3 p) {
  vec3 s = floor(p + dot(p, vec3(1.0 / 3.0)));
  vec3 x0 = p - s + dot(s, vec3(1.0 / 6.0));
  vec3 e = step(vec3(0.0), x0 - x0.yzx);
  vec3 i1 = e * (1.0 - e.zxy), i2 = 1.0 - e.zxy * (1.0 - e);
  vec3 x1 = x0 - i1 + 1.0 / 6.0, x2 = x0 - i2 + 1.0 / 3.0, x3 = x0 - 0.5;
  ivec3 i = ivec3(s);
  vec4 w = max(0.5 - vec4(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), 0.0);
  w *= w; w *= w;
  return 76.0 * dot(w, vec4(dot(ml_g3(i), x0), dot(ml_g3(i + ivec3(i1)), x1), dot(ml_g3(i + ivec3(i2)), x2), dot(ml_g3(i + 1), x3)));
}

// fractal sums, normalised by the full amplitude sum (so a band-limited octave fades to the mean instead of rescaling)
float ml_fbmNorm(int oct, float gain) { return abs(gain - 1.0) < 1e-4 ? float(oct) : (1.0 - pow(gain, float(oct))) / (1.0 - gain); }
float ml_bandK(float fw) { return 1.0 - smoothstep(0.25, 0.7, fw); }
#define ML_FBM(NAME, BASIS) \\
float NAME(vec3 p, int oct, float lac, float gain, float fw) { \\
  float s = 0.0, a = 1.0; \\
  for (int i = ENGINE_ZERO; i < oct; i++) { \\
    float k = ml_bandK(fw); \\
    if (k <= 0.0) break; \\
    s += a * k * BASIS(p); a *= gain; fw *= lac; p = ML_ROT * p * lac + vec3(17.1, 3.7, 9.3); \\
  } \\
  return s / ml_fbmNorm(oct, gain); \\
}
ML_FBM(ml_fbmValue, ml_value)
ML_FBM(ml_fbmGradient, ml_gradient)
ML_FBM(ml_fbmSimplex, ml_simplex)
// ridged multifractal in [0, 1] (1 on the ridges), gradient-noise basis
float ml_ridged(vec3 p, int oct, float lac, float gain, float fw) {
  float s = 0.0, a = 1.0, w = 1.0;
  for (int i = ENGINE_ZERO; i < oct; i++) {
    float k = ml_bandK(fw);
    if (k <= 0.0) break;
    float r = 1.0 - abs(ml_gradient(p)); r *= r;
    s += a * k * r * w; w = clamp(r * 1.5, 0.0, 1.0); a *= gain; fw *= lac; p = ML_ROT * p * lac + vec3(17.1, 3.7, 9.3);
  }
  return s / ml_fbmNorm(oct, gain);
}

// Worley / Voronoi cells: x = F1, y = F2 (euclidean, cell units), z = id of the nearest cell in [0, 1), w = distance to the
// border between the two nearest cells (0 on the edges). jitter 0 = regular grid, 1 = fully random feature points.
vec4 ml_worley(vec3 x, float jitter) {
  vec3 fl = floor(x); ivec3 i = ivec3(fl); vec3 f = x - fl;
  float d1 = 1e9, d2 = 1e9, id = 0.0; vec3 r1 = vec3(0.0), r2 = vec3(1.0);
  for (int k = ENGINE_ZERO; k < 27; k++) {
    ivec3 g = ivec3(k % 3, (k / 3) % 3, k / 9) - 1;
    vec3 h = ml_h3(i + g);
    vec3 r = vec3(g) + 0.5 + (h - 0.5) * jitter - f;
    float d = dot(r, r);
    if (d < d1) { d2 = d1; r2 = r1; d1 = d; r1 = r; id = fract(h.x * 7.31 + h.y * 3.17 + h.z); }
    else if (d < d2) { d2 = d; r2 = r; }
  }
  vec3 dr = r2 - r1;
  return vec4(sqrt(d1), sqrt(d2), id, dot(0.5 * (r1 + r2), dr * inversesqrt(max(dot(dr, dr), 1e-12))));
}
`;
