// engine/matlayer: surface-evaluation GLSL (GLSL ES 3.00), `ml_` prefix. Spliced after the wrapped model's GLSL by
// layer.js; everything here runs once per pixel at the final hit (inside material()), never inside the march loop.
// Only ml_d* (micro-displacement, ML_DISPLACE_GLSL) is called from map(), and only inside the displacement shell.
//
//   MlCtx   what a material sees: P / N (world or link space), up, the pixel footprint (dPdx, dPdy, fw), curvature, AO
//   MlS     a layered surface sample: albedo, roughness, metal, spec, emissive, occ, shading normal n, height, sss
//   ml_footprint   analytic ray differentials: the world-space extent of one pixel on the tangent plane
//   ml_triplanar   UV-free PBR sampling from two texture arrays with whiteout normal blending and textureGrad
//   ml_fieldTaps   signed curvature of the wrapped field from 5 taps + jitter-free AO taps (one call site)
//   ml_decal       box-projected decal with normal-angle and depth fade
import { ML_VALUE_LIP } from './noise.glsl.js';

export const ML_STRUCTS_GLSL = /* glsl */ `
// ================================================================ engine/matlayer surface evaluation
struct MlCtx { vec3 P; vec3 N; vec3 up; vec3 dPdx; vec3 dPdy; float fw; float curv; float ao; float t; float id; };
struct MlS { vec3 albedo; float roughness; float metal; float spec; vec3 emissive; float occ; vec3 n; float height; float sss; float bump; float bumpFreq; };

MlS ml_surface(MlCtx c) {
  MlS s;
  s.albedo = vec3(0.8); s.roughness = 0.9; s.metal = 0.0; s.spec = 0.04; s.emissive = vec3(0.0); s.occ = 1.0;
  s.n = c.N; s.height = 0.5; s.sss = 0.0; s.bump = 0.0; s.bumpFreq = 40.0;
  return s;
}
MlS ml_mix(MlS a, MlS b, float k) {
  MlS s;
  s.albedo = mix(a.albedo, b.albedo, k); s.roughness = mix(a.roughness, b.roughness, k); s.metal = mix(a.metal, b.metal, k);
  s.spec = mix(a.spec, b.spec, k); s.emissive = mix(a.emissive, b.emissive, k); s.occ = mix(a.occ, b.occ, k);
  s.n = normalize(mix(a.n, b.n, k)); s.height = mix(a.height, b.height, k); s.sss = mix(a.sss, b.sss, k);
  s.bump = mix(a.bump, b.bump, k); s.bumpFreq = mix(a.bumpFreq, b.bumpFreq, k);
  return s;
}
// height-aware blend factor: the upper layer fills the low parts of the lower layer first (paint in pits, sand in grooves)
float ml_heightMask(float mask, float height, float contrast) {
  float c = clamp(contrast, 0.0, 1.0), w = mix(0.5, 0.08, c);
  return smoothstep(0.5 - w, 0.5 + w, mask * (1.0 + c) - height * c);
}
vec3 ml_tetra(int i) { return 0.5773503 * (2.0 * vec3(float(((i + 3) >> 1) & 1), float((i >> 1) & 1), float(i & 1)) - 1.0); }

// Pixel footprint on the tangent plane (ray differentials, Igehy 1999, first order): dPdx / dPdy are the world-space
// steps of the hit point for one pixel right / up. The grazing angle is clamped (anisotropy <= ~12, inside the 16x
// hardware limit). The engine calls material() for primary hits only (the path tracer's bounce vertices reuse it).
void ml_footprint(vec3 p, vec3 n, out vec3 dPdx, out vec3 dPdy, out float fw) {
  vec3 rd = p - uCamPos; float t = max(length(rd), 1e-6); rd /= t;
  float dn = dot(rd, n); dn = (dn < 0.0 ? -1.0 : 1.0) * max(abs(dn), 0.08);
  vec3 dx = uCamRot[0] * gPixel, dy = uCamRot[1] * gPixel;
  dPdx = t * (dx - rd * (dot(dx, n) / dn));
  dPdy = t * (dy - rd * (dot(dy, n) / dn));
  fw = t * gPixel;
}
`;

// Triplanar PBR sampling. Texture arrays (one layer per set):
//   mlTexA  sRGB8_ALPHA8  rgb = base colour, a = height
//   mlTexB  RGBA8         rg = tangent normal xy (OpenGL convention), b = roughness, a = ambient occlusion
// uv per plane: X -> p.zy, Y -> p.xz, Z -> p.xy (tiles per metre = scale). Mip level and anisotropy come from the
// analytic footprint through textureGrad (screen derivatives are meaningless inside the ray state machine).
// Normals: whiteout blend (Barre-Brisebois & Hill 2012; Golus 2017, "Normal Mapping for a Triplanar Shader").
// Planes whose blend weight falls under ML_TRI_MINW are skipped (2 fetches each).
export const ML_TRIPLANAR_GLSL = /* glsl */ `
uniform highp sampler2DArray mlTexA;
uniform highp sampler2DArray mlTexB;
MlS ml_triplanar(MlCtx c, vec3 P, int layer, float scale, float blendK, float lodScale, float nStrength, float metal) {
  MlS s = ml_surface(c);
  vec3 w = pow(abs(c.N), vec3(blendK));
  w /= (w.x + w.y + w.z);
  w = max(w - ML_TRI_MINW, 0.0);
  w /= (w.x + w.y + w.z);
  vec3 q = P * scale, gx = c.dPdx * (scale * lodScale * ML_LOD_SCALE), gy = c.dPdy * (scale * lodScale * ML_LOD_SCALE);
  float L = float(layer);
  vec4 a = vec4(0.0), b = vec4(0.0); vec3 n = vec3(0.0);
  if (w.x > 0.0) {
    vec4 ta = textureGrad(mlTexA, vec3(q.zy, L), gx.zy, gy.zy), tb = textureGrad(mlTexB, vec3(q.zy, L), gx.zy, gy.zy);
    vec2 t = tb.xy * 2.0 - 1.0; float tz = sqrt(max(1.0 - dot(t, t), 0.0)); t *= nStrength;
    a += ta * w.x; b += tb * w.x; n += w.x * vec3(tz * c.N.x, t.y + c.N.y, t.x + c.N.z);
  }
  if (w.y > 0.0) {
    vec4 ta = textureGrad(mlTexA, vec3(q.xz, L), gx.xz, gy.xz), tb = textureGrad(mlTexB, vec3(q.xz, L), gx.xz, gy.xz);
    vec2 t = tb.xy * 2.0 - 1.0; float tz = sqrt(max(1.0 - dot(t, t), 0.0)); t *= nStrength;
    a += ta * w.y; b += tb * w.y; n += w.y * vec3(t.x + c.N.x, tz * c.N.y, t.y + c.N.z);
  }
  if (w.z > 0.0) {
    vec4 ta = textureGrad(mlTexA, vec3(q.xy, L), gx.xy, gy.xy), tb = textureGrad(mlTexB, vec3(q.xy, L), gx.xy, gy.xy);
    vec2 t = tb.xy * 2.0 - 1.0; float tz = sqrt(max(1.0 - dot(t, t), 0.0)); t *= nStrength;
    a += ta * w.z; b += tb * w.z; n += w.z * vec3(t.x + c.N.x, t.y + c.N.y, tz * c.N.z);
  }
  s.albedo = a.rgb; s.height = a.a; s.roughness = b.b; s.occ = b.a; s.metal = metal;
  s.n = normalize(n);
  return s;
}
`;

// Field taps at the hit, in ONE loop with a single mlBaseMap call (layer.js emits one call for all materials, so the
// wrapped field has one extra call site). Returns (curvature, ambient occlusion).
// Curvature: lap(f) / |grad f| from 4 tetrahedral taps and the centre, times the tap radius h (dimensionless: 2 h / r on
// a sphere of radius r, about +-1 on a sharp 90 degree edge, 0 on flats). Dividing by |grad f| makes it independent of
// the field's local scale, so under-estimating (scaled) fields read the same as exact ones. Positive = convex (edges,
// bumps), negative = concave (creases, cavities). 5 field samples.
// Ambient occlusion: the engine's tap AO (render/shaders/ao.glsl.js: same heights, weights and resolve) WITHOUT its
// per-sample jitter. While accumulating (uStochastic) the engine jitters the tap heights per pixel and sample; a wear
// mask thresholds the AO, so the jitter would come out as grain in stills and shimmer in videos. layer.js takes these
// taps only then; moving frames already have fixed taps and use the engine's value (no extra cost live).
export const ML_WEAR_GLSL = /* glsl */ `
vec2 ml_fieldTaps(vec3 p, vec3 n, float h, bool wantCurv, bool wantAo) {
  float s = 0.0, f0 = 0.0, occ = 0.0, ws = 0.0, R = max(uAoRadius, 1e-3); vec3 g = vec3(0.0);
#if ML_CURV
  int i0 = wantCurv ? 0 : 5;
#else
  int i0 = 5;
#endif
  int i1 = wantAo ? 5 + ENGINE_AO_TAPS : 5;
  for (int i = i0 + ENGINE_ZERO; i < i1; i++) {
    vec3 e = i < 4 ? ml_tetra(i) : vec3(0.0);
    float k = float(i - 5) / float(ENGINE_AO_TAPS - 1), ah = R * (k + 1.0 / 15.0);
    if (i >= 5) gPass = 3;                       // the engine's AO taps run in pass 3 (models may simplify their field there)
    float f = mlBaseMap(i < 5 ? p + e * h : p + n * ah).x;
    if (i < 4) { s += f; g += e * f; } else if (i == 4) f0 = f;
    else { float w = pow(0.9, 4.0 * k); occ += (ah - f) * w; ws += w; }
  }
  gPass = 1;
  return vec2(i0 == 0 ? clamp(2.0 * (s - 4.0 * f0) / max(length(g), 1e-9), -4.0, 4.0) : 0.0,
    ws > 0.0 ? clamp(1.0 - 0.45 * 4.0951 * (occ / ws) / R, 0.0, 1.0) : 1.0);
}
`;

// Box-projected decals. The decal matrix (three rows r0, r1, r2 of a world -> decal affine map) takes the decal box to
// the unit cube [-0.5, 0.5]^3: xy = image, z = projection axis (the decal faces +z). Fades: normal angle (surface normal
// against the projection axis, smoothstep over fade.xy) and depth (outer 30 % of the box depth).
export const ML_DECAL_GLSL = /* glsl */ `
uniform highp sampler2DArray mlTexD;
vec4 ml_decal(MlCtx c, vec3 P, vec3 N, int layer, vec4 r0, vec4 r1, vec4 r2, vec2 fade) {
#if ML_DECALS
  vec4 p4 = vec4(P, 1.0);
  vec3 q = vec3(dot(r0, p4), dot(r1, p4), dot(r2, p4));
  if (any(greaterThan(abs(q), vec3(0.5)))) return vec4(0.0);
  float k = smoothstep(fade.x, fade.y, dot(N, normalize(r2.xyz))) * (1.0 - smoothstep(0.35, 0.5, abs(q.z)));
  if (k <= 0.0) return vec4(0.0);
  vec2 gx = vec2(dot(r0.xyz, c.dPdx), dot(r1.xyz, c.dPdx)), gy = vec2(dot(r0.xyz, c.dPdy), dot(r1.xyz, c.dPdy));
  vec4 t = textureGrad(mlTexD, vec3(q.xy + 0.5, float(layer)), gx, gy);
  return vec4(t.rgb, t.a * k);
#else
  return vec4(0.0);
#endif
}
`;

// Micro-displacement patterns g(p), each with a known range and Lipschitz constant (see displace.js for the bounds):
//   ml_dCast     fbm of value noise, [-1, 1]           cast / sand-blasted texture
//   ml_dKnurl    diamond knurl on a cylinder, [0, 1]   two opposed helical groove families, windowed radially / axially
//   ml_dWeld     scalloped ripples along a line, [0, 1]
//   ml_dGrooves  triangular grooves across a direction, [0, 1]   machining marks, threads, ribbing
export const ML_DISPLACE_GLSL = /* glsl */ `
float ml_tri(float x) { return abs(fract(x) - 0.5) * 2.0; }
float ml_dCast(vec3 p, float scale, int oct) { return ml_fbmValue(p * scale, oct, 2.0, 0.5, 0.0); }
float ml_dKnurl(vec3 p, vec3 o, vec3 ax, float count, float lead, float rMin, vec3 zw) {
  vec3 q = p - o; float z = dot(q, ax); vec3 r = q - ax * z;
  // windows: radial (the pattern needs r >= rMin for its bound) and axial (zw = z0, z1, fade length), both smoothstep
  float w = smoothstep(rMin, 1.25 * rMin, length(r)) * smoothstep(zw.x, zw.x + zw.z, z) * (1.0 - smoothstep(zw.y - zw.z, zw.y, z));
  if (w <= 0.0) return 0.0;
  vec3 u = normalize(cross(ax, abs(ax.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0))), v = cross(ax, u);
  float th = atan(dot(r, v), dot(r, u)) * (count / 6.28318531), zz = z / lead;
  return w * (1.0 - max(ml_tri(th + zz), ml_tri(th - zz)));
}
float ml_dWeld(vec3 p, vec3 a, vec3 dir, float pitch) { return abs(sin(3.14159265 * dot(p - a, dir) / pitch)); }
float ml_dGrooves(vec3 p, vec3 dir, float pitch) { return ml_tri(dot(p, dir) / pitch); }
`;

export { ML_VALUE_LIP };
