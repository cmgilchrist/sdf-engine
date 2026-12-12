// Generic liquid shading for raymarched SDF scenes (engine/water). Shared by every liquid: the particle fluid of
// engine/fluid uses it, a future ocean can too. Nothing here knows where the liquid surface comes from: the caller
// finds the surface hit (point, normal, thickness along the refracted ray, foam mask) and calls waterShade().
//
// What it does at a surface hit:
//   Fresnel            exact unpolarised dielectric (waterFresnel) or Schlick (waterFresnelSchlick, WATER_SCHLICK)
//   reflection         a ray marched against the scene SDF map() (exact, not screen space), shaded with material()
//   sun shadow         the scene shadows the liquid (one soft shadow ray in the same loop)
//   refraction         Snell direction through the liquid for the given thickness, then a ray marched against the
//                      scene SDF behind it (exact). Slab approximation: the ray leaves the liquid parallel to the
//                      view ray (the two interfaces of a sheet / stream are near parallel).
//   absorption         Beer-Lambert over the thickness. What blurs / hides the scene behind a scattering liquid is the
//                      REDUCED scattering coefficient scattering * (1 - phase): droplets of an emulsion scatter mostly
//                      forward (phase = anisotropy g ~0.8), so a few mm transmit the refracted scene under a faint
//                      veil and a few cm are milky. trans = exp(-(absorption + scattering (1 - g)) * thickness)
//   scattering         the veil / body colour: albedo x (1 - trans) x light in the medium. That light is a soft mix
//                      of what arrives on the lit side and on the far side (translucent: low contrast, back-lit
//                      parts are not black), not a Lambert term. Large scattering = milky emulsion mode (soluble
//                      coolant); ~0 = a clear liquid (oil, water) that only refracts, reflects and absorbs.
//   foam               the caller's aeration mask adds whiteness to the body and widens the glint a little; it never
//                      removes the Fresnel reflection or the glints (the liquid surface is still there)
//   glints             GGX lobes of the sun and the fill light on the liquid surface (never dimmed by foam)
// Parameters are a `Water` struct, so one program can shade several liquids.
//
// Use: put WATER_GLSL into the scene model's GLSL after map() and material() (it forward-declares the engine functions
// it needs), preceded by waterDefines(). Cost knobs (GLSL defines per engine quality preset, from waterDefines(opts)):
//   WATER_STEPS        march steps per reflection / refraction ray (0 = no scene rays: sky reflection, alpha refraction)
//   WATER_MAX_DIST     how far those rays look (m)
//   WATER_REFRACT      0: cheap straight-through transparency through the returned alpha (no refraction ray)
//   WATER_SHADOW       1: a soft sun-shadow ray from the liquid surface against the scene SDF (off in draft)
//   WATER_GLINT_MIN    smallest GGX alpha of the glints (lights have a size: a point light on a mirror droplet is subpixel)
export function waterDefines(o = {}) {
  const steps = { draft: o.draftSteps ?? 20, high: o.highSteps ?? 40, ultra: o.ultraSteps ?? 80 };
  return `
#ifndef WATER_STEPS
#if ENGINE_QUALITY == 0
#define WATER_STEPS ${steps.draft}
#define WATER_REFRACT ${o.draftRefract ? 1 : 0}
#define WATER_SHADOW ${o.draftShadow ? 1 : 0}
#elif ENGINE_QUALITY == 1
#define WATER_STEPS ${steps.high}
#define WATER_REFRACT 1
#define WATER_SHADOW 1
#else
#define WATER_STEPS ${steps.ultra}
#define WATER_REFRACT 1
#define WATER_SHADOW 1
#endif
#endif
#ifndef WATER_MAX_DIST
#define WATER_MAX_DIST ${(o.maxDist ?? 2).toFixed(3)}
#endif
#ifndef WATER_GLINT_MIN
#define WATER_GLINT_MIN ${(o.glintMin ?? 0.025).toFixed(4)}
#endif
`;
}

export const WATER_GLSL = /* glsl */ `
// ================================================================ engine/water: liquid shading
struct Water {
  float ior;          // index of refraction (water 1.33, oil ~1.47)
  vec3 absorption;    // 1/m per channel (Beer-Lambert)
  float scattering;   // 1/m (milky emulsion ~250, clear liquids ~0-3)
  float phase;        // scattering anisotropy g (0 isotropic .. ~0.9 strongly forward): see-through extinction uses scattering * (1 - g)
  vec3 albedo;        // single-scatter albedo (tint of the scattered light)
  float roughness;    // surface micro-roughness of the glint / reflection
  vec3 foamColor;
  float foam;         // strength of the foam / aeration mask (0 = ignore)
};
struct WaterHit {
  vec3 p;             // surface point
  vec3 n;             // surface normal (any orientation)
  float t;            // distance from the ray origin
  float thickness;    // liquid thickness along waterRefractDir() behind the hit (m)
  float foam;         // foam / aeration mask 0..1
  float occ;          // ambient occlusion of the liquid by itself (1 = open), from the caller's field
};
Mat engineMat(float occ);
vec3 engineSky(vec3 rd);

// exact Fresnel reflectance of an unpolarised ray on a dielectric (cosi = cos of the incidence angle, eta = n2 / n1)
float waterFresnel(float cosi, float eta) {
  float g2 = eta * eta - 1.0 + cosi * cosi;
  if (g2 <= 0.0) return 1.0;                       // total internal reflection
  float g = sqrt(g2), a = (g - cosi) / (g + cosi), b = (cosi * (g + cosi) - 1.0) / (cosi * (g - cosi) + 1.0);
  return 0.5 * a * a * (1.0 + b * b);
}
float waterFresnelSchlick(float cosi, float eta) {
  float f0 = (eta - 1.0) / (eta + 1.0); f0 *= f0;
  return f0 + (1.0 - f0) * pow(1.0 - cosi, 5.0);
}
vec3 waterRefractDir(vec3 rd, vec3 n, float ior) {
  if (dot(n, rd) > 0.0) n = -n;
  vec3 t = refract(rd, n, 1.0 / ior);
  return dot(t, t) > 0.0 ? t : rd;
}
vec3 waterExtinction(Water w) { return w.absorption + w.scattering * (1.0 - clamp(w.phase, 0.0, 0.99)); }
vec3 waterTransmittance(Water w, float len) { return exp(-waterExtinction(w) * max(len, 0.0)); }
vec3 waterTetra(int i) { return 0.5773 * (2.0 * vec3(float(((i + 3) >> 1) & 1), float((i >> 1) & 1), float(i & 1)) - 1.0); }

// diffuse light arriving at a point with normal n (sun unshadowed, sky, bounce, fill): the engine's moving-frame ambient
vec3 waterIrradiance(vec3 n, Env e, float wrap, float sunVis, float occ) {
  vec3 l = normalize(e.sunDir);
  float ndl = clamp((dot(n, l) + wrap) / (1.0 + wrap), 0.0, 1.0);
  vec3 lin = e.sunColor * ndl * sunVis;
  lin += e.skyColor * clamp(0.55 + 0.45 * n.y, 0.0, 1.0) * occ;
  lin += e.bounceColor * clamp(0.5 - 0.5 * n.y, 0.0, 1.0) * occ;
  lin += e.fillColor * max(dot(n, normalize(e.fillDir)), 0.0) * occ;
  return lin;
}
// light inside a translucent body seen at a surface point with normal n: the lit side (wide wrap) plus a share of what
// enters on the far side (back, 0..1 = how much of it gets through), sky / bounce / fill nearly uniform
vec3 waterBodyLight(vec3 n, Env e, float sunVis, float occ, float back) {
  float sl = dot(n, normalize(e.sunDir)), fl = dot(n, normalize(e.fillDir));
  float sun = clamp((sl + 0.6) / 1.6, 0.0, 1.0); sun *= sun;
  // (a translucent body returns much less of a directional light than white paint: most of it goes on through)
  vec3 lin = e.sunColor * sunVis * (0.2 * sun + 0.12 * back * clamp(0.4 - sl, 0.0, 1.0));
  lin += (e.skyColor * (0.6 + 0.2 * n.y) + e.bounceColor * (0.5 - 0.3 * n.y)) * occ;
  lin += e.fillColor * (0.4 * clamp(0.5 + 0.5 * fl, 0.0, 1.0) + 0.2 * back * clamp(-fl, 0.0, 1.0)) * occ;
  return lin;
}
float waterGgx(vec3 n, vec3 v, vec3 l, float rough) {
  float ndl = dot(n, l);
  if (ndl <= 0.0) return 0.0;
  vec3 h = normalize(l + v);
  float a = max(rough * rough, WATER_GLINT_MIN), a2 = a * a, ndh = clamp(dot(n, h), 0.0, 1.0), ndv = clamp(dot(n, v), 1e-3, 1.0);
  float d = ndh * ndh * (a2 - 1.0) + 1.0;
  float D = a2 / (3.14159265 * d * d);
  float vis = 0.5 / max(ndl * sqrt(ndv * ndv * (1.0 - a2) + a2) + ndv * sqrt(ndl * ndl * (1.0 - a2) + a2), 1e-5);
  return 3.14159265 * D * vis * ndl;
}
// a scene surface seen through / in the liquid: material() + direct light without shadow rays
vec3 waterSceneShade(vec3 p, vec3 n, vec3 rd, float id, Env e) {
  Mat m = engineMat(1.0);
  material(id, p, n, m);
  vec3 v = -rd, l = normalize(e.sunDir);
  vec3 F0 = mix(vec3(m.spec), m.albedo, m.metal);
  vec3 col = m.albedo * (1.0 - m.metal) * waterIrradiance(n, e, 0.0, 1.0, 1.0);
  col += e.sunColor * F0 * waterGgx(n, v, l, max(m.roughness, 0.08));
  vec3 r = reflect(rd, n);
  col += engineSky(r) * (F0 + (1.0 - F0) * pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 5.0)) * mix(1.0, 0.1, m.roughness);
  return col + m.emissive;
}

// Shade a liquid surface hit. Returns premultiplied colour + opacity (the engine's atmosphere() convention).
vec4 waterShade(Water w, vec3 ro, vec3 rd, WaterHit h, Env e) {
  vec3 n = normalize(h.n);
  if (dot(n, rd) > 0.0) n = -n;
  float cosi = clamp(dot(-rd, n), 0.0, 1.0);
#ifdef WATER_SCHLICK
  float F = waterFresnelSchlick(cosi, w.ior);
#else
  float F = waterFresnel(cosi, w.ior);
#endif
  vec3 T = waterRefractDir(rd, n, w.ior);
  vec3 trans = waterTransmittance(w, h.thickness);
  float tmax3 = max(trans.r, max(trans.g, trans.b));
  // ---- reflection and refraction rays against the scene SDF: one loop, one map() call site
  vec3 cRefl = engineSky(reflect(rd, n)), cRefr = vec3(0.0), sunL = normalize(e.sunDir);
  float alpha = 1.0, sunVis = 1.0;
#if WATER_STEPS > 0
  // k = 0 reflection, 1 sun shadow of the scene on the liquid (WATER_SHADOW), 2 refraction (WATER_REFRACT)
  for (int k = ENGINE_ZERO; k < 3; k++) {
    vec3 o, d;
    if (k == 0) { d = reflect(rd, n); o = h.p + n * 2e-3; }
    else if (k == 1) {
      if (WATER_SHADOW == 0 || dot(n, sunL) < -0.3) continue;
      d = sunL; o = h.p + n * 4e-3;
    } else {
      if (WATER_REFRACT == 0 || tmax3 < 0.04) break;   // thick milky body: nothing shows through
      d = rd; o = h.p + T * max(h.thickness - 2e-3, 0.0);
    }
    float t = k == 1 ? 3e-3 : 0.0, id = -1.0, hN = 1e-3, vis = 1.0; vec3 q = o, nn = vec3(0.0); int st = 0, j = 0;
    gPass = 2;
    for (int i = ENGINE_ZERO; i < WATER_STEPS + 4; i++) {
      vec3 x = st == 0 ? o + d * t : q + waterTetra(j) * hN;
      gRayS = t; gRayT = h.t + t;
      vec2 m = map(x);
      if (st == 0) {
        if (k == 1) {
          // soft shadow (Quilez): narrowest cone the ray passes
          vis = min(vis, 10.0 * m.x / t);
          if (vis < 0.02) { vis = 0.0; break; }
          t += clamp(m.x, 2e-3, 0.08);
          if (t > 0.5 * WATER_MAX_DIST) break;
        } else if (m.x < max(2e-4, (h.t + t) * gPixel)) { id = m.y; q = x; hN = max(2e-4, (h.t + t) * gPixel); st = 1; }
        else { t += m.x; if (t > WATER_MAX_DIST) break; }
      } else { nn += waterTetra(j) * m.x; j++; if (j == 4) break; }
    }
    if (k == 1) { sunVis = clamp(vis, 0.0, 1.0); continue; }
    vec3 c = engineSky(d);
    if (j == 4) c = waterSceneShade(q, normalize(nn), d, id, e);
    if (k == 0) cRefl = c; else cRefr = c;
  }
#endif
#if WATER_REFRACT == 0 || WATER_STEPS == 0
  // cheap transparency: what the engine shaded behind the liquid shows through the returned alpha (no refraction)
  cRefr = vec3(0.0);
#endif
  // ---- body: refracted scene through the liquid + the scattered veil (albedo x light in the medium)
  vec3 sigT = waterExtinction(w);
  vec3 scatAlb = w.albedo * (sigT - w.absorption) / max(sigT, vec3(1e-6));
  // self occlusion (folds): light leaks through a translucent liquid, so it only half darkens the body
  float occ = clamp(h.occ, 0.0, 1.0), occB = mix(1.0, occ, 0.5);
  vec3 lin = waterBodyLight(n, e, sunVis, occB, tmax3);
  vec3 veil = scatAlb * lin;
  // ---- foam / aeration: bubbles add whiteness to the body (never to the surface reflection)
  float fm = clamp(h.foam * w.foam, 0.0, 1.0);
  veil = mix(veil, w.foamColor * lin, fm);
  vec3 tr = trans * (1.0 - 0.85 * fm);
  vec3 body = tr * cRefr + (1.0 - tr) * veil;
  // thin edges of a scattering liquid glow with the light behind them (forward scattering)
  body += scatAlb * tmax3 * (1.0 - tmax3) * e.sunColor * sunVis * 0.3 * pow(clamp(dot(rd, sunL), 0.0, 1.0), 3.0);
#if WATER_REFRACT == 0 || WATER_STEPS == 0
  alpha = 1.0 - (1.0 - F) * (tr.r + tr.g + tr.b) / 3.0;
#endif
  // ---- surface: Fresnel reflection + glints. Where the liquid folds over itself the mirror image is liquid, not scene
  float rough = mix(w.roughness, max(w.roughness, 0.3), fm * fm);
  vec3 col = mix(body, mix(veil * (1.0 - tmax3) + cRefl * tmax3, cRefl, mix(0.5, 1.0, occ)), F);
  col += e.sunColor * sunVis * waterGgx(n, -rd, sunL, rough) * F;
  if (max(e.fillColor.r, max(e.fillColor.g, e.fillColor.b)) > 0.0)
    col += e.fillColor * mix(0.5, 1.0, occ) * waterGgx(n, -rd, normalize(e.fillDir), rough) * F;
  return vec4(col, alpha);
}
`;
