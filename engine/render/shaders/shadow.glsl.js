// Shadows: improved soft shadows (Quilez 2018), two-sided area-light penumbra; uses the model's mapShadow() proxy.

export const SHADOW_GLSL = /* glsl */ `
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

`;
