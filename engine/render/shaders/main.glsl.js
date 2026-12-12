// Accumulation-program entry: camera ray, environment hook, hybrid / path trace, atmosphere, exposure + vignette, blend.

export const MAIN_GLSL = /* glsl */ `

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
#ifdef ENGINE_COUNT
  col = gCnt.xyz;   // debug counter: raw evals, shown unscaled by the display pass (uGrainSeed sentinel)
#else
  // vignette (linear, before tonemap)
  vec2 q = frag / uRes;
  float vig = pow(16.0 * q.x * q.y * (1.0 - q.x) * (1.0 - q.y), 0.25);
  col *= mix(1.0, vig, clamp(e.vignette, 0.0, 1.0));
  if (any(isnan(col)) || any(isinf(col))) col = vec3(0.0);
  col = clamp(col, 0.0, 256.0);
#endif
  vec4 prev = texelFetch(uPrev, ivec2(frag), 0);
  fragColor = vec4(mix(prev.rgb, col, uBlend), e.grain);
  fragAux = vec4(min(gHitT, 6e4), 0.0, 0.0, 1.0);
}
`;
