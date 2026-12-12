// Maw test bench for the worm kit's maw module (../wormkit.maw.glsl.js): a straight body tube of head radius
// R = 0.5 m along -Z, its lip at the origin (mouth facing +Z, axis 0.8 m above a sand floor). The kit core's
// uniforms and helpers (wkMaw, wkBreath, wk_fp, wk_hash, wk_wf, WK_* palette) are stood in for here.
import { SDFKIT_CORE } from '../../../core/index.js';
import { DEFORM_BREATHE_GLSL } from '../../../motion/index.js';
import { WK_MAW_GLSL, wkMawCounts } from '../wormkit.maw.glsl.js';

const GLSL = /* glsl */ `
${SDFKIT_CORE}
${DEFORM_BREATHE_GLSL}
// ---- stand-ins for the kit core
vec4 wkMaw;      // x gape, y maw pulse, z rim pulse 0..1, w needle count scale
vec4 wkBreath;   // x breaths, y weight, z depth
float wk_fp() { return lod > 0.5 ? max(gRayT, 0.0) * gPixel : 0.0; }
const vec3 WK_SANDSTONE = vec3(0.78, 0.61, 0.41);
const vec3 WK_PALESPINE = vec3(0.92, 0.81, 0.63);
const vec3 WK_THROAT = vec3(0.12, 0.07, 0.04);
float wk_hash(float a, float b) { return fract(sin(a * 12.9898 + b * 78.233) * 43758.5453); }
float wk_wf(vec3 q, float size) {
  float k = 6.28318530718 / size;
  float w1 = cos(k * dot(q, vec3(0.802, 0.267, 0.535)) + 0.3);
  float w2 = cos(k * dot(q, vec3(-0.282, 0.845, 0.454)) + 1.9);
  float w3 = cos(k * dot(q, vec3(0.371, -0.557, 0.743)) + 4.1);
  float w4 = cos(k * dot(q, vec3(-0.640, -0.320, 0.698)) + 2.6);
  float w5 = cos(k * dot(q, vec3(0.913, -0.365, -0.183)) + 5.3);
  float w6 = cos(k * dot(q, vec3(0.124, 0.620, -0.775)) + 0.9);
  return (w1 + w2 + w3 + w4 + w5 + w6) / 2.4;
}
void mt_globals() {
  wkBreath = vec4(df_br_clock(iTime, breatheRate), breathe, breatheDepth, 0.0);
  wkMaw = vec4(gape, df_br_maw(wkBreath.x, wkBreath.y, wkBreath.z),
               df_br_rim01(wkBreath.x, wkBreath.y, wkBreath.z) / max(wkBreath.z, 1e-3), spineScale);
}

${WK_MAW_GLSL}

#define MT_R headR
#define MT_LIP vec3(0.0, 0.3 + 1.0 * headR, 0.0)
// shingled segment rings + a slow swell: the body's hide (field without any cap)
float mt_skin(vec3 w, out float plate) {
  float u = MT_R / 55.0;
  float ph = -w.z / (11.5 * u) + 0.25 * wk_wf(w * 0.7, 34.0 * u);
  float f = fract(ph);
  plate = (1.0 - pow(1.0 - f, 1.6)) * (1.0 - pow(f, 7.0));
  float rel = 3.0 * u * plate + 1.5 * u * wk_wf(w, 40.0 * u);
  return (length(w.xy) - MT_R + 4.0 * u - rel) * 0.6;
}
vec2 map(vec3 p) {
  mt_globals();
  vec3 w = p - MT_LIP;
  float pl;
  float skin = max(mt_skin(w, pl), -w.z - 8.0 * MT_R);
  vec2 r;
  if (wk_mawZone(w, MT_R) < 0.3 * MT_R || w.z > -2.5 * MT_R) r = wk_maw(skin, w, MT_R);
  else r = vec2(max(skin, w.z), 10.0);
  float fl = p.y + 0.02 * sin(p.x * 3.1 + 1.3 * sin(p.z * 2.0)) * sin(p.z * 2.3);
  if (fl < r.x) r = vec2(fl, 1.0);
  return r;
}
vec3 mt_lin(vec3 c) { return pow(clamp(c, 0.0, 1.0), vec3(2.2)); }
void material(float id, vec3 p, vec3 n, inout Mat m) {
  mt_globals();
  m.metal = 0.0; m.spec = 0.04; m.sss = 0.0; m.bump = 0.0;
  if (id < 5.0) { m.albedo = mt_lin(vec3(0.85, 0.70, 0.50) * (0.9 + 0.1 * wk_wf(p * 4.0, 1.0))); m.roughness = 0.95; return; }
  vec3 w = p - MT_LIP;
  float pl; mt_skin(w, pl);
  vec3 hide = WK_SANDSTONE * (0.6 + 0.3 * pl + 0.1 * (0.5 + 0.5 * wk_wf(w, 0.08)));
  float rough = 0.92;
  vec3 c = id < 10.5 ? hide : wk_mawPaint(w, MT_R, id, hide, rough);
  if (dbg > 0.5) c = id < 10.5 ? vec3(0.5) : id < 11.5 ? vec3(0.1, 0.1, 0.8) : id < 12.5 ? vec3(0.1, 0.8, 0.1) : id < 13.5 ? vec3(0.9, 0.1, 0.1) : vec3(0.9, 0.8, 0.1);
  m.albedo = mt_lin(c);
  m.roughness = rough;
  // needles / teeth sit deep in the funnel where AO would swallow the fill (the sculpture's material does the same)
  if (id > 11.5 && id < 13.5) m.occ = max(m.occ, 0.95);
}
void environment(inout Env e) {
  vec3 right = uCamRot[0], back = uCamRot[2];
  vec3 bh = normalize(vec3(back.x, 0.0, back.z) + vec3(0.0, 0.0, 1e-6));
  vec3 rh = normalize(vec3(right.x, 0.0, right.z) + vec3(1e-6, 0.0, 0.0));
  float az = radians(sunAz), el = radians(sunEl);
  e.sunDir = normalize(cos(el) * (cos(az) * bh + sin(az) * rh) + vec3(0.0, sin(el), 0.0));
  e.sunColor = vec3(1.95, 1.6, 1.22) * 0.8;
  e.skyColor = vec3(0.29, 0.225, 0.155) * 1.38;
  e.bounceColor = vec3(0.06, 0.04, 0.025) * 5.5;
  e.fogDensity = 0.0; e.exposure = 1.0; e.shadowSoftness = 3.0; e.vignette = 0.2; e.rim = 0.0;
}
`;

export const COUNTS = wkMawCounts({ spineCount: 104 });

export default {
  schema: 'implicit.js/0.1.0',
  name: 'Worm kit maw test',
  description: `The worm kit maw on a straight tube (R = 0.5 m): rim blocks, funnel, ${COUNTS.teeth} teeth in ${COUNTS.toothRings} rings, ${COUNTS.needles} needles in ${COUNTS.needleRings} rings.`,
  units: 'm',
  params: {
    gape: { type: 'number', label: 'Gape', min: 0, max: 1, step: 0.01, default: 0.5 },
    spineScale: { type: 'number', label: 'Needle count scale', min: 0.5, max: 1.5, step: 0.01, default: 1 },
    breathe: { type: 'number', label: 'Breathe', min: 0, max: 1, step: 0.05, default: 0 },
    breatheRate: { type: 'number', label: 'Breaths / min', min: 2, max: 30, step: 1, default: 12 },
    breatheDepth: { type: 'number', label: 'Breath depth', min: 0, max: 0.1, step: 0.005, default: 0.05 },
    headR: { type: 'number', label: 'Head radius (m)', min: 0.3, max: 4, step: 0.1, default: 0.5 },
    sunAz: { type: 'number', label: 'Sun azimuth from camera (deg)', min: -180, max: 180, step: 1, default: 35 },
    sunEl: { type: 'number', label: 'Sun elevation (deg)', min: 2, max: 85, step: 1, default: 38 },
    dbg: { type: 'number', label: 'Debug ids', min: 0, max: 1, step: 1, default: 0 },
    lod: { type: 'number', label: 'LOD (footprint fades)', min: 0, max: 1, step: 1, default: 1 },
  },
  animations: {
    gape: { label: 'Gape 0 > 1 > 0', duration: 6, loop: true, update({ elapsed, set }) { set('gape', 0.5 - 0.5 * Math.cos(elapsed / 6 * Math.PI * 2)); } },
    breathe: { label: 'Breathe', duration: 10, loop: true, update({ set }) { set('breathe', 1); } },
  },
  bounds: [[-30, -0.1, -40], [30, 10, 30]],
  scene: { maxDist: 40, maxSteps: 300, shadowSteps: 80, exposure: 1.0, background: [0.02, 0.015, 0.012], aoRadius: 0.06, shadowBias: 0.004 },
  glsl: GLSL,
};
