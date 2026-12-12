// GPU heightfield terrain GLSL (engine/terrain). Generated per terrain by terrainGlsl(cfg); used through createTerrain()
// (terrain.js), which also owns the CPU master copy. The procedural base is written twice, in JS (baseHeightFn) and GLSL
// (baseGlsl), with the same constants, so CPU heightAt() and the shader agree.
//
// GLSL provided (single terrain per program):
//   float terrainBase(vec2 xz)      procedural base only (0 without a base)
//   float terrainHeight(vec2 xz)    base + bilinear heightfield displacement (displacement fades to 0 within one cell outside the extent)
//   float terrainSDF(vec3 p)        Lipschitz-safe: max((p.y - h) / sqrt(1 + s^2), p.y - maxHeight), s = terrainSlope() = the
//                                   measured slope bound (<name>Slope uniform, TERRAIN_SLOPE_U; <= maxSlope), with an early out above
//                                   the height range (no texture fetch)
//   vec3  terrainNormal(vec2 xz)    central differences of terrainHeight
//   vec2  terrainRange()            (min, max) total height bound; <name>Range uniform once uploaded, base range before
// Needs: scene.textures2d[<name>] (sampler2D + <name>Ready, engine), scene.uniforms[<name>Range] (vec2) and [<name>Slope] (float), provided by
// createTerrain() as terrain.textures2d / terrain.uniforms (or terrain.extendScene(model.scene)).

const f = (x) => { const s = (+x).toPrecision(9); return /[.eE]/.test(s) ? s : `${s}.0`; };

// ---------------------------------------------------------------- procedural bases
// 'dunes': warped, skewed long dunes (crest asymmetry), a crossing secondary set and wind ripples. Range [-ripple, amp + ripple].
// Max slope about 0.21 * amp / scale + 4.9 * ripple / scale (amp 1.5, ripple 0.03: ~0.46).
// ripples: 'straight' (default: one sine) | 'curved' (two wavelengths, phase-warped, weaker on steep faces; amplitude
// about 0.55 x ripple, max slope about 0.21 * amp / scale + 2.1 * ripple / scale).
export const DUNES_DEFAULT = Object.freeze({ type: 'dunes', amp: 1.5, ripple: 0.03, scale: 1, y: 0, ripples: 'straight' });

export function normalizeBase(base) {
  if (!base) return null;
  if (base === 'dunes') return { ...DUNES_DEFAULT };
  if (typeof base === 'object' && (base.type || 'dunes') === 'dunes') return { ...DUNES_DEFAULT, ...base, type: 'dunes' };
  throw new Error(`createTerrain: unknown base ${JSON.stringify(base)}`);
}

// [min, max] of the base height
export function baseRange(B) {
  if (!B) return [0, 0];
  return [B.y - Math.abs(B.ripple), B.y + Math.abs(B.amp) + Math.abs(B.ripple)];
}

// Analytic bounds of the base gradient |grad h| and of its second derivative (per metre), from the dunes formula
// (componentwise maxima of the partial derivatives, then hypot). amp 1.5, ripple 0.03: slope bound 0.54 (sampled max ~0.37).
export function baseSlopeBound(B) {
  if (!B) return 0;
  const a = Math.abs(B.amp), r = Math.abs(B.ripple), sc = Math.abs(B.scale) || 1;
  const wx = 2.6 * 0.071, wz = 3.1 * 0.053;                             // |dw/dx|, |dw/dz|
  const s1x = 0.19 * (1 + wx), s1z = 0.06 + 0.19 * wz;                  // |ds1/dx|, |ds1/dz|
  const s2x = 0.07 + 0.2 * wx, s2z = 0.11 + 0.2 * wz;
  const d1 = 0.65 * 2 * 0.5 * 1.45, d2 = 0.35 * 0.5;                    // max |d(0.65 d1^2)/ds1|, |d(0.35 d2)/ds2|
  const curved = B.ripples === 'curved';
  const gx = a * (d1 * s1x + d2 * s2x) + r * (curved ? 2.10 : 4.7 + 0.8 * wx);
  const gz = a * (d1 * s1z + d2 * s2z) + r * (curved ? 1.20 : 1.6 + 0.8 * wz);
  return Math.hypot(gx, gz) / sc;
}
// bound on |second derivative| of terrainBase. Ripple: ripple * |grad(4.7 x + 1.6 z + 0.8 w)|^2, that gradient
// <= hypot(4.7 + 0.8 wx, 1.6 + 0.8 wz) ~ 5.15 -> 5.2 (w's own curvature adds < 0.02); sampled max 26.5 vs 5.2^2 = 27.
// Amp: the dune terms' |d2/ds2| times |grad s|^2 is ~0.15; 0.2 with margin (sampled max 0.06).
export function baseCurvBound(B) {
  if (!B) return 0;
  const sc = Math.abs(B.scale) || 1;
  const k = B.ripples === 'curved' ? 4.5 : 5.2;   // curved: |grad| of the faster ripple ~ 4.5 (its amplitude is 0.55 x)
  return (Math.abs(B.ripple) * k * k + Math.abs(B.amp) * 0.2) / (sc * sc);
}

// JS twin of the GLSL terrainBase (keep the two in step)
export function baseHeightFn(B) {
  if (!B) return () => 0;
  const { amp, ripple, y } = B, is = 1 / B.scale, sin = Math.sin, curved = B.ripples === 'curved';
  return (x, z) => {
    x *= is; z *= is;
    const w = 2.6 * sin(0.071 * x + 0.9) + 3.1 * sin(0.053 * z - 0.4);
    const s1 = 0.19 * (x + w) + 0.06 * z;
    const d1 = 0.5 + 0.5 * sin(s1 + 0.45 * sin(s1));
    const s2 = 0.11 * z - 0.07 * x + 1.3 + 0.2 * w;
    const d2 = 0.5 + 0.5 * sin(s2);
    if (!curved) return y + amp * (0.65 * d1 * d1 + 0.35 * d2) + ripple * sin(4.7 * x + 1.6 * z + 0.8 * w);
    const ph1 = s1 + 0.45 * sin(s1);
    const steep = Math.abs(Math.cos(ph1));
    const ampK = 0.55 * (0.28 + 0.72 * (1 - steep)); // smaller than the ripple param, weaker on the steep face
    const warpA = 2.4 * sin(0.31 * x + 0.22 * z + 0.6) + 1.6 * sin(-0.18 * x + 0.27 * z + 2.1);
    const warpB = 1.7 * sin(0.23 * x - 0.19 * z + 1.3) + 1.1 * sin(0.11 * z + 0.4);
    const rip = ampK * (0.68 * sin(2.15 * x + 1.25 * z + warpA + 0.35 * w) + 0.32 * sin(3.55 * x - 0.85 * z + warpB));
    return y + amp * (0.65 * d1 * d1 + 0.35 * d2) + ripple * rip;
  };
}

function baseGlsl(B) {
  if (!B) return 'float terrainBase(vec2 xz) { return 0.0; }';
  return `float terrainBase(vec2 xz) {
  xz *= ${f(1 / B.scale)};
  float x = xz.x, z = xz.y;
  float w = 2.6 * sin(0.071 * x + 0.9) + 3.1 * sin(0.053 * z - 0.4);
  float s1 = 0.19 * (x + w) + 0.06 * z;
  float d1 = 0.5 + 0.5 * sin(s1 + 0.45 * sin(s1));
  float s2 = 0.11 * z - 0.07 * x + 1.3 + 0.2 * w;
  float d2 = 0.5 + 0.5 * sin(s2);
${B.ripples === 'curved' ? `  float ph1 = s1 + 0.45 * sin(s1);
  float steep = abs(cos(ph1));
  float ampK = 0.55 * (0.28 + 0.72 * (1.0 - steep));
  float warpA = 2.4 * sin(0.31 * x + 0.22 * z + 0.6) + 1.6 * sin(-0.18 * x + 0.27 * z + 2.1);
  float warpB = 1.7 * sin(0.23 * x - 0.19 * z + 1.3) + 1.1 * sin(0.11 * z + 0.4);
  float rip = ampK * (0.68 * sin(2.15 * x + 1.25 * z + warpA + 0.35 * w) + 0.32 * sin(3.55 * x - 0.85 * z + warpB));
  return ${f(B.y)} + ${f(B.amp)} * (0.65 * d1 * d1 + 0.35 * d2) + ${f(B.ripple)} * rip;`
  : `  return ${f(B.y)} + ${f(B.amp)} * (0.65 * d1 * d1 + 0.35 * d2) + ${f(B.ripple)} * sin(4.7 * x + 1.6 * z + 0.8 * w);`}
}`;
}

// ---------------------------------------------------------------- terrain GLSL
// cfg = { name, size: [nx, nz], extent: [x0, z0, x1, z1], base (normalized), maxSlope }
export function terrainGlsl({ name, size, extent, base, maxSlope }) {
  const [nx, nz] = size, [x0, z0, x1, z1] = extent;
  const [bmin, bmax] = baseRange(base);
  const k = 1 / Math.sqrt(1 + maxSlope * maxSlope);
  const s0 = Math.min(maxSlope, baseSlopeBound(base));
  const cell = Math.min((x1 - x0) / (nx - 1), (z1 - z0) / (nz - 1));
  return `
// ---- terrain heightfield "${name}" (engine/terrain): ${nx}x${nz} samples over x ${x0}..${x1}, z ${z0}..${z1} m
#define TERRAIN_TEX ${name}
const vec4 TERRAIN_EXTENT = vec4(${f(x0)}, ${f(z0)}, ${f(x1)}, ${f(z1)});
const vec2 TERRAIN_N = vec2(${f(nx)}, ${f(nz)});
const float TERRAIN_K = ${f(k)};          // worst case: 1 / sqrt(1 + maxSlope^2), maxSlope = ${maxSlope}
const float TERRAIN_BASE_SLOPE = ${f(s0)}; // analytic base slope bound (used before the first upload)
#define TERRAIN_SLOPE_U ${name}Slope      // measured slope bound uniform (scene.uniforms, set by terrain.upload)
const float TERRAIN_CELL = ${f(cell)};
const vec2 TERRAIN_BASE_RANGE = vec2(${f(bmin)}, ${f(bmax)});
${baseGlsl(base)}
// displacement above the base (metres): bilinear over the sample grid (texel centres = samples); fades to 0 within one cell
// outside the extent; 0 until the first upload
float terrainDisp(vec2 xz) {
  if (${name}Ready < 0.5) return 0.0;
  vec2 g = (xz - TERRAIN_EXTENT.xy) / (TERRAIN_EXTENT.zw - TERRAIN_EXTENT.xy) * (TERRAIN_N - 1.0);
  vec2 o = max(-g, g - (TERRAIN_N - 1.0));
  float m = clamp(1.0 - max(o.x, o.y), 0.0, 1.0);
  if (m <= 0.0) return 0.0;
  return texture(${name}, (clamp(g, vec2(0.0), TERRAIN_N - 1.0) + 0.5) / TERRAIN_N).r * m;
}
float terrainHeight(vec2 xz) { return terrainBase(xz) + terrainDisp(xz); }
vec2 terrainRange() { return ${name}Ready > 0.5 ? ${name}Range : TERRAIN_BASE_RANGE; }
// current Lipschitz slope bound s (<= maxSlope) and k = 1 / sqrt(1 + s^2)
float terrainSlope() {
#ifdef TERRAIN_FIXED_SLOPE
  return ${f(maxSlope)};
#else
  return ${name}Ready > 0.5 && TERRAIN_SLOPE_U > 0.0 ? TERRAIN_SLOPE_U : TERRAIN_BASE_SLOPE;
#endif
}
float terrainK() { float s = terrainSlope(); return inversesqrt(1.0 + s * s); }
float terrainSDF(vec3 p) {
  vec2 r = terrainRange();
  float k = terrainK();
  float above = p.y - r.y;                    // the plane above every height: exact lower bound up there
  if (above >= (p.y - r.x) * k) return above;   // no Lipschitz value can beat it: skip the fetch
  return max((p.y - terrainHeight(p.xz)) * k, above);
}
vec3 terrainNormal(vec2 xz) {
  float e = 0.5 * TERRAIN_CELL;
  float hx = terrainHeight(xz + vec2(e, 0.0)) - terrainHeight(xz - vec2(e, 0.0));
  float hz = terrainHeight(xz + vec2(0.0, e)) - terrainHeight(xz - vec2(0.0, e));
  return normalize(vec3(-hx, 2.0 * e, -hz));
}
`;
}
