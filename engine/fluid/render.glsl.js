// Renderer side of engine/fluid: GLSL that turns the simulation's textures into a raymarched liquid surface inside a
// scene model, shaded by engine/water. No meshes: the particles are splatted into a density volume (metaball-style
// field) and the iso-surface is marched; the shallow-water pool is a heightfield surface; the thin film is a wet layer
// applied in the scene's material().
//
// Scene model usage (after map(), material() and WATER_GLSL):
//   ${FLUID_RENDER_GLSL}
//   void material(...) { ...; fluidFilmMaterial(p, n, m); }        // forward-declared by FLUID_FILM_DECL before material()
//   vec4 atmosphere(vec3 ro, vec3 rd, float tHit, Env e) { return fluidAtmosphere(ro, rd, tHit, e); }
//   float mapShadow(vec3 p) { return min(sceneDistance(p), fluidShadowDist(p)); }   // optional: the liquid casts shadows
// The uniforms are fed by attachFluid() (./attach.js).
// Cost knob: FLUID_STEPS (march iterations through the fluid box; defaults per engine quality preset).

export const FLUID_FILM_DECL = /* glsl */ `
void fluidFilmMaterial(vec3 p, vec3 n, inout Mat m);
`;

export const FLUID_RENDER_GLSL = /* glsl */ `
// ================================================================ engine/fluid: liquid surface from the simulation
#ifndef FLUID_STEPS
#if ENGINE_QUALITY == 0
#define FLUID_STEPS 64
#else
#define FLUID_STEPS 128
#endif
#endif
uniform sampler2D uFlVol;      // density atlas (render volume layout): r density (1 = rest) + film sheet, g aeration, b speed, a particle density
uniform sampler2D uFlCoarse;   // coarse occupancy atlas (1/4 resolution, dilated): lets the surface march skip empty blocks
uniform sampler2D uFlDist;     // distance to the particle liquid (m), nodes 2 dx apart, filtered: shadow / AO rays
uniform vec3 uFlDN;            // distance field nodes
uniform vec4 uFlDGrid;         // distance field: cell (m), tilesX, margin (m), unused
uniform sampler2D uFlHf;       // heightfield: r depth, g terrain height, b impact speed
uniform sampler2D uFlFilm;     // film atlas: r thickness (m), a wetness
uniform vec3 uFlBMin, uFlBMax, uFlN, uFlCN;
uniform vec4 uFlGrid;          // dx, tilesX, coarse tilesX, iso density (simulation grid: film atlas, coarse blocks of 4 dx)
uniform vec3 uFlVN;            // render volume nodes
uniform vec4 uFlVGrid;         // render volume: cell (m), tilesX, atlas width, atlas height
uniform vec4 uFlHfRect;        // xz min, xz size
uniform vec4 uFlHfInfo;        // texel size (m), min depth (m), on, splash speed
uniform vec4 uFlFilmInfo;      // max thickness (m), on, darken, gloss
uniform vec4 uFlFilmTint;      // rgb tint, a = opacity cap of the thick-film veil
uniform float uFlOn;
uniform vec4 uWatA;            // ior, scattering, roughness, foam
uniform vec4 uWatB;            // scattering anisotropy g (phase), unused x3
uniform vec3 uWatAbsorb, uWatAlbedo, uWatFoamColor;

Water fluidWater() {
  Water w; w.ior = uWatA.x; w.scattering = uWatA.y; w.roughness = uWatA.z; w.foam = uWatA.w; w.phase = uWatB.x;
  w.absorption = uWatAbsorb; w.albedo = uWatAlbedo; w.foamColor = uWatFoamColor;
  return w;
}
// trilinear lookup of a grid atlas at world p (2 bilinear taps). Simulation-grid atlases (film) use the grid's layout;
// the density volume has its own, finer layout (uFlVN / uFlVGrid) and is recognised by its atlas size, so
// fluidAtlas(uFlVol, p) and fluidAtlas(uFlFilm, p) both work.
vec4 fluidAtlasLayout(sampler2D tex, vec3 p, vec3 n, float cell, float tx, vec2 inv) {
  vec3 g = clamp((p - uFlBMin) / cell, vec3(0.0), n - 1.0);
  float z0 = floor(g.z), fz = g.z - z0, z1 = min(z0 + 1.0, n.z - 1.0);
  vec2 a = (g.xy + 0.5 + vec2(mod(z0, tx), floor(z0 / tx)) * n.xy) * inv;
  vec2 b = (g.xy + 0.5 + vec2(mod(z1, tx), floor(z1 / tx)) * n.xy) * inv;
  return mix(texture(tex, a), texture(tex, b), fz);
}
vec4 fluidVolume(vec3 p) { return fluidAtlasLayout(uFlVol, p, uFlVN, uFlVGrid.x, uFlVGrid.y, 1.0 / uFlVGrid.zw); }
vec4 fluidAtlas(sampler2D tex, vec3 p) {
  vec2 size = vec2(textureSize(tex, 0));
  if (size == uFlVGrid.zw) return fluidAtlasLayout(tex, p, uFlVN, uFlVGrid.x, uFlVGrid.y, 1.0 / size);
  return fluidAtlasLayout(tex, p, uFlN, uFlGrid.x, uFlGrid.y, 1.0 / size);
}
float fluidDensity(vec3 p) { return fluidVolume(p).r; }
// gradient of the filtered field over 1.25 render cells (4 taps): smooth normals for reflections / refraction
vec3 fluidNormal(vec3 p) {
  float e = uFlVGrid.x * 1.25;
  vec3 n = vec3(0.0);
  for (int i = ENGINE_ZERO; i < 4; i++) { vec3 o = waterTetra(i); n -= o * fluidDensity(p + o * e); }
  return normalize(n + vec3(0.0, 1e-5, 0.0));
}
// first crossing of the density iso-surface along the ray in [t0, t1]; empty coarse cells are skipped whole
bool fluidMarch(vec3 ro, vec3 rd, float t0, float t1, out float tHit) {
  tHit = 0.0;
  float a, b;
  rd += step(abs(rd), vec3(1e-6)) * 1e-6;
  if (!engineBoxClip(ro, rd, uFlBMin, uFlBMin + (uFlN - 1.0) * uFlGrid.x, a, b)) return false;
  float dx = uFlVGrid.x, cs = uFlGrid.x * 4.0, iso = uFlGrid.w;
  float t = max(max(a, 0.0), t0) + dx * 0.01, tEnd = min(b, t1), last = dx;
  vec3 inv = 1.0 / rd;
  int ctx = int(uFlGrid.z);
  for (int i = ENGINE_ZERO; i < FLUID_STEPS; i++) {
    if (t >= tEnd) return false;
    vec3 p = ro + rd * t;
    ivec3 c = clamp(ivec3(floor((p - uFlBMin) / cs)), ivec3(0), ivec3(uFlCN) - 1);
    float occ = texelFetch(uFlCoarse, ivec2(c.x + (c.z % ctx) * int(uFlCN.x), c.y + (c.z / ctx) * int(uFlCN.y)), 0).r;
    if (occ < iso) {
      vec3 cmin = uFlBMin + vec3(c) * cs;
      vec3 tb = max((cmin - ro) * inv, (cmin + cs - ro) * inv);
      t = max(min(min(tb.x, tb.y), tb.z), t) + dx * 0.05; last = dx * 0.05;
      continue;
    }
    float d = fluidDensity(p);
    if (d > iso) {
      float ta = t - last, tb = t;
      for (int k = ENGINE_ZERO; k < 4; k++) { float tm = 0.5 * (ta + tb); if (fluidDensity(ro + rd * tm) > iso) tb = tm; else ta = tm; }
      tHit = tb; return tHit < tEnd;
    }
    // steps in render cells: where the field reads zero no particle is within 2.5 cells (splat + filter support) and
    // the smallest drop is about a cell across, so the step can be longer there
    last = d < 0.004 * iso ? dx * 1.7 : dx * mix(0.9, 0.3, clamp(d / iso, 0.0, 1.0));
    t += last;
  }
  return false;
}
// liquid thickness behind a surface point along dir (m), up to maxLen
float fluidThickness(vec3 p, vec3 dir, float maxLen) {
  float dx = uFlGrid.x * 0.5, len = 0.0; int outN = 0;
  for (int i = ENGINE_ZERO; i < 12; i++) {
    float s = (float(i) + 0.5) * dx;
    if (s > maxLen) break;
    if (fluidDensity(p + dir * s) > uFlGrid.w * 0.7) { len = s + 0.5 * dx; outN = 0; } else if (++outN >= 2) break;
  }
  return min(max(len, 0.5 * dx), maxLen);
}
// Distance bound toward the particle liquid for shadow / AO rays (the scene's mapShadow() takes the min with its own
// field, so jets and splashes cast soft shadows). Two filtered fields, no per-cell decision: far from the liquid the
// distance transform (minus its margin), within ~2 render cells the density as a pseudo distance (negative inside).
// Both are trilinear lookups, so the shadow follows the liquid's shape and its penumbra is smooth.
float fluidShadowDist(vec3 p) {
  if (uFlOn < 0.5) return 1e3;
  vec3 q = clamp(p, uFlBMin, uFlBMin + (uFlN - 1.0) * uFlGrid.x);
  float outside = length(p - q);
  float far = fluidAtlasLayout(uFlDist, q, uFlDN, uFlDGrid.x, uFlDGrid.y, 1.0 / vec2(textureSize(uFlDist, 0))).r - uFlDGrid.z;
  float reach = 1.5 * uFlVGrid.x;          // a node that reads zero density is at least this far from the surface
  if (far >= reach) return max(far, outside);
  float d = fluidVolume(q).a, iso = uFlGrid.w;
  float near = d < iso ? (1.0 - d / iso) * reach : (iso - d) * uFlVGrid.x * 2.0;
  return max(max(far, near), outside);
}
// heightfield pool: the surface b + h above an opaque hit that lies under it
vec3 fluidHf(vec2 xz) { return texture(uFlHf, (xz - uFlHfRect.xy) / uFlHfRect.zw).rgb; }
// depth and impact speed filtered over ~5 columns (9 bilinear taps); columns on another terrain level (a table edge,
// a T-slot) are left out. A thin layer is a few noisy columns deep: the filtered depth gives it one clean outline.
vec3 fluidHfSmooth(vec2 xz, float ground) {
  float e = 1.5 * uFlHfInfo.x, ws = 0.0; vec3 s = vec3(0.0);
  for (int j = ENGINE_ZERO - 1; j <= 1; j++) for (int i = ENGINE_ZERO - 1; i <= 1; i++) {
    vec3 h = fluidHf(xz + vec2(float(i), float(j)) * e);
    float w = (i == 0 ? 2.0 : 1.0) * (j == 0 ? 2.0 : 1.0) * step(abs(h.g - ground), 1.5e-3);
    s += w * h; ws += w;
  }
  return ws > 0.0 ? s / ws : vec3(0.0, ground, 0.0);
}
bool fluidPool(vec3 ro, vec3 rd, float tHit, out float t, out vec3 n, out float depth, out float fade, out float foam) {
  t = tHit; n = vec3(0.0, 1.0, 0.0); depth = 0.0; fade = 0.0; foam = 0.0;
  if (uFlHfInfo.z < 0.5 || tHit > 1e8) return false;
  vec3 ph = ro + rd * tHit;
  vec2 uv = (ph.xz - uFlHfRect.xy) / uFlHfRect.zw;
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return false;
  vec2 size = vec2(textureSize(uFlHf, 0));
  vec3 hn = texelFetch(uFlHf, ivec2(clamp(uv * size, vec2(0.0), size - 1.0)), 0).rgb;
  vec3 hl = texture(uFlHf, uv).rgb;
  // near a terrain step (table edge) the filtered terrain is a ramp: use the nearest column's level there
  float ground = abs(hl.g - hn.g) > 1.5e-3 ? hn.g : hl.g;
  if (ph.y < ground - 4e-3) return false;
  vec3 h = fluidHfSmooth(ph.xz, ground);
  float md = uFlHfInfo.y;
  if (h.r < md * 0.5 || ph.y > ground + h.r + 1e-4) return false;
  float surf = ground + h.r;
  if (rd.y < -1e-3) t = clamp((surf - ro.y) / rd.y, max(tHit - 0.25, 0.0), tHit);
  vec3 ps = ro + rd * t;
  depth = max(h.r, 1e-5);
  float e = 2.0 * uFlHfInfo.x;
  vec3 hx0 = fluidHf(ps.xz - vec2(e, 0.0)), hx1 = fluidHf(ps.xz + vec2(e, 0.0)), hz0 = fluidHf(ps.xz - vec2(0.0, e)), hz1 = fluidHf(ps.xz + vec2(0.0, e));
  vec2 gr = vec2((hx1.r + hx1.g) - (hx0.r + hx0.g), (hz1.r + hz1.g) - (hz0.r + hz0.g)) / (2.0 * e);
  // terrain steps are not liquid slopes; a layer near the minimum depth lies flat (a sheen, no ripples of its own)
  gr *= step(max(abs(hx1.g - hx0.g), abs(hz1.g - hz0.g)), 1.5e-3) * smoothstep(md, md * 4.0, h.r);
  n = normalize(vec3(-gr.x, 1.0, -gr.y));
  fade = smoothstep(md * 0.6, md * 1.6, h.r);
  foam = clamp(h.b / max(uFlHfInfo.w, 1e-3) - 0.3, 0.0, 1.0) * smoothstep(md * 1.5, md * 5.0, h.r);
  return fade > 0.0;
}
// thin film: a wet layer on the scene's surfaces. Subtle by design: wet darkening + a smoother, slightly stronger
// highlight everywhere the film is, and a faint milky veil (capped at uFlFilmTint.a) only where it is thick (a rivulet
// core, a draining sheet). All lookups are filtered: 5 trilinear taps spread over ~1.5 cells in the tangent plane.
vec4 fluidFilmAt(vec3 p, vec3 n) {
  vec3 t1 = normalize(cross(n, abs(n.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0))), t2 = cross(n, t1);
  float e = 0.75 * uFlGrid.x;
  return 0.36 * fluidAtlas(uFlFilm, p) + 0.16 * (fluidAtlas(uFlFilm, p + (t1 + t2) * e) + fluidAtlas(uFlFilm, p - (t1 + t2) * e)
    + fluidAtlas(uFlFilm, p + (t1 - t2) * e) + fluidAtlas(uFlFilm, p - (t1 - t2) * e));
}
void fluidFilmMaterial(vec3 p, vec3 n, inout Mat m) {
  if (uFlOn < 0.5 || uFlFilmInfo.y < 0.5) return;
  if (any(lessThan(p, uFlBMin)) || any(greaterThan(p, uFlBMax))) return;
  vec4 f0 = fluidAtlas(uFlFilm, p);
  if (f0.a <= 0.0 && f0.r <= 0.0) return;   // dry here: the wide taps only matter inside the film's smooth border
  vec4 f = fluidFilmAt(p, n);
  float wet = smoothstep(0.0, 1.0, clamp(f.a, 0.0, 1.0));
  float tn = clamp(f.r / uFlFilmInfo.x, 0.0, 1.0);          // thickness / cap
  if (wet <= 0.002 && tn <= 0.0) return;
  // sub-grid variation on steep faces: smooth, low contrast (+-18 %), rivulet scale (~2 cm across, long along the fall)
  vec3 across = normalize(cross(n, vec3(0.0, 1.0, 0.0)) + vec3(1e-5));
  float steep = 1.0 - abs(n.y);
  float riv = noise3(vec3(dot(p, across) * 45.0 + 0.5 * sin(p.y * 21.0), p.y * 5.0, dot(p, n) * 2.0));
  tn *= 1.0 + steep * 0.36 * (riv - 0.5);
  wet *= 1.0 - steep * 0.12 * (1.0 - riv) * (1.0 - tn);
  Water w = fluidWater();
  // veil: opacity from the film's own thickness scale (independent of the bulk scattering coefficient), capped; on very
  // dark glossy surfaces (glass) white on black would be maximal contrast, so it is weakened there
  float lum = dot(m.albedo, vec3(0.3333));
  float milk = uFlFilmTint.a * smoothstep(0.12, 0.75, tn) * mix(0.3, 1.0, smoothstep(0.02, 0.2, lum));
  vec3 tint = exp(-w.absorption * tn * uFlFilmInfo.x * 40.0);   // absorption path: oil tints, emulsion barely
  m.albedo *= mix(vec3(1.0), tint * (1.0 - uFlFilmInfo.z), wet);
  m.albedo = mix(m.albedo, w.albedo * uFlFilmTint.rgb, milk);
  // the liquid's smooth surface replaces the micro-roughness: sheen, never a mirror
  m.roughness = mix(m.roughness, min(m.roughness, mix(0.16, 0.09, tn)), wet * uFlFilmInfo.w);
  m.spec = mix(m.spec, max(m.spec, 0.05), wet);
  m.metal *= 1.0 - milk * 0.5;
}
// atmosphere() body: nearest liquid surface (particle field or pool) before the opaque hit, shaded by engine/water
vec4 fluidAtmosphere(vec3 ro, vec3 rd, float tHit, Env e) {
  if (uFlOn < 0.5) return vec4(0.0);
  float tP = 1e9, tW = 1e9, depth, fade, pfoam; vec3 nW;
  bool hp = fluidMarch(ro, rd, 0.0, min(tHit, 1e4), tP);
  bool hw = fluidPool(ro, rd, tHit, tW, nW, depth, fade, pfoam);
  if (!hp && !hw) return vec4(0.0);
  Water w = fluidWater();
  WaterHit h;
  float a = 1.0;
  if (hp && (!hw || tP <= tW)) {
    h.t = tP; h.p = ro + rd * tP; h.n = fluidNormal(h.p);
    vec4 v = fluidAtlas(uFlVol, h.p);
    h.foam = v.g;
    // self occlusion: liquid just outside the surface along the normal (folds, the root of a splash)
    h.occ = 1.0 - 0.75 * smoothstep(0.1, 0.9, fluidDensity(h.p + h.n * uFlGrid.x * 1.6) / uFlGrid.w * 0.5);
    // the splat kernel inflates the iso-surface by about half a cell on each side of a thin sheet / droplet
    h.thickness = max(fluidThickness(h.p, waterRefractDir(rd, h.n, w.ior), max(tHit - tP, 1e-3)) - 0.5 * uFlGrid.x, 0.2 * uFlGrid.x);
  } else {
    h.t = tW; h.p = ro + rd * tW; h.n = nW; h.foam = pfoam; h.occ = 1.0;
    vec3 T = waterRefractDir(rd, nW, w.ior);
    h.thickness = min(depth / max(-T.y, 0.08), max(tHit - tW, depth));
    a = fade;
  }
  vec4 c = waterShade(w, ro, rd, h, e);
  return vec4(c.rgb * a * c.a, c.a * a);
}
`;
