// Reservoir passes of ReSTIR DI (Bitterli et al. 2020, "Spatiotemporal reservoir resampling for real-time ray tracing
// with dynamic direct lighting"), as fragment passes over float reservoir textures.
// Reservoir texture pair (rgba32f): R0 = (light index, W, M, visibility of the last final ray), R1 = (u.x, u.y, 0, 0);
// index -1 = empty. W is the unbiased contribution weight: (1 / pHat(y)) * (wsum / M) (or wsum / Z, RESTIR_UNBIASED).
//
//   RIS_GLSL      initial candidates (streaming RIS over uCandidates power-sampled lights, target = luminance of the
//                 unshadowed BRDF * radiance), optional visibility ray for the survivor, then temporal reuse: the
//                 reservoir of the reprojected pixel (G2 motion; rejected on a depth or normal mismatch), its M capped
//                 at uMCap * uCandidates, is merged with the sample re-evaluated at this pixel's surface and the
//                 lights' current state.
//   SPATIAL_GLSL  spatial reuse over uSpatialSamples random neighbours inside uSpatialRadius px (normal within ~25 deg,
//                 depth within 10 %), the final visibility ray, shading: demodulated diffuse and specular illumination
//                 for the denoiser, and the reservoir that the next frame's temporal pass reads (W = 0 when the final
//                 ray was blocked: visibility reuse).
//                 RESTIR_PLAIN: no reservoirs; uPlainSamples independent power-sampled lights with a shadow ray each
//                 (the comparison baseline). The reference accumulates the same estimator with RESTIR_AREA and RIS
//                 over uPlainCandidates candidates per ray.
// Bias (documented in docs/RESTIR.md):
//   default (biased): 1/M normalisation. Neighbours whose surface cannot see the chosen light still count in M, which
//     darkens penumbrae and contact regions slightly; the normal / depth tests bound it. One shadow ray per pass.
//   RESTIR_UNBIASED: contribution-count MIS (1/Z, the paper's Algorithm 6): a neighbour counts only if the chosen
//     sample has a non-zero target at ITS surface, visibility included (one extra shadow ray per merged neighbour;
//     the temporal neighbour is the same surface point, so its visibility equals the final ray's).

export const RIS_GLSL = /* glsl */ `
uniform sampler2D uPG1;
uniform sampler2D uPG2;
uniform sampler2D uPRes0;
uniform sampler2D uPRes1;
uniform int   uCandidates;
uniform float uMCap;
uniform float uTemporal;
uniform vec2  uPrevLightOffset;   // uLightOffset of the previous frame

void main() {
  ivec2 lp = ivec2(gl_FragCoord.xy);
  ivec2 px = rsLightPx(lp);
  fragColor = vec4(-1.0, 0.0, 0.0, 0.0);
  fragAux = vec4(0.0);
  RsSurf s;
  if (!rsSurface(px, s)) return;
  gRng = enginePcg(uint(lp.x) ^ enginePcg(uint(lp.y) ^ enginePcg(uint(uFrame) * 3u + 0x51ed270bu)));
  gPixel = 2.0 * uTanHalfFov / uRes.y;
  // ---- initial candidates
  RsSample sel = rsEval(s, -1, vec2(0.0));
  float wsum = 0.0;
  for (int i = ENGINE_ZERO; i < uCandidates; i++) {
    float pdf;
    int li = rsPickLight(pdf);
    RsSample y = rsEval(s, li, engineRand2());
    float w = pdf > 0.0 ? y.pHat / pdf : 0.0;
    wsum += w;
    if (engineRand() * wsum < w) sel = y;
  }
  float M = float(uCandidates);
  float W = sel.pHat > 0.0 ? wsum / (M * sel.pHat) : 0.0;
#ifdef RESTIR_INIT_VIS
  if (W > 0.0 && W * sel.pHat * rsExposure(px) >= uShadowMinContribution
    && rsShadow(s.p, s.n, s.t, sel.l, sel.reach, sel.tanR) <= 0.0) W = 0.0;
#endif
  // ---- temporal reuse
  vec4 g2 = texelFetch(uG2, px, 0);
  ivec2 pp = ivec2(floor(g2.yz));
  if (uTemporal > 0.5 && all(greaterThanEqual(pp, ivec2(0))) && all(lessThan(pp, ivec2(uRes)))) {
    // the previous frame's lighting pixel over pp and the G-buffer pixel it stood for (lightScale 1: both are pp)
    ivec2 pl = pp, pg = pp;
    if (uLightStep > 1) {
      pl = min(pp / uLightStep, textureSize(uPRes0, 0) - 1);
      pg = min(pl * uLightStep + ivec2(uPrevLightOffset), ivec2(uRes) - 1);
    }
    float pt = texelFetch(uPG2, pg, 0).x;
    vec3 pn = rsOctDec(texelFetch(uPG1, pg, 0).xy);
    vec4 r0 = texelFetch(uPRes0, pl, 0);
    float Mp = min(r0.z, uMCap * M);
    if (pt < RS_MISS * 0.5 && abs(pt - g2.w) < 0.05 * g2.w && dot(pn, s.n) > 0.9 && Mp > 0.0 && r0.x >= 0.0) {
      RsSample y = rsEval(s, int(r0.x + 0.5), texelFetch(uPRes1, pl, 0).xy);
      float wp = y.pHat * r0.y * Mp;
      float ws = sel.pHat * W * M + wp;
      if (engineRand() * ws < wp) sel = y;
      float Z = M + Mp;
#ifdef RESTIR_UNBIASED
      if (dot(pn, sel.l) <= 0.0) Z = M;   // the previous surface could not have produced this sample
#endif
      W = sel.pHat > 0.0 ? ws / (Z * sel.pHat) : 0.0;
      M += Mp;
    }
  }
  if (isnan(W) || isinf(W)) W = 0.0;
  fragColor = vec4(float(sel.idx), W, M, 0.0);
  fragAux = vec4(sel.u, 0.0, 0.0);
}
`;

export const SPATIAL_GLSL = /* glsl */ `
layout(location = 2) out vec4 fragG2;
layout(location = 3) out vec4 fragG3;
uniform sampler2D uRes0;
uniform sampler2D uRes1;
uniform int   uSpatialSamples;
uniform float uSpatialRadius;
uniform float uFinal;          // 1: last spatial pass (final visibility ray + shading)
uniform int   uPlainSamples;
uniform int   uPlainCandidates;
uniform float uIllumClamp;
#define RS_MAXN 8

void main() {
  ivec2 lp = ivec2(gl_FragCoord.xy);
  ivec2 px = rsLightPx(lp);
  fragColor = vec4(-1.0, 0.0, 0.0, 0.0);
  fragAux = vec4(0.0);
  fragG2 = vec4(0.0);
  fragG3 = vec4(0.0);
  RsSurf s;
  if (!rsSurface(px, s)) return;
  gRng = enginePcg(uint(lp.x) ^ enginePcg(uint(lp.y) ^ enginePcg(uint(uFrame) * 3u + 0x2545f491u + uint(uFinal))));
  float expo = rsExposure(px);
  gPixel = 2.0 * uTanHalfFov / uRes.y;
  vec3 dif = vec3(0.0), spc = vec3(0.0);
#ifdef RESTIR_PLAIN
  for (int j = ENGINE_ZERO; j < uPlainSamples; j++) {
    // uPlainCandidates == 1: one power-sampled light. > 1 (reference): RIS over that many candidates first, which
    // is still unbiased (weight wsum / (K pHat)) and converges much faster
    RsSample y = rsEval(s, -1, vec2(0.0));
    float wsum = 0.0;
    for (int i = ENGINE_ZERO; i < uPlainCandidates; i++) {
      float pdf;
      int li = rsPickLight(pdf);
      RsSample c = rsEval(s, li, engineRand2());
      float w = pdf > 0.0 ? c.pHat / pdf : 0.0;
      wsum += w;
      if (engineRand() * wsum < w) y = c;
    }
    if (y.pHat > 0.0) {
      float k = wsum / (float(uPlainCandidates) * y.pHat);
      if (k * y.pHat * expo >= uShadowMinContribution) k *= rsShadow(s.p, s.n, s.t, y.l, y.reach, y.tanR);
      dif += y.dif * k; spc += y.spc * k;
    }
  }
  dif /= float(uPlainSamples); spc /= float(uPlainSamples);
#else
  vec4 r0 = texelFetch(uRes0, lp, 0);
  RsSample sel = rsEval(s, r0.x < 0.0 ? -1 : int(r0.x + 0.5), texelFetch(uRes1, lp, 0).xy);
  float M = r0.z, Z = r0.z;
  float wsum = sel.pHat * r0.y * M;
  // neighbours kept for the contribution count (RESTIR_UNBIASED)
  vec3 nbP[RS_MAXN], nbN[RS_MAXN];
  float nbM[RS_MAXN], nbT[RS_MAXN];
  int nn = 0;
  for (int k = ENGINE_ZERO; k < uSpatialSamples; k++) {
    float rr = uSpatialRadius * sqrt(engineRand()), a = 6.28318531 * engineRand();
    ivec2 q = lp + ivec2(round(rr * vec2(cos(a), sin(a))));   // lighting pixels (uSpatialRadius too)
    if (q == lp || any(lessThan(q, ivec2(0))) || any(greaterThanEqual(q, textureSize(uRes0, 0)))) continue;
    ivec2 qg = rsLightPx(q);
    float qt = texelFetch(uG2, qg, 0).x;
    if (qt >= RS_MISS * 0.5 || abs(qt - s.t) > 0.1 * s.t) continue;
    vec3 qn = rsOctDec(texelFetch(uG1, qg, 0).xy);
    if (dot(qn, s.n) < 0.9) continue;
    vec4 q0 = texelFetch(uRes0, q, 0);
    if (q0.z <= 0.0 || q0.x < 0.0) continue;
    RsSample y = rsEval(s, int(q0.x + 0.5), texelFetch(uRes1, q, 0).xy);
    float w = y.pHat * q0.y * q0.z;
    wsum += w; M += q0.z;
    if (engineRand() * wsum < w) sel = y;
#ifdef RESTIR_UNBIASED
    nbP[nn] = uCamPos + rsRay(vec2(qg) + 0.5) * qt; nbN[nn] = qn; nbM[nn] = q0.z; nbT[nn] = qt;
    nn++;
#else
    Z += q0.z;
#endif
  }
  // rays: one per merged neighbour (RESTIR_UNBIASED: does the chosen sample light the neighbour's surface?), then the
  // final visibility ray at this pixel. One rsShadow() call site.
  float vis = 1.0;
  for (int j = ENGINE_ZERO; j <= nn; j++) {
    bool last = j == nn;
    vec3 P = s.p, N = s.n, l = sel.l;
    float T = s.t, reach = sel.reach, tanR = sel.tanR;
#ifdef RESTIR_UNBIASED
    // every pass ends with the visibility ray: a reservoir may only keep samples its own surface can see, or the
    // next pass's contribution count (which tests exactly that) would undercount
    bool lit = sel.pHat > 0.0;
#else
    // (a sample whose whole unshadowed contribution is negligible is shaded without its ray)
    bool lit = sel.pHat > 0.0 && (!last || uFinal > 0.5) && wsum * expo >= uShadowMinContribution * Z;
#endif
#ifdef RESTIR_UNBIASED
    if (!last) {
      vec3 E;
      P = nbP[j]; N = nbN[j]; T = nbT[j];
      lit = lit && rsLight(sel.idx, sel.u, P, l, reach, E, tanR) && dot(N, l) > 0.0;
    }
#endif
    float vj = lit ? rsShadow(P, N, T, l, reach, tanR) : (last ? 1.0 : 0.0);
    if (last) vis = vj;
#ifdef RESTIR_UNBIASED
    else if (vj > 0.0) Z += nbM[j];
#endif
  }
  float W = sel.pHat > 0.0 && Z > 0.0 ? wsum / (Z * sel.pHat) : 0.0;
  if (isnan(W) || isinf(W)) W = 0.0;
  dif = sel.dif * (vis * W); spc = sel.spc * (vis * W);
  fragColor = vec4(float(sel.idx), vis > 0.0 ? W : 0.0, M, vis);
  fragAux = vec4(sel.u, 0.0, 0.0);
#endif
  // per-frame clamp of the demodulated illumination (fireflies from near-singular samples)
  float mx = max(max(dif.r, dif.g), max(dif.b, max(spc.r, max(spc.g, spc.b))));
  if (mx > uIllumClamp) { dif *= uIllumClamp / mx; spc *= uIllumClamp / mx; }
  fragG2 = vec4(dif, 1.0);
  fragG3 = vec4(spc, 1.0);
}
`;

// Resolve pass of half-resolution lighting (lightScale 0.5): full-resolution demodulated illumination from the
// lighting grid. Each pixel looks at the 4 lighting pixels around it, weights them by bilinear distance, normal and
// plane distance of the G-buffer pixel each one stood for this frame (joint bilateral), picks ONE of them
// stochastically by weight and re-shades that reservoir's sample (light, u, W, stored visibility) with its own
// surface: f_here(y) * W_y is an unbiased estimate wherever the two surfaces see the same lights, and normals,
// roughness and highlights stay at full resolution. No ray. Without a valid neighbour the nearest one is used.
// uReshade 0 (mode 'plain': no reservoirs): the weighted average of the neighbours' illumination instead.
export const RESOLVE_GLSL = /* glsl */ `
uniform sampler2D uRes0;
uniform sampler2D uRes1;
uniform sampler2D uLDif;
uniform sampler2D uLSpc;
uniform float uReshade;
uniform float uResolveTaps;   // 4: re-shade every accepted neighbour (weighted); 1: one stochastic pick
uniform float uIllumClamp;

void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  fragColor = vec4(0.0);
  fragAux = vec4(0.0);
  RsSurf s;
  if (!rsSurface(px, s)) return;
  gRng = enginePcg(uint(px.x) ^ enginePcg(uint(px.y) ^ enginePcg(uint(uFrame) * 3u + 0x7f4a7c15u)));
  gPixel = 2.0 * uTanHalfFov / uRes.y;
  ivec2 lsz = textureSize(uRes0, 0);
  vec2 f = (vec2(px) - uLightOffset) * 0.5;
  ivec2 j0 = ivec2(floor(f));
  vec2 fr = f - vec2(j0);
  float tol = s.t * gPixel * 3.0 + 1e-4;
  float wsum = 0.0, wbBest = -1.0;
  ivec2 pick = clamp(j0, ivec2(0), lsz - 1), nearest = pick;
  vec3 dif = vec3(0.0), spc = vec3(0.0);
  for (int k = ENGINE_ZERO; k < 4; k++) {
    ivec2 o = ivec2(k & 1, k >> 1);
    ivec2 j = j0 + o;
    if (any(lessThan(j, ivec2(0))) || any(greaterThanEqual(j, lsz))) continue;
    float wb = (o.x == 1 ? fr.x : 1.0 - fr.x) * (o.y == 1 ? fr.y : 1.0 - fr.y) + 0.02;
    if (wb > wbBest) { wbBest = wb; nearest = j; }
    ivec2 g = rsLightPx(j);
    float qt = texelFetch(uG2, g, 0).x;
    if (qt >= RS_MISS * 0.5) continue;
    vec3 qn = rsOctDec(texelFetch(uG1, g, 0).xy);
    float pd = dot(s.n, uCamPos + rsRay(vec2(g) + 0.5) * qt - s.p) / tol;
    float cn = max(dot(qn, s.n), 0.0);
    float w = wb * exp(-pd * pd) * (cn * cn) * (cn * cn) * (cn * cn) * (cn * cn);
    if (w < 1e-4) continue;
    wsum += w;
    if (uReshade > 0.5 && uResolveTaps > 1.5) {
      vec4 r0 = texelFetch(uRes0, j, 0);
      if (r0.x >= 0.0 && r0.y > 0.0) {
        RsSample y = rsEval(s, int(r0.x + 0.5), texelFetch(uRes1, j, 0).xy);
        dif += y.dif * (r0.y * r0.w * w); spc += y.spc * (r0.y * r0.w * w);
      }
    }
    else if (uReshade > 0.5) { if (engineRand() * wsum < w) pick = j; }
    else { dif += texelFetch(uLDif, j, 0).rgb * w; spc += texelFetch(uLSpc, j, 0).rgb * w; }
  }
  if (wsum <= 0.0) pick = nearest;
  if (uReshade > 0.5 && uResolveTaps > 1.5 && wsum > 0.0) { dif /= wsum; spc /= wsum; }
  else if (uReshade > 0.5) {
    vec4 r0 = texelFetch(uRes0, pick, 0);
    if (r0.x >= 0.0 && r0.y > 0.0) {
      RsSample y = rsEval(s, int(r0.x + 0.5), texelFetch(uRes1, pick, 0).xy);
      dif = y.dif * (r0.y * r0.w); spc = y.spc * (r0.y * r0.w);
    }
  } else if (wsum > 0.0) { dif /= wsum; spc /= wsum; }
  else { dif = texelFetch(uLDif, pick, 0).rgb; spc = texelFetch(uLSpc, pick, 0).rgb; }
  float mx = max(max(dif.r, dif.g), max(dif.b, max(spc.r, max(spc.g, spc.b))));
  if (mx > uIllumClamp) { dif *= uIllumClamp / mx; spc *= uIllumClamp / mx; }
  if (any(isnan(dif)) || any(isnan(spc))) { dif = vec3(0.0); spc = vec3(0.0); }
  fragColor = vec4(dif, 1.0);
  fragAux = vec4(spc, 1.0);
}
`;
