// engine/core: Lipschitz-tracked field ops (GLSL ES 3.00). Needs SDFKIT_CORE first.
//
// A tracked field is vec2(f, L): f a field value, L an upper bound of |grad f| over the region. The safe sphere-tracing
// distance is f / L (kit_Ldist). Tracking L through the ops keeps every deformed / displaced field conservative without
// a global hand-tuned step scale (over-conservative scales waste steps, under-conservative ones overstep):
//   union / intersection / subtraction / smooth union (quadratic smin): L = max(La, Lb)
//     (each output is a monotone combination with partial derivatives in [0,1] summing to 1)
//   displacement f + A * g (g with Lipschitz Lg): L + |A| Lg ; scaling c * f: |c| L
//   domain deformation p -> q(p) with Jacobian norm J (kit_twistLip / kit_bendLip / kit_taperLip / kit_bulgeLip): L * J
// Noise Lipschitz bounds for the engine noise (core/noise.glsl.js; checked numerically in core/test):
//   KIT_NOISE_LIP  lab_noise (value noise, smoothstep fade): 1.5 per axis -> 1.5 sqrt(3)
//   KIT_FBM_LIP    lab_fbm (4 octaves, lacunarity 2.03, gain 0.5): sum 0.5^(i+1) 2.03^i * KIT_NOISE_LIP
export const KIT_LIPSCHITZ_GLSL = /* glsl */ `
// ================================================================ engine/core Lipschitz-tracked ops
#define KIT_NOISE_LIP 2.598076211
#define KIT_FBM_LIP 5.314239371
vec2 kit_L(float d) { return vec2(d, 1.0); }
vec2 kit_LU(vec2 a, vec2 b) { return vec2(min(a.x, b.x), max(a.y, b.y)); }
vec2 kit_LI(vec2 a, vec2 b) { return vec2(max(a.x, b.x), max(a.y, b.y)); }
vec2 kit_LS(vec2 a, vec2 b) { return vec2(max(a.x, -b.x), max(a.y, b.y)); }
vec2 kit_LSmin(vec2 a, vec2 b, float k) { return vec2(kit_smin(a.x, b.x, k), max(a.y, b.y)); }
vec2 kit_LSmax(vec2 a, vec2 b, float k) { return vec2(kit_smax(a.x, b.x, k), max(a.y, b.y)); }
vec2 kit_LDisp(vec2 a, float g, float amp, float lipG) { return vec2(a.x + amp * g, a.y + abs(amp) * lipG); }
vec2 kit_LScale(vec2 a, float c) { return vec2(c * a.x, abs(c) * a.y); }
vec2 kit_LDeform(vec2 a, float jac) { return vec2(a.x, a.y * jac); }
float kit_Ldist(vec2 a) { return a.x / max(a.y, 1.0); }
`;
