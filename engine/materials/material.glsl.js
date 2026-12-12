// Material + lighting-environment GLSL (structs, defaults, BRDF, fog). Generic: models fill Mat in material() and tune Env in
// environment(); the render pipeline (engine/render/shaders) consumes them. Texts are spliced verbatim into the
// accumulation program by engine/render/shader.js (keep them byte-stable: the parity gate compares program sources).

// Mat (surface response written by model material()) and Env (sun, sky, fill, fog, post) structs.
export const MATERIAL_STRUCTS_GLSL = /* glsl */ `
struct Mat { vec3 albedo; float roughness; float metal; float spec; float sss; vec3 sssColor; vec3 emissive; float bump; float bumpFreq; float occ; };
struct Env { vec3 sunDir; vec3 sunColor; vec3 skyColor; vec3 bounceColor; vec3 fogColor; float fogDensity; float fogHeight; float fogFalloff;
             float sunScatter; float exposure; float shadowSoftness; float grain; float vignette; float rim;
             float sunAngle;      // angular radius of the sun disc (radians); <= 0: derived from shadowSoftness (0.5 / k)
             vec3 fillDir; vec3 fillColor;      // optional second (fill) light, off when fillColor is 0
             float fillSpec; };                // fill-light specular weight in draft/high (1 = GGX lobe like the path tracer, 0 = diffuse only)
`;

// engineDefaultEnv(): the default lighting environment (models override it in environment(inout Env)); engineSky().
export const ENVIRONMENT_GLSL = /* glsl */ `
Env engineDefaultEnv() {
  Env e;
  e.sunDir = normalize(vec3(0.55, 0.75, 0.35));
  e.sunColor = vec3(3.0, 2.85, 2.6);
  e.skyColor = vec3(0.10, 0.11, 0.13);
  e.bounceColor = vec3(0.03, 0.028, 0.025);
  e.fogColor = vec3(0.5, 0.55, 0.6);
  e.fogDensity = 0.0; e.fogHeight = 0.0; e.fogFalloff = 0.1;
  e.sunScatter = 0.5; e.exposure = uExposure; e.shadowSoftness = 12.0;
  e.grain = 0.035; e.vignette = 0.25; e.rim = 0.3;
  e.sunAngle = 0.0; e.fillDir = vec3(-0.6, 0.3, 0.75); e.fillColor = vec3(0.0); e.fillSpec = 1.0;
  return e;
}

vec3 engineSky(vec3 rd) {
#ifdef HAS_SKY
  return sky(rd);
#else
  return uBackground;
#endif
}


`;

// Environment radiance (ambient / escaped rays), GGX specular, Fresnel.
export const BRDF_GLSL = /* glsl */ `
// Environment radiance arriving from direction d (sun and fill excluded: they are sampled explicitly).
// Its cosine-weighted average over a hemisphere equals the analytic sky + bounce ambient of the moving
// path, so ray-traced ambient (high, accumulating) and path-traced bounces (ultra) keep the same energy.
vec3 engineEnvRadiance(vec3 d, Env e) {
  float s = max(0.55 + 0.675 * d.y, 0.0);
  vec3 skyL = e.skyColor * s;
#ifdef HAS_SKY
  skyL = mix(skyL, engineClampTo(sky(d), e.skyColor, 3.0) * s, 0.5);
#endif
  return skyL + e.bounceColor * 0.8 * max(0.5 - 0.75 * d.y, 0.0);
}

// GGX pieces (height-correlated Smith visibility, already divided by 4 NoL NoV)
float engineGgxD(float ndh, float a2) { float d = ndh * ndh * (a2 - 1.0) + 1.0; return a2 / (ENGINE_PI * d * d); }
float engineGgxVis(float ndv, float ndl, float a2) {
  float gv = ndl * sqrt(ndv * ndv * (1.0 - a2) + a2), gl = ndv * sqrt(ndl * ndl * (1.0 - a2) + a2);
  return 0.5 / max(gv + gl, 1e-5);
}
vec3 engineFresnel(float c, vec3 F0) { return F0 + (1.0 - F0) * pow(1.0 - c, 5.0); }
// specular response to a light of irradiance-scale col along l (same units as the albedo * col * ndl diffuse term)
vec3 engineSpecLight(vec3 nb, vec3 v, vec3 l, vec3 F0, float rough) {
  float ndl = dot(nb, l);
  if (ndl <= 0.0) return vec3(0.0);
  vec3 h = normalize(l + v);
  float a = max(rough * rough, 0.002), a2 = a * a;
  float ndv = clamp(dot(nb, v), 1e-3, 1.0);
  return ENGINE_PI * engineGgxD(clamp(dot(nb, h), 0.0, 1.0), a2) * engineGgxVis(ndv, ndl, a2) * engineFresnel(clamp(dot(v, h), 0.0, 1.0), F0) * ndl;
}

`;

// engineMat() defaults, sun diffuse with SSS wrap, height fog with sun in-scatter.
export const MATERIAL_GLSL = /* glsl */ `
Mat engineMat(float occ) {
  Mat m;
  m.albedo = vec3(0.8); m.roughness = 0.9; m.metal = 0.0; m.spec = 0.04; m.sss = 0.0; m.sssColor = vec3(-1.0);
  m.emissive = vec3(0.0); m.bump = 0.0; m.bumpFreq = 40.0; m.occ = occ;
  return m;
}

// sun diffuse lobe with the SSS wrap
vec3 engineSunDiffuse(Mat m, float ndl) {
  float s = clamp(m.sss, 0.0, 1.0), wrap = s * 0.5;
  float difW = clamp((ndl + wrap) / (1.0 + wrap), 0.0, 1.0);
  return mix(vec3(max(ndl, 0.0)), difW * mix(vec3(1.0), m.sssColor / max(m.albedo, vec3(1e-3)), s * (1.0 - max(ndl, 0.0))), s);
}

// distance fog with height falloff and sun in-scatter (Quilez "better fog")
vec3 engineFog(vec3 col, vec3 ro, vec3 rd, float t, Env e) {
  if (e.fogDensity <= 0.0) return col;
  float b = max(e.fogFalloff, 1e-4);
  float oy = ro.y - e.fogHeight;
  float ry = rd.y;
  float fa = abs(ry * b) < 1e-4 ? e.fogDensity * exp(-oy * b) * t
                                : e.fogDensity * exp(-oy * b) * (1.0 - exp(-t * ry * b)) / (ry * b);
  float fogAmt = 1.0 - exp(-max(fa, 0.0));
  float sunAmt = clamp(dot(rd, normalize(e.sunDir)), 0.0, 1.0);
  vec3 fogCol = e.fogColor + e.sunColor * e.sunScatter * 0.25 * pow(sunAmt, 8.0);
  return mix(col, fogCol, fogAmt);
}

`;
