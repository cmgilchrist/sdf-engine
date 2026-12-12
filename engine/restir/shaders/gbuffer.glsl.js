// G-buffer pass: primary march, normal, AO taps and material of the scene model (one map() call site), written to four
// float targets (layout: common.glsl.js). Lighting from the light list is added by the reservoir passes; this pass
// only shades what does not depend on it: emission, the ambient term, the sky.
// Motion: the previous-frame pixel position and hit distance of every surface point are stored for the temporal passes.
// Static geometry reprojects through the previous camera; a model that animates geometry can define
//   vec3 restirPrevPos(vec3 p, float id)     where the surface point p (material id) was one frame ago (uRestirDt s)
// (detected like the other optional hooks, HAS_RESTIR_MOTION).

export const GBUFFER_GLSL = /* glsl */ `
layout(location = 2) out vec4 fragG2;
layout(location = 3) out vec4 fragG3;
uniform vec3  uPrevCamPos;
uniform mat3  uPrevCamRot;
uniform float uPrevTanHalfFov;
uniform vec2  uPrevJitter;

void main() {
  vec2 frag = gl_FragCoord.xy;
  gRng = enginePcg(uint(frag.x) ^ enginePcg(uint(frag.y) ^ enginePcg(uint(uFrame) + 0x9e3779b9u)));
  vec2 ndc = (frag + uJitter) / uRes * 2.0 - 1.0;
  float aspect = uRes.x / uRes.y;
  vec3 rd = normalize(uCamRot * vec3(ndc.x * aspect * uTanHalfFov, ndc.y * uTanHalfFov, -1.0));
  vec3 ro = uCamPos;
  gPixel = 2.0 * uTanHalfFov / uRes.y;
  gRayT = 0.0; gRayS = 0.0; gPass = 0;
  Env e = engineDefaultEnv();
#ifdef HAS_ENV
  environment(e);
#endif
  e.sunDir = normalize(e.sunDir);
  // exposure and vignette are folded into the stored radiance (the compose pass has no Env)
  vec2 qv = frag / uRes;
  float expo = e.exposure * mix(1.0, pow(16.0 * qv.x * qv.y * (1.0 - qv.x) * (1.0 - qv.y), 0.25), clamp(e.vignette, 0.0, 1.0));
  vec3 bg = engineSky(rd);
  fragColor = vec4(0.0);
  fragAux = vec4(0.0);
  fragG2 = vec4(RS_MISS, frag, RS_MISS);
  fragG3 = vec4(bg * expo, 0.0);
  float t0, t1;
  if (!engineClip(ro, rd, t0, t1)) return;
  vec3 v = -rd;
  EngMarch mr = engineMarchBegin(t0, t1);
  // states: 0 primary march, 1 normal taps, 2 AO taps, 3 done
  int st = 0, j = 0;
  float t = t0, hitId = -1.0, hN = 0.0, occSum = 0.0, wSum = 0.0, occ = 1.0;
  vec3 p = ro, n = vec3(0.0);
#ifdef HAS_SCENE_RAY
  sceneRay(ro, rd, t0, t1, 0);
#endif
  int budget = uMaxSteps + ENGINE_AO_TAPS + 8;
  for (int it = ENGINE_ZERO; it < budget; it++) {
    vec3 q;
    if (st == 0) { gPass = 0; gRayT = mr.t; gRayS = mr.t; q = ro + rd * mr.t; }
    else if (st == 1) { gPass = 1; gRayT = t; gRayS = t; q = p + engineTetra(j) * hN; }
    else { gPass = 3; gRayT = t; gRayS = t; q = p + n * engineAOTapH(j, 1.0); }
    vec2 h = map(q);
    if (st == 0) {
      float id;
      int r = engineMarchStep(mr, h, id);
      if (r < 0) return;
      if (r > 0) { t = mr.t; hitId = id; p = ro + rd * t; hN = engineNormalEps(t); st = 1; j = 0; }
    } else if (st == 1) {
      n += engineTetra(j) * h.x;
      j++;
      if (j == 4) {
        n = normalize(n);
        if (dot(n, v) < 0.0) n = normalize(n + v * (0.01 - dot(n, v)));   // keep normals facing the camera
        st = 2; j = 0;
      }
    } else {
      float w = engineAOTapW(j);
      occSum += (engineAOTapH(j, 1.0) - h.x) * w; wSum += w;
      j++;
      if (j == ENGINE_AO_TAPS) { occ = engineAOResolve(occSum, wSum); st = 3; break; }
    }
  }
  if (st != 3) return;
  gHitT = t;
  Mat m = engineMat(occ);
  gPass = 1; gRayT = t; gRayS = t;
  material(hitId, p, n, m);
  vec3 nb = engineBump(p, n, m.bump, m.bumpFreq, t);
  occ = clamp(m.occ, 0.0, 1.0);
  float ndv = clamp(dot(nb, v), 1e-3, 1.0);
  vec3 F0 = mix(vec3(m.spec), m.albedo, m.metal);
  vec3 Fv = F0 + (1.0 - F0) * pow(1.0 - ndv, 5.0) * (1.0 - m.roughness * 0.7);
  vec3 kd = (1.0 - Fv) * (1.0 - m.metal);
  // ambient: the engine's analytic sky + bounce term (moving-frame convention), occluded by the AO taps
  float hemi = clamp(0.55 + 0.45 * nb.y, 0.0, 1.0);
  vec3 amb = e.skyColor * hemi;
#ifdef HAS_SKY
  vec3 sd = normalize(vec3(nb.x * 0.6, max(nb.y, 0.0) + 0.4, nb.z * 0.6));
  amb = mix(amb, engineClampTo(sky(sd), e.skyColor, 3.0) * hemi, 0.5);
#endif
  vec3 col = m.albedo * kd * (amb + e.bounceColor * clamp(0.5 - 0.5 * nb.y, 0.0, 1.0)) * occ;
  vec3 r = reflect(rd, nb);
  vec3 refl = engineClampTo(engineSky(r), e.skyColor + e.sunColor * 0.05, 8.0);
  col += refl * Fv * occ * smoothstep(-0.2, 0.2, r.y + 0.1) * mix(1.0, 0.08, m.roughness);
  col += m.emissive;
  // fog: transmittance scales the lit part, the in-scatter joins the base
  vec3 f0 = engineFog(vec3(0.0), ro, rd, t, e);
  float trans = clamp(engineFog(vec3(1.0), ro, rd, t, e).x - f0.x, 0.0, 1.0);
  col = col * trans + f0;
  // previous-frame position of this surface point
  vec3 pp = p;
#ifdef HAS_RESTIR_MOTION
  pp = restirPrevPos(p, hitId);
#endif
  vec3 pl = transpose(uPrevCamRot) * (pp - uPrevCamPos);
  vec2 prevPx = vec2(-1e4);
  if (pl.z < 0.0) prevPx = (pl.xy / (-pl.z * uPrevTanHalfFov * vec2(aspect, 1.0)) * 0.5 + 0.5) * uRes - uPrevJitter;
  if (any(isnan(col)) || any(isinf(col))) col = vec3(0.0);
  fragColor = vec4(m.albedo, m.roughness);
  fragAux = vec4(rsOctEnc(nb), m.metal, m.spec);
  fragG2 = vec4(min(t, RS_MISS * 0.4), prevPx, length(pp - uPrevCamPos));
  fragG3 = vec4(col * expo, trans * expo);
}
`;
