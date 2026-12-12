// Ambient occlusion: N-tap AO along the normal (moving / draft) and the stochastic short AO ray (accumulating).

export const AO_TAPS_GLSL = /* glsl */ `
// N-tap ambient occlusion along the normal (5 taps; 3 in draft). Taps span the same distances (R/15 .. R*16/15,
// i.e. 0.02 .. 0.32 at the default R = 0.3; relative to scene.aoRadius at any scale) for any tap count, with
// per-distance falloff weights normalised to the 5-tap sum, so draft and high give the same mean occlusion. Tap
// distances are jittered per sample only while accumulating (it averages out); moving frames use fixed taps.
float engineAOJitter() { return uStochastic > 0.5 ? hash12(gl_FragCoord.xy + uSeed * 17.0) * 0.5 + 0.75 : 1.0; }
float engineAOTapH(int i, float jit) { return max(uAoRadius, 1e-3) * (float(i) / float(ENGINE_AO_TAPS - 1) + 1.0 / 15.0) * jit; }
float engineAOTapW(int i) { return pow(0.9, 4.0 * float(i) / float(ENGINE_AO_TAPS - 1)); }
float engineAOResolve(float occ, float wsum) { return clamp(1.0 - 0.45 * 4.0951 * (occ / wsum) / max(uAoRadius, 1e-3), 0.0, 1.0); }

`;

export const AO_RAY_GLSL = /* glsl */ `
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

`;
