// Denoiser of the demodulated illumination (diffuse irradiance and specular radiance, filtered side by side), after
// SVGF (Schied et al. 2017, "Spatiotemporal variance-guided filtering"):
//   TEMPORAL_GLSL  temporal accumulation: the history is reprojected with the G-buffer motion (bilinear, each tap
//                  validated against the previous frame's depth and normal), blended with weight 1 / N (N = history
//                  length, capped at uMaxHistory), together with the first and second luminance moments. Variance
//                  comes from the moments; a history shorter than 4 frames uses the spatial 3x3 estimate instead.
//                  Variance-guided history: the reprojected colour is clamped to the current frame's 3x3 mean
//                  +- uClampK standard deviations (noisy input -> wide box -> long history; clean input, e.g. ReSTIR
//                  under moving lights -> tight box -> the history follows the lighting instead of ghosting).
//   ATROUS_GLSL    edge-avoiding a-trous wavelet iterations (step 1, 2, 4, ...; 3x3 or 5x5 B-spline taps) with
//                  edge-stopping on plane distance (depth), normal and variance-normalised luminance; the filtered
//                  variance steers the next iteration. The first iteration's output is the next frame's history.
// Targets: colour rgb + variance in alpha (diffuse, specular), moments (m1 dif, m2 dif, m1 spec, m2 spec), history length.
import { RESTIR_VIEW_UNIFORMS_GLSL, RESTIR_UTIL_GLSL } from './common.glsl.js';

export const TEMPORAL_FRAGMENT = RESTIR_VIEW_UNIFORMS_GLSL + RESTIR_UTIL_GLSL + /* glsl */ `
uniform sampler2D uDif;      // this frame's illumination (reservoir shading pass)
uniform sampler2D uSpc;
uniform sampler2D uPG1;      // previous frame: normal
uniform sampler2D uPG2;      // previous frame: hit distance
uniform sampler2D uHDif;     // history: colour + variance
uniform sampler2D uHSpc;
uniform sampler2D uHMom;
uniform sampler2D uHLen;
uniform float uMaxHistory;
uniform float uClampK;
uniform float uReset;        // 1: no history (first frame, resize, cut)
layout(location = 0) out vec4 oDif;
layout(location = 1) out vec4 oSpc;
layout(location = 2) out vec4 oMom;
layout(location = 3) out vec4 oLen;

void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  oDif = vec4(0.0); oSpc = vec4(0.0); oMom = vec4(0.0); oLen = vec4(0.0);
  vec4 g2 = texelFetch(uG2, px, 0);
  if (g2.x >= RS_MISS * 0.5) return;
  vec3 n = rsOctDec(texelFetch(uG1, px, 0).xy);
  vec3 cd = texelFetch(uDif, px, 0).rgb, cs = texelFetch(uSpc, px, 0).rgb;
  // 3x3 statistics of the current frame (clamp box, spatial variance fallback)
  ivec2 hi = ivec2(uRes) - 1;
  vec3 m1d = vec3(0.0), m2d = vec3(0.0), m1s = vec3(0.0), m2s = vec3(0.0);
  float l1d = 0.0, l2d = 0.0, l1s = 0.0, l2s = 0.0;
  for (int i = 0; i < 9; i++) {
    ivec2 q = clamp(px + ivec2(i % 3 - 1, i / 3 - 1), ivec2(0), hi);
    vec3 a = texelFetch(uDif, q, 0).rgb, b = texelFetch(uSpc, q, 0).rgb;
    m1d += a; m2d += a * a; m1s += b; m2s += b * b;
    float la = rsLum(a), lb = rsLum(b);
    l1d += la; l2d += la * la; l1s += lb; l2s += lb * lb;
  }
  m1d /= 9.0; m2d /= 9.0; m1s /= 9.0; m2s /= 9.0; l1d /= 9.0; l2d /= 9.0; l1s /= 9.0; l2s /= 9.0;
  // ---- reprojected history: bilinear, per-tap depth / normal validation
  vec4 hd = vec4(0.0), hs = vec4(0.0), hm = vec4(0.0);
  float hl = 0.0, wsum = 0.0;
  if (uReset < 0.5) {
    vec2 pf = g2.yz - 0.5;
    ivec2 b = ivec2(floor(pf));
    vec2 f = pf - vec2(b);
    for (int i = 0; i < 4; i++) {
      ivec2 q = b + ivec2(i & 1, i >> 1);
      if (any(lessThan(q, ivec2(0))) || any(greaterThan(q, hi))) continue;
      float pt = texelFetch(uPG2, q, 0).x;
      if (pt >= RS_MISS * 0.5 || abs(pt - g2.w) > 0.05 * g2.w) continue;
      if (dot(rsOctDec(texelFetch(uPG1, q, 0).xy), n) < 0.85) continue;
      float w = ((i & 1) == 1 ? f.x : 1.0 - f.x) * ((i >> 1) == 1 ? f.y : 1.0 - f.y);
      hd += texelFetch(uHDif, q, 0) * w; hs += texelFetch(uHSpc, q, 0) * w; hm += texelFetch(uHMom, q, 0) * w;
      hl += texelFetch(uHLen, q, 0).x * w; wsum += w;
    }
  }
  float len = 0.0;
  if (wsum > 0.01) { hd /= wsum; hs /= wsum; hm /= wsum; len = hl / wsum; }
  if (uClampK > 0.0 && len > 0.0) {
    vec3 sdd = sqrt(max(m2d - m1d * m1d, 0.0)), sds = sqrt(max(m2s - m1s * m1s, 0.0));
    vec3 ed = uClampK * sdd + 0.02 * m1d + 1e-4, es = uClampK * sds + 0.02 * m1s + 1e-4;
    vec3 hdc = clamp(hd.rgb, m1d - ed, m1d + ed), hsc = clamp(hs.rgb, m1s - es, m1s + es);
    // a history that had to move far is stale: shorten it so the new lighting takes over quickly
    float moved = max(rsLum(abs(hdc - hd.rgb)) / (rsLum(ed) + 1e-5), rsLum(abs(hsc - hs.rgb)) / (rsLum(es) + 1e-5));
    len *= 1.0 - 0.5 * clamp(moved, 0.0, 1.0);
    hd.rgb = hdc; hs.rgb = hsc;
  }
  float N = min(len + 1.0, max(uMaxHistory, 1.0));
  float a = 1.0 / N, am = max(a, 0.1);
  vec3 od = mix(hd.rgb, cd, a), os = mix(hs.rgb, cs, a);
  float ld = rsLum(cd), ls = rsLum(cs);
  vec4 mom = mix(hm, vec4(ld, ld * ld, ls, ls * ls), len > 0.0 ? am : 1.0);
  float vd = max(mom.y - mom.x * mom.x, 0.0), vs = max(mom.w - mom.z * mom.z, 0.0);
  if (N < 4.0) {
    // too little history for temporal moments: spatial estimate, boosted while the history is short
    float k = 4.0 / N;
    vd = max(vd, max(l2d - l1d * l1d, 0.0) * k); vs = max(vs, max(l2s - l1s * l1s, 0.0) * k);
  }
  oDif = vec4(od, vd); oSpc = vec4(os, vs); oMom = mom; oLen = vec4(N, 0.0, 0.0, 1.0);
}
`;

export const ATROUS_FRAGMENT = RESTIR_VIEW_UNIFORMS_GLSL + RESTIR_UTIL_GLSL + /* glsl */ `
uniform sampler2D uDif;      // colour + variance
uniform sampler2D uSpc;
uniform int   uStep;
uniform float uSigmaL;
uniform float uSigmaN;
uniform float uSigmaZ;
layout(location = 0) out vec4 oDif;
layout(location = 1) out vec4 oSpc;
#ifndef RESTIR_ATROUS_R
#define RESTIR_ATROUS_R 1
#endif

void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  vec4 cd = texelFetch(uDif, px, 0), cs = texelFetch(uSpc, px, 0);
  oDif = cd; oSpc = cs;
  float t = texelFetch(uG2, px, 0).x;
  if (t >= RS_MISS * 0.5) return;
  ivec2 hi = ivec2(uRes) - 1;
  vec3 n = rsOctDec(texelFetch(uG1, px, 0).xy);
  vec3 P = uCamPos + rsRay(vec2(px) + 0.5) * t;
  float foot = t * 2.0 * uTanHalfFov / uRes.y;
  // 3x3 Gaussian prefilter of the variance that normalises the luminance weight
  float vd = 0.0, vs = 0.0;
  for (int i = 0; i < 9; i++) {
    ivec2 o = ivec2(i % 3 - 1, i / 3 - 1);
    ivec2 q = clamp(px + o, ivec2(0), hi);
    float w = (o.x == 0 ? 0.5 : 0.25) * (o.y == 0 ? 0.5 : 0.25);
    vd += texelFetch(uDif, q, 0).a * w; vs += texelFetch(uSpc, q, 0).a * w;
  }
  float ld = rsLum(cd.rgb), ls = rsLum(cs.rgb);
  float kd = 1.0 / (uSigmaL * sqrt(max(vd, 0.0)) + 0.02 * ld + 1e-4), ks = 1.0 / (uSigmaL * sqrt(max(vs, 0.0)) + 0.02 * ls + 1e-4);
  vec3 sd = cd.rgb, ss = cs.rgb;
  float wd = 1.0, ws = 1.0, vsd = cd.a, vss = cs.a;
  const int R = RESTIR_ATROUS_R;
  for (int i = 0; i < (2 * R + 1) * (2 * R + 1); i++) {
    ivec2 o = ivec2(i % (2 * R + 1) - R, i / (2 * R + 1) - R);
    if (o == ivec2(0)) continue;
    ivec2 q = px + o * uStep;
    if (any(lessThan(q, ivec2(0))) || any(greaterThan(q, hi))) continue;
    float qt = texelFetch(uG2, q, 0).x;
    if (qt >= RS_MISS * 0.5) continue;
#if RESTIR_ATROUS_R == 1
    float h = (o.x == 0 ? 1.0 : 0.5) * (o.y == 0 ? 1.0 : 0.5);
#else
    float h = (o.x == 0 ? 1.0 : (abs(o.x) == 1 ? 0.6667 : 0.1667)) * (o.y == 0 ? 1.0 : (abs(o.y) == 1 ? 0.6667 : 0.1667));
#endif
    vec3 Pq = uCamPos + rsRay(vec2(q) + 0.5) * qt;
    float wn = pow(max(dot(n, rsOctDec(texelFetch(uG1, q, 0).xy)), 0.0), uSigmaN);
    float wz = exp(-abs(dot(n, Pq - P)) / (uSigmaZ * foot * (1.0 + 0.5 * length(vec2(o)) * float(uStep))));
    float w = h * wn * wz;
    vec4 qd = texelFetch(uDif, q, 0), qs = texelFetch(uSpc, q, 0);
    float w1 = w * exp(-abs(rsLum(qd.rgb) - ld) * kd), w2 = w * exp(-abs(rsLum(qs.rgb) - ls) * ks);
    sd += qd.rgb * w1; vsd += qd.a * w1 * w1; wd += w1;
    ss += qs.rgb * w2; vss += qs.a * w2 * w2; ws += w2;
  }
  oDif = vec4(sd / wd, vsd / (wd * wd));
  oSpc = vec4(ss / ws, vss / (ws * ws));
}
`;

// Compose: base + albedo * kd * diffuse + specular -> linear HDR colour + hit distance, in the layout of the engine's
// accumulation target (so the engine's TAA resolve and display passes take it as is). uAccBlend < 1 averages frames
// into uPrevAcc (reference / convergence tests). uView > 0 shows an intermediate buffer.
export const COMPOSE_FRAGMENT = RESTIR_VIEW_UNIFORMS_GLSL + RESTIR_UTIL_GLSL + /* glsl */ `
uniform sampler2D uG3;
uniform sampler2D uDif;
uniform sampler2D uSpc;
uniform sampler2D uAux;       // debug views: history length
uniform sampler2D uPrevAcc;
uniform float uAccBlend;
uniform float uGrain;
uniform int   uView;          // 0 final, 1 diffuse illumination, 2 specular, 3 albedo, 4 normal, 5 base, 6 variance, 7 history length
layout(location = 0) out vec4 fragColor;
layout(location = 1) out vec4 fragAux;

void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  vec4 g3 = texelFetch(uG3, px, 0);
  vec3 col = g3.rgb;
  RsSurf s;
  bool hit = rsSurface(px, s);
  vec4 d = texelFetch(uDif, px, 0), sp = texelFetch(uSpc, px, 0);
  if (hit) col += g3.a * (s.albedo * s.kd * d.rgb + sp.rgb);
  if (uView == 1) col = d.rgb * g3.a;
  else if (uView == 2) col = sp.rgb * g3.a;
  else if (uView == 3) col = s.albedo;
  else if (uView == 4) col = hit ? s.n * 0.5 + 0.5 : vec3(0.0);
  else if (uView == 5) col = g3.rgb;
  else if (uView == 6) col = vec3(sqrt(max(d.a, 0.0)), sqrt(max(sp.a, 0.0)), 0.0) * g3.a;
  else if (uView == 7) col = vec3(texelFetch(uAux, px, 0).x / 32.0);
  if (any(isnan(col)) || any(isinf(col))) col = vec3(0.0);
  col = clamp(col, 0.0, 256.0);
  if (uAccBlend < 1.0) col = mix(texelFetch(uPrevAcc, px, 0).rgb, col, uAccBlend);
  fragColor = vec4(col, uGrain);
  fragAux = vec4(min(s.t, RS_MISS), 0.0, 0.0, 1.0);
}
`;
