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
//   absorption         Beer-Lambert, exp(-(absorption + scattering) * thickness) per channel
//   scattering         single-scatter albedo x in-scattered light (sun with a wrap + sky + fill): a diffusion-like
//                      body colour. With a high scattering coefficient this is the milky / emulsion mode (soluble
//                      coolant: nearly opaque within a few mm, slight tint); with ~0 it is a clear liquid (oil, water).
//   foam               the caller's aeration mask blends toward a rough white diffuse layer
//   sun glint          GGX lobe on the liquid surface
// Parameters are a `Water` struct, so one program can shade several liquids.
//
// Use: put WATER_GLSL into the scene model's GLSL after map() and material() (it forward-declares the engine functions
// it needs), preceded by waterDefines(). Cost knobs (GLSL defines per engine quality preset, from waterDefines(opts)):
//   WATER_STEPS        march steps per reflection / refraction ray (0 = no scene rays: sky reflection, alpha refraction)
//   WATER_MAX_DIST     how far those rays look (m)
//   WATER_REFRACT      0: cheap straight-through transparency through the returned alpha (no refraction ray)
//   WATER_SHADOW       1: a soft sun-shadow ray from the liquid surface against the scene SDF (off in draft)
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
`;
}

export const WATER_GLSL = /* glsl */ `
// ================================================================ engine/water: liquid shading
struct Water {
  float ior;          // index of refraction (water 1.33, oil ~1.47)
  vec3 absorption;    // 1/m per channel (Beer-Lambert)
  float scattering;   // 1/m (milky emulsion ~250, clear liquids ~0-3)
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
vec3 waterTransmittance(Water w, float len) { return exp(-(w.absorption + w.scattering) * max(len, 0.0)); }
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
float waterGgx(vec3 n, vec3 v, vec3 l, float rough) {
  float ndl = dot(n, l);
  if (ndl <= 0.0) return 0.0;
  vec3 h = normalize(l + v);
  float a = max(rough * rough, 0.003), a2 = a * a, ndh = clamp(dot(n, h), 0.0, 1.0), ndv = clamp(dot(n, v), 1e-3, 1.0);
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
      if (WATER_REFRACT == 0 || tmax3 < 0.02) break;   // opaque (milky) liquid: nothing shows through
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
  alpha = 1.0 - (1.0 - F) * (trans.r + trans.g + trans.b) / 3.0;
  cRefr = vec3(0.0);
#endif
  // ---- body: transmitted light + in-scattering (single-scatter albedo x light in the medium)
  vec3 sigT = w.absorption + w.scattering;
  vec3 scatAlb = w.albedo * w.scattering / max(sigT, vec3(1e-6));
  float occ = clamp(h.occ, 0.0, 1.0);
  vec3 lin = waterIrradiance(n, e, 0.3, sunVis, occ);
  vec3 body = trans * cRefr + scatAlb * (1.0 - trans) * lin;
  // thin edges of a scattering liquid glow with the light behind them (forward scattering)
  body += scatAlb * tmax3 * (1.0 - tmax3) * e.sunColor * sunVis * 0.15 * pow(clamp(dot(rd, sunL), 0.0, 1.0), 3.0);
  // ---- foam / aeration
  float fm = clamp(h.foam * w.foam, 0.0, 1.0);
  body = mix(body, w.foamColor * lin, fm);
  float rough = mix(w.roughness, 0.6, fm);
  vec3 col = mix(body, cRefl * mix(1.0, 0.25, fm) * mix(0.4, 1.0, occ), F * (1.0 - 0.7 * fm));
  col += e.sunColor * sunVis * waterGgx(n, -rd, sunL, rough) * mix(F, 0.04, fm);
  if (max(e.fillColor.r, max(e.fillColor.g, e.fillColor.b)) > 0.0)
    col += e.fillColor * occ * waterGgx(n, -rd, normalize(e.fillDir), rough) * F;
  return vec4(col, alpha);
}
`;
