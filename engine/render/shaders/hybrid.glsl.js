// draft / high: hybrid sphere tracer (one map() call site state machine; analytic estimates while moving, stochastic
// sun disc + ray-traced ambient while accumulating).

export const HYBRID_GLSL = /* glsl */ `
// ---------------------------------------------------------------- draft / high: hybrid sphere tracer
// One state machine around one map() call: 0 primary march, 1 normal taps, 2 AO taps, 6 shading setup (material,
// bump, sun direction; outside the inner loop), 3 shadow ray, 7 ambient-ray setup (inside the inner loop), 4 AO ray
// (accumulating only), 5 done.
vec3 engineRender(vec3 ro, vec3 rd, Env e) {
  gHitT = 1e9;
  vec3 bg = engineSky(rd);
  float t0, t1;
  if (!engineClip(ro, rd, t0, t1)) return bg;
  // t0 = where the primary march starts (the one place to raise it, e.g. from a depth pre-pass)
  bool stoch = ENGINE_QUALITY >= 1 && uStochastic > 0.5;
  vec3 v = -rd;
  EngMarch mr = engineMarchBegin(t0, t1);
  EngShadow sh;
  EngAORay ar;
  int st = 0, j = 0;
  float t = t0, hitId = -1.0, hN = 0.0, aoJit = 1.0, occSum = 0.0, wSum = 0.0, occ = 1.0, sha = 0.0, aoVis = 1.0;
  vec3 p = ro, n = vec3(0.0), nb = vec3(0.0, 1.0, 0.0), so = ro, aoD = vec3(0.0, 1.0, 0.0);
  vec3 l = normalize(e.sunDir);
  Mat m = engineMat(1.0);
  // accumulating: jitter the sun direction inside its disc (converges to the area-light penumbra), each ray with a
  // sharp analytic penumbra (k). Moving / draft: one deterministic two-sided penumbra of the disc's angular radius,
  // centred on the shadow edge, so still and moving frames match (no pop when the camera stops).
  float k = clamp(max(e.shadowSoftness, 0.5) * 4.0, 16.0, 256.0), sunAng = engineSunAngle(e);
  vec3 rayO = ro, rayD = rd;
  float rayT0 = t0, rayT1 = t1;
  int rayKind = 0;
  bool rayNew = true, proxyOn = true;
  int budget = uMaxSteps + uShadowSteps + ENGINE_AO_TAPS + 32;   // every state ends on its own budget first
  // outer loop: the shading setup (material, bump, sun direction) runs between the inner loop's two passes, outside
  // the loop that holds the map() call (keeps that loop body small)
  for (int ph = ENGINE_ZERO; ph < 3; ph++) {
    for (int it = ENGINE_ZERO; it < budget; it++) {
      if (st == 7) {
        // accumulating: one cosine-distributed ambient ray per sample; else done. Set up here, inside the loop, so a
        // pixel whose shadow ray ended starts its AO ray while its neighbours are still marching their shadow rays
        // (no wait at a loop exit between the two rays)
        st = 5;
        if (!stoch) break;
        aoD = engineCosineDir(nb, engineRand2());
        if (dot(aoD, n) < 0.0) aoD = reflect(aoD, n);
        ar = engineAORayBegin(t);
        st = 4; rayNew = true; rayO = p; rayD = aoD; rayT0 = ar.mint; rayT1 = ar.R; rayKind = 3;
      }
#ifdef HAS_SCENE_RAY
      if (rayNew) sceneRay(rayO, rayD, rayT0, rayT1, rayKind);
#endif
      rayNew = false;
      vec3 q;
      if (st == 0) { gPass = 0; gRayT = mr.t; gRayS = mr.t; q = ro + rd * mr.t; }
      else if (st == 1) { gPass = 1; gRayT = t; gRayS = t; q = p + engineTetra(j) * hN; }
      else if (st == 2) { gPass = 3; gRayT = t; gRayS = t; q = p + n * engineAOTapH(j, aoJit); }
      else if (st == 3) { gPass = 2; gRayT = t; gRayS = sh.t; q = so + l * sh.t; }
      else { gPass = 3; gRayT = t; gRayS = ar.s; q = p + aoD * ar.s; }
      vec2 h;
#ifdef ENGINE_COUNT
      if (st == 0) gCnt.x += 1.0; else if (st == 3) gCnt.y += 1.0; else gCnt.z += 1.0;
#endif
#ifdef HAS_MAP_SHADOW
      // proxy: shadow ray / AO ray only, once clear of the start surface; AO taps need the true surface
      if (proxyOn && st >= 3 && gRayS >= uShadowProxyStart) h = vec2(mapShadow(q), 0.0); else
#endif
      h = map(q);
      if (st == 0) {
        float id;
        int r = engineMarchStep(mr, h, id);
        if (r < 0) return bg;
        if (r > 0) {
          t = mr.t; hitId = id; gHitT = t; p = ro + rd * t; hN = engineNormalEps(t); st = 1; j = 0;
#ifdef HAS_MAP_SHADOW_ON
          gPass = 1; gRayT = t; gRayS = t;
          proxyOn = mapShadowOn();   // once per pixel, after the primary hit
#endif
        }
      } else if (st == 1) {
        n += engineTetra(j) * h.x;
        j++;
        if (j == 4) {
          n = normalize(n);
          if (dot(n, v) < 0.0) n = normalize(n + v * (0.01 - dot(n, v)));   // keep normals facing the camera
          aoJit = engineAOJitter(); st = 2; j = 0;
        }
      } else if (st == 2) {
        float w = engineAOTapW(j);
        occSum += (engineAOTapH(j, aoJit) - h.x) * w; wSum += w;
        j++;
        if (j == ENGINE_AO_TAPS) { occ = engineAOResolve(occSum, wSum); st = 6; }
      } else if (st == 3) {
        float vis = engineShadowStep(sh, h.x);
        if (vis >= 0.0) { sha = vis; st = 7; }
      } else {
        float vis = engineAORayStep(ar, h.x);
        if (vis >= 0.0) { aoVis = vis; st = 5; }
      }
      if (st == 5 || st == 6) break;   // done, or the shading setup (outside the inner loop) is next
    }
    // inner budget exhausted (not reached: every state ends on its own budget first)
    if (st < 3) return bg;
    if (st == 3) { sha = engineShadowVis(sh); st = 7; }
    if (st == 4) { aoVis = clamp(ar.s / ar.R, 0.0, 1.0); st = 5; }
    if (st == 6) {
      // ---- shading setup, then the shadow ray if the sun can reach the surface
      m = engineMat(occ);
      gPass = 1; gRayT = t; gRayS = t;
      material(hitId, p, n, m);
      if (m.sssColor.x < 0.0) m.sssColor = m.albedo;
      nb = engineBump(p, n, m.bump, m.bumpFreq, t);
      if (stoch) l = engineConeDir(l, sunAng, engineRand2());
      vec3 sunDif = engineSunDiffuse(m, dot(nb, l));
      st = 7;
      if (max(sunDif.r, max(sunDif.g, sunDif.b)) > 0.0 && max(e.sunColor.r, max(e.sunColor.g, e.sunColor.b)) > 0.0) {
        float off = max(2e-3, t * gPixel * 2.0);
        so = p + n * off;
        float s0, s1;
        if (engineClip(so, l, s0, s1)) {
          sh = engineShadowBegin(off, s1, k, stoch ? 0.0 : tan(min(sunAng, 1.2)), 0.0);
          st = 3; rayNew = true; rayO = so; rayD = l; rayT0 = off; rayT1 = s1; rayKind = 2;
        } else sha = 1.0;
      }
    }
    if (st == 5) break;
  }

  float occM = clamp(m.occ, 0.0, 1.0);
  float occK = occ > 1e-3 ? clamp(occM / occ, 0.0, 1.0) : 1.0;   // the model's own cavity darkening on top of the AO
  float ndl = dot(nb, l);
  float ndv = clamp(dot(nb, v), 1e-3, 1.0);
  vec3 sunDif = engineSunDiffuse(m, ndl);
  vec3 sha3 = pow(vec3(sha), vec3(1.0, 1.15, 1.4));   // warm penumbra (Quilez colored shadow trick)

  vec3 F0 = mix(vec3(m.spec), m.albedo, m.metal);
  vec3 specSun = engineSpecLight(nb, v, l, F0, m.roughness);
  vec3 Fv = F0 + (1.0 - F0) * pow(1.0 - ndv, 5.0) * (1.0 - m.roughness * 0.7);
  vec3 kd = (1.0 - Fv) * (1.0 - m.metal);

  vec3 lin = e.sunColor * sunDif * sha3;
  occ = occM;
  if (stoch) {
    // environment radiance along the ambient ray times its short-range visibility
    lin += engineEnvRadiance(aoD, e) * aoVis * occK;
  } else {
    float hemi = clamp(0.55 + 0.45 * nb.y, 0.0, 1.0);
    vec3 amb = e.skyColor * hemi;
#ifdef HAS_SKY
    vec3 sd = normalize(vec3(nb.x * 0.6, max(nb.y, 0.0) + 0.4, nb.z * 0.6));
    amb = mix(amb, engineClampTo(sky(sd), e.skyColor, 3.0) * hemi, 0.5);
#endif
    float bnc = clamp(0.5 - 0.5 * nb.y, 0.0, 1.0) * (0.6 + 0.4 * clamp(dot(nb, -normalize(vec3(l.x, 0.0, l.z) + 1e-4)), 0.0, 1.0));
    lin += amb * occ;
    lin += e.bounceColor * bnc * occ;
  }
  // optional fill light: unshadowed, ambient-occluded; diffuse and (below) its GGX lobe, like the path tracer's NEE
  vec3 specFill = vec3(0.0);
  if (max(e.fillColor.r, max(e.fillColor.g, e.fillColor.b)) > 0.0) {
    vec3 fl = normalize(e.fillDir);
    lin += e.fillColor * max(dot(nb, fl), 0.0) * occ;
    specFill = e.fillColor * e.fillSpec * engineSpecLight(nb, v, fl, F0, m.roughness) * occ;
  }
  vec3 col = m.albedo * kd * lin;
  // subsurface: back-lit translucency
  col += clamp(m.sss, 0.0, 1.0) * m.sssColor * e.sunColor * pow(clamp(dot(rd, l), 0.0, 1.0), 4.0) * 0.25 * occ * (0.3 + 0.7 * sha);
  // specular: sun + sky reflection
  col += e.sunColor * specSun * sha3 + specFill;
  vec3 r = reflect(rd, nb);
  vec3 refl = engineClampTo(engineSky(r), e.skyColor + e.sunColor * 0.05, 8.0);
  float rocc = occ * smoothstep(-0.2, 0.2, r.y + 0.1);
  col += refl * Fv * rocc * mix(1.0, 0.08, m.roughness);
  // rim
  col += e.rim * pow(1.0 - ndv, 4.0) * occ * mix(m.albedo, vec3(1.0), 0.5) * (e.skyColor * 2.0 + e.sunColor * 0.05);
  col += m.emissive;
  return engineFog(col, ro, rd, t, e);
}


`;
