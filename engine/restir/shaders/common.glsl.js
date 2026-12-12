// Shared GLSL of the ReSTIR passes: G-buffer decode, light table access, light samples, target function, reservoirs'
// shadow ray. RESTIR_UTIL_GLSL has no scene dependencies (denoiser and compose passes use it too);
// RESTIR_LIGHTS_GLSL needs the engine pipeline chunks (BRDF, shadows) and the scene's map().

// View uniforms for the passes that do not include the engine's uniform block (same names and meaning).
export const RESTIR_VIEW_UNIFORMS_GLSL = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
uniform vec2  uRes;          // internal render size (px)
uniform vec2  uJitter;       // sub-pixel jitter of this frame's primary rays (px)
uniform vec3  uCamPos;
uniform mat3  uCamRot;       // camera-to-world rotation (columns: right, up, back)
uniform float uTanHalfFov;
uniform int   uFrame;
`;

// G-buffer layout (written by the G-buffer pass, internal resolution):
//   G0 rgba16f: albedo (linear), roughness          G1 rgba16f: shading normal (octahedral), metal, spec (dielectric F0)
//   G2 rgba32f: hit distance t (RS_MISS on a miss), previous-frame pixel position (x, y), previous-frame hit distance
//   G3 rgba16f: base radiance (emissive + ambient, or the sky on a miss; fogged, exposed), scale of the lit part
export const RESTIR_UTIL_GLSL = /* glsl */ `
const float RS_MISS = 6e4;
uniform sampler2D uG0;
uniform sampler2D uG1;
uniform sampler2D uG2;
uniform float uSpecMinRough;   // roughness floor of the sampled specular lobe (fireflies from mirror-like highlights)

vec2 rsOctEnc(vec3 n) {
  n /= abs(n.x) + abs(n.y) + abs(n.z);
  if (n.z < 0.0) n.xy = (1.0 - abs(n.yx)) * vec2(n.x >= 0.0 ? 1.0 : -1.0, n.y >= 0.0 ? 1.0 : -1.0);
  return n.xy;
}
vec3 rsOctDec(vec2 e) {
  vec3 v = vec3(e, 1.0 - abs(e.x) - abs(e.y));
  if (v.z < 0.0) v.xy = (1.0 - abs(v.yx)) * vec2(v.x >= 0.0 ? 1.0 : -1.0, v.y >= 0.0 ? 1.0 : -1.0);
  return normalize(v);
}
float rsLum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
// primary ray direction through pixel position f (px, pixel centres at +0.5) of this frame
vec3 rsRay(vec2 f) {
  vec2 ndc = (f + uJitter) / uRes * 2.0 - 1.0;
  return normalize(uCamRot * vec3(ndc.x * (uRes.x / uRes.y) * uTanHalfFov, ndc.y * uTanHalfFov, -1.0));
}
// surface at a pixel: position, shading normal, view vector, BRDF inputs (engine conventions: diffuse = albedo * kd * E)
struct RsSurf { vec3 p, n, v, albedo, F0, kd; float t, rough; };
bool rsSurface(ivec2 px, out RsSurf s) {
  s.t = texelFetch(uG2, px, 0).x;
  s.p = vec3(0.0); s.n = vec3(0.0, 1.0, 0.0); s.v = s.n; s.albedo = vec3(0.0); s.F0 = vec3(0.04); s.kd = vec3(0.0); s.rough = 1.0;
  if (s.t >= RS_MISS * 0.5) return false;
  vec4 g0 = texelFetch(uG0, px, 0), g1 = texelFetch(uG1, px, 0);
  vec3 rd = rsRay(vec2(px) + 0.5);
  s.p = uCamPos + rd * s.t; s.v = -rd; s.n = rsOctDec(g1.xy);
  s.albedo = g0.rgb; s.rough = max(g0.a, uSpecMinRough);
  s.F0 = mix(vec3(g1.w), g0.rgb, g1.z);
  float ndv = clamp(dot(s.n, s.v), 1e-3, 1.0);
  vec3 Fv = s.F0 + (1.0 - s.F0) * pow(1.0 - ndv, 5.0) * (1.0 - g0.a * 0.7);
  s.kd = (1.0 - Fv) * (1.0 - g1.z);
  return true;
}
`;

// Light table (engine/restir/lights.js), light samples, target function, shadow ray.
// A light sample is (light index, u in [0,1)^2). u picks a point on an area emitter (uniform by area: its density does
// not depend on the shading point, so a sample stays valid when another pixel reuses it); point-like lights ignore it.
// RESTIR_AREA: emitters are sampled on their surface with binary visibility (exact penumbrae, noisier); otherwise
// every light is sampled at its centre (tubes: a point on the axis) and the shadow ray returns the analytic two-sided
// penumbra of the light's angular radius (engine soft shadows): noise-free soft shadows, approximate penumbra shape.
export const RESTIR_LIGHTS_GLSL = /* glsl */ `
uniform sampler2D uLights;
uniform int uLightCount;
uniform sampler2D uG3;
// Half-resolution lighting (preset lightScale 0.5): the reservoir passes run on a grid of uLightStep = 2 G-buffer
// pixels; lighting pixel lp stands for G-buffer pixel lp * 2 + uLightOffset (rotated over the 2x2 block, 4-frame cycle).
uniform int   uLightStep;              // 1 | 2
uniform vec2  uLightOffset;            // this frame's pixel of the 2x2 block
uniform float uShadowMinContribution;  // shadow rays of samples contributing less (exposed radiance) are skipped (0 = off)
ivec2 rsLightPx(ivec2 lp) { return uLightStep > 1 ? min(lp * uLightStep + ivec2(uLightOffset), ivec2(uRes) - 1) : lp; }
// scale from scene radiance to exposed radiance at G-buffer pixel px (fog transmittance * exposure)
float rsExposure(ivec2 px) { return texelFetch(uG3, px, 0).w; }

ivec2 rsLightTexel(int i) { return ivec2((i & 63) << 2, i >> 6); }

// Pick a light proportionally to its power (alias table): returns the index, pdf = its selection probability.
int rsPickLight(out float pdf) {
  float u1 = engineRand(), u2 = engineRand();
  int i = min(int(u1 * float(uLightCount)), uLightCount - 1);
  vec4 a = texelFetch(uLights, rsLightTexel(i) + ivec2(3, 0), 0);
  if (u2 >= a.z) { i = int(a.w + 0.5); a = texelFetch(uLights, rsLightTexel(i) + ivec2(3, 0), 0); }
  pdf = a.y;
  return i;
}

// Light sample (idx, u) seen from p: unit direction l, shadow-ray reach (distance to stop at, short of the emitter's own
// surface), E = unshadowed irradiance-scale radiance already divided by the density of u, tanR = tangent of the
// light's angular radius (cone penumbra). False when the sample cannot light p.
bool rsLight(int idx, vec2 u, vec3 p, out vec3 l, out float reach, out vec3 E, out float tanR) {
  l = vec3(0.0, 1.0, 0.0); reach = 0.0; E = vec3(0.0); tanR = 0.0;
  if (idx < 0 || idx >= uLightCount) return false;
  ivec2 b = rsLightTexel(idx);
  vec4 L0 = texelFetch(uLights, b, 0), L1 = texelFetch(uLights, b + ivec2(1, 0), 0), L2 = texelFetch(uLights, b + ivec2(2, 0), 0);
  int type = int(L0.w + 0.5);
  float r = L1.w;
  if (type == 4) { l = L2.xyz; reach = 1e5; E = L1.rgb; tanR = tan(min(r, 1.2)); return true; }
  vec3 c = L0.xyz;
#ifdef RESTIR_AREA
  if (type == 2 && r > 0.0) {
    // uniform point on the sphere: E = Le cos_y / d^2 * area, Le = I / (pi r^2), area = 4 pi r^2
    float z = 1.0 - 2.0 * u.x, sn = sqrt(max(0.0, 1.0 - z * z)), ph = 6.28318531 * u.y;
    vec3 ny = vec3(sn * cos(ph), sn * sin(ph), z);
    vec3 d = c + r * ny - p;
    float d2 = max(dot(d, d), 1e-8), dist = sqrt(d2);
    l = d / dist;
    float cy = -dot(ny, l);
    if (cy <= 0.0) return false;
    E = L1.rgb * (4.0 * cy / d2); reach = dist - 0.02 - 0.1 * r;
    return true;
  }
  if (type == 3 && r > 0.0) {
    // uniform point on the tube's cylinder: Le = I / (2 r L), area = 2 pi r L -> E = I pi cos_y / d^2
    vec3 ax = L2.xyz;
    vec3 ad = normalize(ax + vec3(1e-9, 0.0, 0.0));
    vec3 e1 = normalize(cross(abs(ad.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0), ad)), e2 = cross(ad, e1);
    float ph = 6.28318531 * u.y;
    vec3 ny = e1 * cos(ph) + e2 * sin(ph);
    vec3 d = c + ax * u.x + r * ny - p;
    float d2 = max(dot(d, d), 1e-8), dist = sqrt(d2);
    l = d / dist;
    float cy = -dot(ny, l);
    if (cy <= 0.0) return false;
    E = L1.rgb * (3.14159265 * cy / d2); reach = dist - 0.02 - 0.1 * r;
    return true;
  }
#endif
  float fall = 1.0;
  if (type == 3) {
    // a point on the axis; an element of a line emitter radiates like sin(angle to the axis)
    c += L2.xyz * u.x;
    vec3 ad = normalize(L2.xyz + vec3(1e-9, 0.0, 0.0));
    vec3 dd = normalize(c - p);
    fall = length(cross(ad, dd));
  }
  vec3 d = c - p;
  float d2 = dot(d, d), dist = sqrt(max(d2, 1e-12));
  l = d / dist;
  if (type == 1) {
    float cs = dot(-l, L2.xyz);
    if (cs <= L2.w) return false;
    fall = smoothstep(L2.w, texelFetch(uLights, b + ivec2(3, 0), 0).x, cs);
  }
  // inside the emitter's radius the inverse-square law is capped (no singularity at bulbs touching a surface)
  E = L1.rgb * (fall / max(d2, max(r * r, 1e-4)));
  reach = dist - 1.2 * r - 0.005;
  tanR = min(r / max(dist, 1e-4), 1.0);
  return true;
}

// Unshadowed response of surface s to irradiance E from l: demodulated diffuse (multiply by albedo * kd), specular;
// returns the RIS target value (luminance of the outgoing radiance).
float rsTarget(RsSurf s, vec3 l, vec3 E, out vec3 dif, out vec3 spc) {
  float ndl = dot(s.n, l);
  dif = vec3(0.0); spc = vec3(0.0);
  if (ndl <= 0.0) return 0.0;
  dif = E * ndl;
  spc = E * engineSpecLight(s.n, s.v, l, s.F0, s.rough);
  return rsLum(s.albedo * s.kd * dif + spc);
}

// A light sample resolved at a surface.
struct RsSample { int idx; vec2 u; vec3 l; float reach, tanR, pHat; vec3 dif, spc; };
RsSample rsEval(RsSurf s, int idx, vec2 u) {
  RsSample y;
  y.idx = idx; y.u = u; y.pHat = 0.0; y.dif = vec3(0.0); y.spc = vec3(0.0);
  vec3 E;
  if (rsLight(idx, u, s.p, y.l, y.reach, E, y.tanR)) y.pHat = rsTarget(s, y.l, E, y.dif, y.spc);
  return y;
}

// Shadow ray from surface point p (normal n, camera distance camT) along l up to reach: visibility in [0, 1].
// The program's one shadow map() site (call it from one place; loops over rays go around the call).
float rsShadow(vec3 p, vec3 n, float camT, vec3 l, float reach, float tanR) {
  float off = max(2e-3, camT * gPixel * 2.0);
  vec3 so = p + n * off;
  float s0, s1;
  if (!engineClip(so, l, s0, s1)) return 1.0;
  float tmax = min(s1, reach);
  if (tmax <= off * 1.5) return 1.0;
#ifdef RESTIR_AREA
  EngShadow sh = engineShadowBegin(off, tmax, 1e4, 0.0, 0.0);
#else
  EngShadow sh = engineShadowBegin(off, tmax, 64.0, tanR, 0.0);
#endif
#ifdef HAS_SCENE_RAY
  sceneRay(so, l, off, tmax, 2);
#endif
  bool proxyOn = true;
#ifdef HAS_MAP_SHADOW_ON
  gPass = 1; gRayT = camT; gRayS = camT;
  proxyOn = mapShadowOn();
#endif
  gPass = 2; gRayT = camT;
  for (int i = ENGINE_ZERO; i <= uShadowSteps; i++) {
    gRayS = sh.t;
    vec3 q = so + l * sh.t;
    float h;
#ifdef HAS_MAP_SHADOW
    if (proxyOn && sh.t >= uShadowProxyStart) h = mapShadow(q); else
#endif
    h = map(q).x;
    // nothing between here and the light can lower the result any more: the field is a distance bound, so the
    // clearance over the remaining tmax - t stays above h - (tmax - t); lit (or settled penumbra) early out
    if (0.9 * h - (tmax - sh.t) >= min(sh.ang, sh.w) * tmax) return engineShadowVis(sh);
    float vis = engineShadowStep(sh, h);
    if (vis >= 0.0) return vis;
  }
  return engineShadowVis(sh);
}
`;
