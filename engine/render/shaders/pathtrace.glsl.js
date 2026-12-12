// ultra: path tracer (NEE toward sun disc / fill light, GGX / Lambert bounces, Russian roulette).

export const PATHTRACE_GLSL = /* glsl */ `
// ---------------------------------------------------------------- ultra: path tracer
// Primary hit, then up to uBounces bounces (one lobe per bounce: GGX specular or cosine diffuse, chosen by weight;
// Russian roulette after the first bounce). Next-event estimation toward the sun disc (or the fill light) with a
// jittered direction and a near-hard shadow ray at every vertex; escaped bounce rays see engineEnvRadiance().
// No AO approximation: occlusion and interreflection come from the paths.
// Inner loop: ONE map() site for every ray and tap (primary / bounce / shadow casts, normal taps, primary AO taps),
// left on events; outer loop: event handling (primary material, NEE + bounce sampling) outside the map() loop.

// kind 0 primary (full detail), 1 bounce, 2 shadow (both coarse pass, leave-the-start-surface logic).
// Result (t, id, visibility): t < 0 => miss; visibility = Quilez classic k*h/t penumbra term for shadow rays.
struct EngCast { vec3 o, d; float tmin, tmax, camDist, k, t, bias, res, lastH, candT, candErr, candId; bool outside; int kind, steps, i; };
EngCast engineCastBegin(vec3 o, vec3 d, float tmin, float tmax, float camDist, int kind, float k) {
  EngCast c;
  c.o = o; c.d = d; c.tmin = tmin; c.tmax = tmax; c.camDist = camDist; c.kind = kind; c.k = k;
  c.steps = kind == 0 ? uMaxSteps : (kind == 1 ? uSecSteps : uShadowSteps);
  c.t = kind == 2 ? tmin * (1.0 + 0.5 * engineRand()) : tmin;
  c.bias = kind == 2 ? max(uShadowBias, tmin) : tmin * 2.0;
  c.outside = kind == 0;
  c.res = 1.0; c.lastH = 1e20; c.candT = -1.0; c.candErr = 1e20; c.candId = -1.0; c.i = 0;
  return c;
}
// one sample h at c.t: true when the ray is finished (result in r)
bool engineCastStep(inout EngCast c, vec2 h, out vec3 r) {
  r = vec3(-1.0, -1.0, 1.0);
  bool fin = false;
  if (c.kind != 0 && (c.t < c.bias || !c.outside)) {
    c.outside = c.outside || h.x > c.tmin * 0.75;
    c.t += max(abs(h.x), c.tmin * 0.5 + 0.002);
    fin = c.t > c.tmax;
  } else {
    float eps = c.kind == 0 ? max(1e-4, c.t * gPixel * 0.5) : (c.kind == 1 ? max(2e-4, (c.camDist + c.t) * gPixel * 0.75) : 1e-4);
    if (abs(h.x) < c.candErr) { c.candErr = abs(h.x); c.candT = c.t; c.candId = h.y; }
    if (h.x < eps) { r = vec3(c.t, h.y, 0.0); return true; }
    if (c.kind == 2) { c.res = min(c.res, c.k * h.x / c.t); c.t += clamp(h.x, c.tmin * 0.5 + 0.004, max(0.25, c.tmax * 0.05)); }
    else c.t += max(h.x, eps * 0.5);
    c.lastH = h.x;
    if (c.t > c.tmax) { r = vec3(-1.0, -1.0, clamp(c.res, 0.0, 1.0)); return true; }
  }
  if (!fin) { c.i++; if (c.i < c.steps) return false; }
  if (c.kind == 0 && c.candT > 0.0 && c.candErr < max(1e-4, c.candT * gPixel * 1.5)) r = vec3(c.candT, c.candId, 0.0);
  // budget exhausted hugging a surface (crevices): count as a hit so cavities do not leak sky light
  else if (c.kind == 1 && c.outside && c.t < c.tmax && c.lastH < max(2e-3, (c.camDist + c.t) * gPixel * 8.0)) r = vec3(c.t, 0.0, 0.0);
  else r = vec3(-1.0, -1.0, clamp(c.res, 0.0, 1.0));
  return true;
}

vec3 enginePathTrace(vec3 ro, vec3 rd, Env e) {
  gHitT = 1e9;
  vec3 bg = engineSky(rd);
  float t0, t1;
  if (!engineClip(ro, rd, t0, t1)) return bg;
  // t0 = where the primary march starts (the one place to raise it, e.g. from a depth pre-pass)
  EngCast c = engineCastBegin(ro, rd, t0, t1, 0.0, 0, 1.0);
  // inner states: 0 ray cast, 1 normal taps, 2 AO taps (primary hit only)
  int mode = 0, j = 0;
  bool rayNew = true, primary = true, proxyOn = true;
  float camDist = 0.0, hN = 0.0, aoJit = 1.0, occSum = 0.0, wSum = 0.0, occK = 1.0, hitId = -1.0;
  vec3 pos = ro, n = vec3(0.0, 1.0, 0.0), nb = n, v = -rd, dir = rd, cr = vec3(-1.0);
  Mat m = engineMat(1.0);
  // bounce vertices reuse the primary material (one material per path: right for single-material sculptures,
  // an approximation for multi-material scenes; indirect light only)
  float rough = 1.0, sss = 0.0;
  vec3 F0 = vec3(0.04), diffC = vec3(0.0);
  vec3 rad = vec3(0.0), thr = vec3(1.0);
  float kHard = clamp(max(e.shadowSoftness, 0.5) * 4.0, 24.0, 256.0);
  float sunAng = engineSunAngle(e);
  bool hasFill = max(e.fillColor.r, max(e.fillColor.g, e.fillColor.b)) > 0.0;
  vec3 pend = vec3(0.0), bO = vec3(0.0), bD = vec3(0.0);
  float pendK = kHard, bTmin = 0.0;
  int depth = 0;
  bool haveBounce = false;
  int budget = max(uMaxSteps, max(uShadowSteps, uSecSteps)) + ENGINE_AO_TAPS + 8;

  for (int ev = ENGINE_ZERO; ev < 32; ev++) {   // one event per iteration: primary hit, shadow result, bounce result
    // ---- inner loop: march / tap until the next event
    int what = 0;   // 1 primary hit shaded-ready, 2 shadow ray done, 3 bounce hit ready, 4 bounce escaped, -1 primary miss
    for (int it = ENGINE_ZERO; it < budget; it++) {
#ifdef HAS_SCENE_RAY
      if (rayNew) sceneRay(c.o, c.d, c.tmin, c.tmax, c.kind);
#endif
      rayNew = false;
      vec3 q;
      if (mode == 0) { gPass = c.kind == 0 ? 0 : 2; gRayT = c.camDist + c.t; gRayS = c.t; q = c.o + c.d * c.t; }
      else if (mode == 1) { gPass = 1; gRayT = camDist; q = pos + engineTetra(j) * hN; }
      else { gPass = 3; gRayT = camDist; q = pos + n * engineAOTapH(j, aoJit); }
      vec2 h;
#ifdef ENGINE_COUNT
      if (mode == 0 && c.kind == 0) gCnt.x += 1.0; else if (mode == 0 && c.kind == 2) gCnt.y += 1.0; else gCnt.z += 1.0;
#endif
#ifdef HAS_MAP_SHADOW
      if (proxyOn && mode == 0 && c.kind == 2 && c.t >= uShadowProxyStart) h = vec2(mapShadow(q), 0.0); else
#endif
      h = map(q);
      if (mode == 0) {
        if (engineCastStep(c, h, cr)) {
          if (c.kind == 2) { what = 2; break; }
          if (cr.x < 0.0) { what = c.kind == 0 ? -1 : 4; break; }
          if (c.kind == 0) {
            camDist = cr.x; gHitT = camDist; pos = ro + rd * camDist; hitId = cr.y;
#ifdef HAS_MAP_SHADOW_ON
            gPass = 1; gRayT = camDist; gRayS = camDist;
            proxyOn = mapShadowOn();
#endif
          }
          else { pos = c.o + c.d * cr.x; camDist += cr.x; dir = c.d; v = -c.d; }
          hN = engineNormalEps(camDist); n = vec3(0.0); mode = 1; j = 0;
        }
      } else if (mode == 1) {
        n += engineTetra(j) * h.x;
        j++;
        if (j == 4) {
          n = normalize(n);
          if (primary) {
            if (dot(n, v) < 0.0) n = normalize(n + v * (0.01 - dot(n, v)));
            aoJit = engineAOJitter(); mode = 2; j = 0;
          } else {
            if (dot(n, v) < 0.0) n = -n;   // coarse-pass hit seen from inside: shade the side the ray came from
            nb = n; what = 3; break;
          }
        }
      } else {
        float w = engineAOTapW(j);
        occSum += (engineAOTapH(j, aoJit) - h.x) * w; wSum += w;
        j++;
        if (j == ENGINE_AO_TAPS) { what = 1; break; }
      }
    }
    if (what == -1) return bg;
    if (what == 0) break;   // (not reached: every ray ends on its own budget first)
    if (what == 4) { rad += thr * engineEnvRadiance(c.d, e); break; }
    if (what == 2) {
      if (cr.x < 0.0) { float sv = cr.z * cr.z * (3.0 - 2.0 * cr.z); rad += pend * sv; }
      if (!haveBounce) break;
      haveBounce = false;
      float s0, s1;
      if (!engineClip(bO, bD, s0, s1)) { rad += thr * engineEnvRadiance(bD, e); break; }
      c = engineCastBegin(bO, bD, bTmin, s1, camDist, 1, pendK); mode = 0; rayNew = true;
      continue;
    }
    if (what == 1) {
      // ---- primary hit: material once (the material may read m.occ as a cavity mask)
      float occ0 = engineAOResolve(occSum, wSum);
      m = engineMat(occ0);
      gPass = 1; gRayT = camDist;
      material(hitId, pos, n, m);
      if (m.sssColor.x < 0.0) m.sssColor = m.albedo;
      occK = occ0 > 1e-3 ? clamp(m.occ / occ0, 0.0, 1.0) : 1.0;   // the model's extra cavity darkening only
      nb = engineBump(pos, n, m.bump, m.bumpFreq, camDist);
      rough = clamp(m.roughness, 0.045, 1.0);
      F0 = mix(vec3(m.spec), m.albedo, m.metal);
      diffC = m.albedo * (1.0 - m.metal);
      sss = clamp(m.sss, 0.0, 1.0);
      rad = m.emissive;
      primary = false;
    }
    // ---- shade the vertex (what == 1 primary, 3 bounce): NEE + bounce sampling
    {
      float ndv = clamp(dot(nb, v), 1e-3, 1.0);
      vec3 Fv = F0 + (max(vec3(1.0 - rough), F0) - F0) * pow(1.0 - ndv, 5.0);   // roughness-aware Schlick
      float off = max(2e-3, camDist * gPixel * 2.0);
      // next-event estimation: the sun disc or (when present) the fill light, picked by luminance
      pend = vec3(0.0);
      vec3 l = normalize(e.sunDir);
      float pSun = 1.0;
      if (hasFill) { float ls = engineLum(e.sunColor), lf = engineLum(e.fillColor); pSun = ls / max(ls + lf, 1e-6); }
      bool pickSun = engineRand() < pSun;
      vec3 lc = pickSun ? e.sunColor / max(pSun, 1e-6) : e.fillColor / max(1.0 - pSun, 1e-6);
      if (max(lc.r, max(lc.g, lc.b)) > 0.0) {
        l = pickSun ? engineConeDir(l, sunAng, engineRand2()) : normalize(e.fillDir);
        float ndl = dot(nb, l);
        vec3 sd = (pickSun && depth == 0) ? engineSunDiffuse(m, ndl) : vec3(max(ndl, 0.0));
        vec3 sp = engineSpecLight(nb, v, l, F0, rough);
        vec3 hv = normalize(l + v);
        pend = thr * lc * (diffC * (1.0 - engineFresnel(clamp(dot(v, hv), 0.0, 1.0), F0)) * sd + sp);
        if (depth == 0 && pickSun) pend += thr * sss * m.sssColor * lc * pow(clamp(dot(dir, l), 0.0, 1.0), 4.0) * 0.25;
        pendK = pickSun ? kHard : 8.0;
      }
      // the bounce: one lobe by weight; rough dielectrics skip the specular bounce (firefly source)
      haveBounce = false;
      if (depth < uBounces) {
        float wSpec = (rough > 0.6 && m.metal < 0.5) ? 0.0 : engineLum(Fv), wDiff = engineLum(diffC * (1.0 - Fv));
        float wSum = wSpec + wDiff;
        if (wSum > 1e-5) {
          vec2 xi = engineRand2();
          vec3 L;
          bool ok = true;
          if (engineRand() * wSum < wSpec) {
            float a = rough * rough, a2 = a * a;
            float ct = sqrt((1.0 - xi.x) / (1.0 + (a2 - 1.0) * xi.x)), st = sqrt(max(0.0, 1.0 - ct * ct)), ph = 6.28318531 * xi.y;
            vec3 tt, bb; engineBasis(nb, tt, bb);
            vec3 H = normalize(tt * (st * cos(ph)) + bb * (st * sin(ph)) + nb * ct);
            L = reflect(-v, H);
            float ndl = dot(nb, L);
            ok = ndl > 0.0 && dot(L, n) > 0.0;
            if (ok) {
              float vdh = max(dot(v, H), 1e-4), ndh = max(dot(nb, H), 1e-4);
              thr *= engineFresnel(vdh, F0) * (engineGgxVis(ndv, ndl, a2) * 4.0 * ndl * vdh / ndh) * (wSum / wSpec);
            }
          } else {
            L = engineCosineDir(nb, xi);
            if (dot(L, n) <= 0.0) L = reflect(L, n);
            vec3 H = normalize(L + v);
            thr *= diffC * (1.0 - engineFresnel(clamp(dot(v, H), 0.0, 1.0), F0)) * (wSum / wDiff) * (depth == 0 ? occK : 1.0);
          }
          if (ok && depth >= 1) {   // Russian roulette from the second bounce on
            float surv = clamp(max(thr.r, max(thr.g, thr.b)), 0.05, 1.0);
            if (engineRand() > surv) ok = false; else thr /= surv;
          }
          if (ok) { haveBounce = true; bO = pos + n * off; bD = L; bTmin = off; }
        }
      }
      depth++;
      // next ray: the shadow ray if there is light to test, else the bounce
      bool casting = false;
      if (max(pend.r, max(pend.g, pend.b)) > 0.0) {
        vec3 so = pos + n * off;
        float s0, s1;
        if (engineClip(so, l, s0, s1)) { c = engineCastBegin(so, l, off, s1, camDist, 2, pendK); casting = true; }
        else { rad += pend; pend = vec3(0.0); }
      }
      if (!casting) {
        if (!haveBounce) break;
        haveBounce = false;
        float s0, s1;
        if (!engineClip(bO, bD, s0, s1)) { rad += thr * engineEnvRadiance(bD, e); break; }
        c = engineCastBegin(bO, bD, bTmin, s1, camDist, 1, pendK);
      }
      mode = 0; rayNew = true;
    }
  }
  rad = min(rad, vec3(uFireflyClamp));
  return engineFog(rad, ro, rd, gHitT, e);
}
`;
