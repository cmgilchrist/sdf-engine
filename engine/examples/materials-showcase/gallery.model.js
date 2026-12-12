// MATERIAL GALLERY: twelve SDF specimens on a studio floor, skinned by engine/matlayer.
//   back row   six "material balls", one per CC0 PBR set (triplanar, no UVs)
//   front row  procedural cells (Worley), procedural fBm (warped simplex), SDF-driven wear (edge chips, cavity grime,
//              gravity streaks over layered paint / metal), projected decals on a turning drum (a moving link), bounded
//              micro-displacement (knurl, cast texture, weld bead), and a small housing that combines all of them
// The base model below is plain SDF geometry with flat grey materials (ids only); every look comes from the layer.
// Metres, Y up. Cells: x = (col - 2.5) * 0.26, z = (row - 0.5) * 0.30.
import { SDFKIT_GLSL } from '../../core/index.js';
import * as M from '../../matlayer/index.js';

const DX = 0.26, DZ = 0.30;
export const cell = (col, row) => [(col - 2.5) * DX, 0, (row - 0.5) * DZ];
export const PBR_SETS = ['cast_iron', 'painted_metal', 'corrugated_steel', 'concrete', 'sand', 'rubber'];

const GLSL = /* glsl */ `
${SDFKIT_GLSL}
const float G_DX = ${DX.toFixed(3)}, G_DZ = ${DZ.toFixed(3)};
vec2 g_centre(ivec2 c) { return vec2((float(c.x) - 2.5) * G_DX, (float(c.y) - 0.5) * G_DZ); }
float g_drumAngle() { return 6.28318531 * turn; }
float g_cylZ(vec3 p, float r, float hh) { return kit_sdCylY(p.xzy, r, hh); }
float g_cylX(vec3 p, float r, float hh) { return kit_sdCylY(p.yxz, r, hh); }
vec2 g_min(vec2 a, vec2 b) { return a.x < b.x ? a : b; }

// material ball: sphere on a waisted foot
float g_ball(vec3 q) {
  float d = kit_sdSphere(q - vec3(0.0, 0.105, 0.0), 0.075);
  d = kit_smin(d, kit_sdCylY(q - vec3(0.0, 0.034, 0.0), 0.028, 0.022), 0.02);
  return kit_smin(d, kit_sdCylY(q - vec3(0.0, 0.010, 0.0), 0.058, 0.008) - 0.002, 0.012);
}
// machined block: slot across the top, two through holes, a step: plenty of convex edges and concave corners
float g_block(vec3 q) {
  vec3 b = q - vec3(0.0, 0.066, 0.0);
  float d = kit_sdRoundBox(b, vec3(0.074, 0.062, 0.056), 0.004);
  d = max(d, -kit_sdBox(b - vec3(0.0, 0.062, 0.0), vec3(0.09, 0.022, 0.018)));
  d = max(d, -g_cylZ(b - vec3(-0.040, -0.012, 0.0), 0.015, 0.08));
  d = max(d, -g_cylZ(b - vec3(0.040, -0.012, 0.0), 0.015, 0.08));
  d = max(d, -kit_sdBox(b - vec3(0.074, 0.062, 0.056), vec3(0.03, 0.03, 0.03)));
  return d;
}
// turning drum (link frame: origin at the cell centre on the floor, rotated by g_drumAngle about Y)
float g_drum(vec3 l) {
  float d = kit_sdCylY(l - vec3(0.0, 0.074, 0.0), 0.068, 0.046) - 0.004;
  d = min(d, kit_sdCylY(l - vec3(0.0, 0.014, 0.0), 0.022, 0.014));
  d = min(d, kit_sdRoundBox(l - vec3(0.0, 0.131, 0.0), vec3(0.046, 0.007, 0.010), 0.003));
  return d;
}
// displacement specimens: knurled post (24), cast ball (25), weld bead (26) in the corner of two plates (27)
vec2 g_dispSet(vec3 q) {
  float plates = min(kit_sdRoundBox(q - vec3(0.0, 0.006, 0.01), vec3(0.105, 0.006, 0.075), 0.001),
                     kit_sdRoundBox(q - vec3(0.0, 0.050, -0.058), vec3(0.105, 0.050, 0.006), 0.001));
  vec2 r = vec2(plates, 27.0);
  r = g_min(r, vec2(kit_sdCapsule(q, vec3(-0.098, 0.014, -0.050), vec3(0.098, 0.014, -0.050), 0.0075), 26.0));
  r = g_min(r, vec2(kit_sdCylY(q - vec3(-0.052, 0.052, 0.022), 0.024, 0.040) - 0.001, 24.0));
  r = g_min(r, vec2(kit_sdSphere(q - vec3(0.045, 0.050, 0.030), 0.038), 25.0));
  return r;
}
// housing (29) with a knurled knob (28)
vec2 g_housing(vec3 q) {
  vec3 b = q - vec3(0.0, 0.058, 0.0);
  float d = kit_sdRoundBox(b, vec3(0.080, 0.052, 0.050), 0.007);
  d = kit_smin(d, g_cylZ(b - vec3(0.034, 0.004, 0.050), 0.026, 0.012) - 0.002, 0.006);
  d = max(d, -g_cylZ(b - vec3(0.034, 0.004, 0.062), 0.013, 0.02));
  for (int i = 0; i < 4; i++) d = max(d, -kit_sdBox(b - vec3(-0.080, -0.024 + 0.016 * float(i), 0.0), vec3(0.008, 0.0035, 0.032)));
  vec2 r = vec2(d, 29.0);
  r = g_min(r, vec2(kit_sdCylY(q - vec3(-0.036, 0.128, 0.0), 0.020, 0.016) - 0.001, 28.0));
  return r;
}
vec2 g_object(ivec2 c, vec3 q) {
  if (c.y == 0) return vec2(g_ball(q), 10.0 + float(c.x));
  if (c.x == 0) return vec2(kit_sdRoundBox(q - vec3(0.0, 0.078, 0.0), vec3(0.066), 0.012), 20.0);
  if (c.x == 1) return vec2(kit_sdTorus((q - vec3(0.0, 0.098, 0.0)).xzy, vec2(0.066, 0.030)), 21.0);
  if (c.x == 2) return vec2(g_block(q), 22.0);
  if (c.x == 3) { vec3 l = q; l.xz = kit_rot2(g_drumAngle()) * l.xz; return vec2(g_drum(l), 23.0); }
  if (c.x == 4) return g_dispSet(q);
  return g_housing(q);
}

vec2 map(vec3 p) {
  vec2 res = vec2(p.y, 1.0);                          // studio floor
  if (p.y > 0.30) return vec2(p.y - 0.20, 0.0);       // above every specimen: plane bound
  ivec2 c = ivec2(clamp(floor(p.x / G_DX + 3.0), 0.0, 5.0), p.z > 0.0 ? 1 : 0);
  vec2 cc = g_centre(c);
  vec2 l = p.xz - cc;
  // the nearest neighbour cells bound everything outside this cell (content radius < 0.125 around each centre)
  float nb = 1e9;
  int nx = c.x + (l.x > 0.0 ? 1 : -1);
  if (nx >= 0 && nx <= 5) nb = min(nb, length(p.xz - g_centre(ivec2(nx, c.y))) - 0.125);
  nb = min(nb, length(p.xz - g_centre(ivec2(c.x, 1 - c.y))) - 0.125);
  if (nb < res.x) res = vec2(max(nb, 0.002), 0.0);    // bound only, never a surface
  float b = length(l) - 0.13;
  if (b < res.x) {
    vec2 o = g_object(c, vec3(l.x, p.y, l.y));
    if (o.x < res.x) res = o;
  }
  return res;
}

bool sceneBounds(vec3 ro, vec3 rd, out float t0, out float t1) {
  return engineBoxClip(ro, rd, vec3(-6.0, -0.01, -6.0), vec3(6.0, 0.22, 6.0), t0, t1);
}

// flat neutral look: what the scene is without the material layer (the "before" still)
void material(float id, vec3 p, vec3 n, inout Mat m) {
  m.albedo = id < 1.5 ? vec3(0.16) : vec3(0.42); m.roughness = 0.6; m.metal = 0.0; m.spec = 0.04;
}

// studio: dark void, one large overhead soft box and two strips for the reflections
vec3 sky(vec3 rd) {
  vec3 c = vec3(0.012, 0.014, 0.018) + vec3(0.09, 0.10, 0.12) * smoothstep(-0.05, 0.4, rd.y);
  vec2 bx = abs(vec2(rd.x - 0.05, rd.z - 0.25)) - vec2(0.5, 0.34);
  float box = (1.0 - smoothstep(-0.06, 0.06, max(bx.x, bx.y))) * smoothstep(0.4, 0.7, rd.y);
  float stripL = (1.0 - smoothstep(0.03, 0.10, abs(rd.x + 0.74))) * smoothstep(0.0, 0.25, rd.y) * (1.0 - smoothstep(0.5, 0.75, rd.y));
  float stripR = (1.0 - smoothstep(0.03, 0.10, abs(rd.x - 0.78))) * smoothstep(0.0, 0.25, rd.y) * (1.0 - smoothstep(0.5, 0.75, rd.y));
  return c + vec3(1.0, 0.98, 0.95) * 2.4 * box + vec3(1.0, 0.82, 0.62) * 1.0 * stripL + vec3(0.6, 0.8, 1.0) * 0.8 * stripR;
}
void environment(inout Env e) {
  e.sunDir = normalize(vec3(0.45, 0.9, 0.6));
  e.sunColor = vec3(3.0, 2.9, 2.7);
  e.skyColor = vec3(0.15, 0.16, 0.18);
  e.bounceColor = vec3(0.03, 0.028, 0.026);
  e.fillDir = normalize(vec3(-0.6, 0.35, -0.7));
  e.fillColor = vec3(1.0, 0.8, 0.55) * 0.45;
  e.fogDensity = 0.0;
  e.shadowSoftness = 8.0;
  e.vignette = 0.3; e.rim = 0.1; e.grain = 0.02;
}
`;

// The scene without the layer (flat grey): the "before" of the gallery and the input of createGallery().
export const galleryBase = {
  schema: 'implicit.js/0.1.0',
  name: 'Material gallery (bare)',
  description: 'Twelve SDF specimens with ids only; engine/matlayer supplies every material.',
  units: 'm',
  params: {
    turn: { type: 'number', label: 'Drum turn (0..1)', min: 0, max: 1, step: 0.001, default: 0.06 },
    wear: { type: 'number', label: 'Edge wear', min: 0, max: 1, step: 0.01, default: 0.55 },
    grime: { type: 'number', label: 'Grime', min: 0, max: 1, step: 0.01, default: 0.5 },
  },
  animations: {
    turn: { label: 'Drum turn (12 s loop)', duration: 12, loop: true, update({ elapsed, set }) { set('turn', (elapsed / 12) % 1); } },
  },
  bounds: [[-1.0, -0.01, -0.5], [1.0, 0.22, 0.5]],
  scene: { maxDist: 30, maxSteps: 200, shadowSteps: 64, exposure: 1.0, background: [0.012, 0.014, 0.018], aoRadius: 0.05, shadowBias: 0.001 },
  glsl: GLSL,
};

// ---------------------------------------------------------------- the material layer for the gallery
export function createGallery(opts = {}) {
  const layer = M.createMaterialLayer({ curvatureRadius: 0.003, ...opts });
  const wear = M.param('wear'), grime = M.param('grime');
  const drum = layer.frame('drum');

  // floor: concrete with dirt in the contact shadows of the specimens
  const floor = M.blend(M.pbr('concrete', { tile: 0.9, tint: [0.62, 0.62, 0.64] }), M.surface({ albedo: '#14110e', roughness: 0.85 }),
    M.cavity({ amount: M.mul(grime, 0.5), scale: 22, aoWeight: 1.3, breakup: 0.5, sharpness: 1.6, gain: 0 }));   // flat floor: AO only, no curvature taps
  layer.assign({ id: 1 }, floor);

  // back row: one ball per PBR set
  PBR_SETS.forEach((set, i) => layer.assign({ id: 10 + i }, M.pbr(set, { tile: set === 'corrugated_steel' ? 0.55 : 0.32, blend: 8 })));

  // 20: glazed ceramic tiles: Worley cells (cell tint, dark grout along the borders, raised glaze)
  {
    const w = M.worley({ scale: 42, jitter: 0.9 });
    const grout = M.oneMinus(M.smoothstep(0.02, 0.07, w.edge));
    const glaze = M.mix(M.mix('#1f6f78', '#2f9a8a', w.cell), '#e9e2cf', M.smoothstep(0.82, 0.86, w.cell));
    layer.assign({ id: 20 }, M.surface({
      albedo: M.mix(glaze, '#2a241d', grout), roughness: M.mix(0.08, 0.85, grout), spec: 0.05,
      bump: { height: M.smoothstep(0.0, 0.09, w.edge), amount: 5e-4, eps: 3e-4 } }));
  }
  // 21: oxidised copper: warped simplex fBm decides where the verdigris sits, ridged noise veins it
  {
    const n = M.fbm({ p: M.warp({ scale: 18, amount: 0.012 }), scale: 30, octaves: 5, basis: 'simplex', unit: true });
    const veins = M.ridged({ scale: 55, octaves: 4 });
    const patina = M.smoothstep(0.42, 0.62, M.add(n, M.mul(M.sub(veins, 0.5), 0.35)));
    const copper = M.surface({ albedo: M.mix('#c56a3c', '#8f4526', n), roughness: M.mix(0.22, 0.4, veins), metal: 1 });
    const verdigris = M.surface({ albedo: M.mix('#3f8f7e', '#7fc4a8', veins), roughness: 0.9, metal: 0,
      bump: { height: M.fbm({ scale: 260, octaves: 3 }), amount: 6e-5 } });
    layer.assign({ id: 21 }, M.blend(copper, verdigris, patina));
  }
  // 22: SDF-driven wear: enamel paint over cast iron; chips on convex edges (curvature), grime in cavities
  //     (curvature + AO), oily streaks running down the walls (world up)
  {
    const iron = M.pbr('cast_iron', { tile: 0.35 });
    const paint = M.surface({ albedo: M.mix('#b23a1c', '#8f2c14', M.fbm({ scale: 14, octaves: 3, unit: true })), roughness: 0.36,
      bump: { height: M.fbm({ scale: 420, octaves: 2 }), amount: 1.2e-5 } });
    const chips = M.edgeWear({ amount: wear, scale: 150, breakup: 1.1, sharpness: 7 });
    const bare = M.surface({ from: iron, albedo: M.mix(M.get(iron, 'albedo'), '#a7a9ac', 0.6), roughness: 0.34 });   // edges rubbed bright
    const rust = M.surface({ albedo: M.mix('#6a3214', '#3a1c0c', M.fbm({ scale: 200, octaves: 3, unit: true })), roughness: 0.85 });
    const halo = M.edgeWear({ amount: M.add(wear, 0.16), scale: 150, breakup: 1.1, sharpness: 5 });                   // a wider mask: rust creeping under the paint
    const dirt = M.surface({ albedo: '#17120d', roughness: 0.9 });
    const oil = M.surface({ albedo: '#0d0b09', roughness: 0.25 });
    let m = M.blend(M.blend(paint, rust, halo), bare, chips);
    m = M.blend(m, dirt, M.cavity({ amount: grime, scale: 70 }));
    m = M.blend(m, oil, M.mul(M.streaks({ amount: 0.42, scale: 70, stretch: 16 }), 0.85));
    layer.assign({ id: 22 }, m);
  }
  // 23: the drum: painted metal evaluated in the drum's frame, so texture, wear and decals ride the turning part
  {
    const body = M.pbr('painted_metal', { tile: 0.42 });
    const worn = M.blend(body, M.surface({ albedo: '#9a9da0', roughness: 0.3, metal: 1 }), M.edgeWear({ amount: M.mul(wear, 0.8), scale: 180, sharpness: 8 }));
    layer.assign({ id: 23 }, worn, { frame: drum });
    layer.decal({ image: 'warning', frame: drum, center: [0, 0.074, 0.07], normal: [0, 0, 1], up: [0, 1, 0], size: [0.088, 0.044, 0.05], roughness: 0.5 });
    layer.decal({ image: 'scale', frame: drum, center: [0, 0.074, -0.07], normal: [0, 0, -1], up: [0, 1, 0], size: [0.11, 0.0275, 0.05], roughness: 0.4, fade: [0.1, 0.5] });
    layer.decal({ image: 'emblem', frame: drum, center: [0.0, 0.124, 0.036], normal: [0, 1, 0], up: [0, 0, -1], size: [0.04, 0.04, 0.012], roughness: 0.4, ids: { id: 23 } });
  }
  // 24..27: micro-displacement (the geometry itself changes; see engine/matlayer/displace.js for the bounds)
  {
    const c4 = cell(4, 1);
    layer.assign({ id: 24 }, M.surface({ albedo: '#b9bcc0', roughness: 0.28, metal: 1 }));
    layer.displace({ id: 24 }, M.displace.knurl({ origin: [c4[0] - 0.052, 0, c4[2] + 0.022], axis: [0, 1, 0], count: 44, lead: 0.0045, rMin: 0.02, zRange: [0.015, 0.089] }), { amplitude: 4.5e-4 });
    layer.assign({ id: 25 }, M.pbr('cast_iron', { tile: 0.3 }));
    layer.displace({ id: 25 }, M.displace.cast({ scale: 380, octaves: 2 }), { amplitude: 3.5e-4 });
    const heat = M.smoothstep(-0.2, 0.6, M.fbm({ scale: 45, octaves: 2 }));
    layer.assign({ id: 26 }, M.surface({ albedo: M.mix('#3a3f52', '#6a5a48', heat), roughness: 0.42, metal: 1 }));
    layer.displace({ id: 26 }, M.displace.weld({ a: [c4[0], 0, c4[2]], dir: [1, 0, 0], pitch: 0.0042 }), { amplitude: 6e-4 });
    // plates: brushed steel = noise stretched along x
    const brush = M.fbm({ p: M.mul(M.P, [0.012, 1, 1]), scale: 260, octaves: 3, basis: 'value' });
    // grime in two steps so no blend band is brighter than both of its sides: first an oily film (still metal, same
    // roughness, only darker), then matte dirt in the core of the film
    const brushed = M.surface({ albedo: '#a9acb0', roughness: M.add(0.3, M.mul(brush, 0.12)), metal: 1, bump: { height: brush, amount: 8e-6, eps: 1.5e-4 } });
    const film = M.cavity({ amount: M.mul(grime, 0.3), scale: 60, breakup: 0.3, sharpness: 4 });
    const oily = M.surface({ from: brushed, albedo: '#1d1711' });
    layer.assign({ id: 27 }, M.blend(M.blend(brushed, oily, film), M.surface({ albedo: '#241b13', roughness: 0.8 }), M.smoothstep(0.7, 1.0, film)));
  }
  // 28 / 29: combined: painted housing with edge wear, grime, streaks, a data plate and a warning label; knurled knob
  {
    const c5 = cell(5, 1);
    const paint = M.pbr('painted_metal', { tile: 0.5, tint: [0.75, 1.0, 0.8] });
    let m = M.blend(paint, M.pbr('cast_iron', { tile: 0.3 }), M.edgeWear({ amount: M.mul(wear, 0.9), scale: 160, sharpness: 7 }), { heightBlend: 0.3 });
    m = M.blend(m, M.surface({ albedo: '#15110d', roughness: 0.9 }), M.cavity({ amount: grime, scale: 80 }));
    m = M.blend(m, M.surface({ albedo: '#3a1f10', roughness: 0.7 }), M.mul(M.streaks({ amount: 0.36, scale: 90, stretch: 18 }), 0.7));
    layer.assign({ id: 29 }, m);
    layer.decal({ image: 'plate', center: [c5[0] - 0.03, 0.062, c5[2] + 0.05], normal: [0, 0, 1], up: [0, 1, 0], size: [0.064, 0.04, 0.016], roughness: 0.32, metal: 0.9, ids: { id: 29 } });
    layer.decal({ image: 'warning', center: [c5[0] + 0.01, 0.11, c5[2] + 0.012], normal: [0, 1, 0], up: [0, 0, -1], size: [0.06, 0.03, 0.012], ids: { id: 29 } });
    layer.assign({ id: 28 }, M.surface({ albedo: '#16171a', roughness: 0.42, metal: 0.85 }));
    layer.displace({ id: 28 }, M.displace.knurl({ origin: [c5[0] - 0.036, 0, c5[2]], axis: [0, 1, 0], count: 36, lead: 0.004, rMin: 0.015, zRange: [0.114, 0.142], fade: 0.0015 }), { amplitude: 3.5e-4 });
  }
  // world-space decal: a paint stencil on the floor in front of the wear block
  layer.decal({ image: 'stencil', center: [cell(2, 1)[0], 0, cell(2, 1)[2] + 0.12], normal: [0, 1, 0], up: [0, 0, -1], size: [0.18, 0.06, 0.02], opacity: 0.85, roughness: 0.6, flatten: 0.2, ids: { id: 1 } });

  // the drum's link transform (local -> world), the same rotation the GLSL applies: decals and materials ride it
  layer.updateFrames = (ctx) => {
    const a = 2 * Math.PI * (ctx.params?.turn ?? galleryBase.params.turn.default), ca = Math.cos(a), sa = Math.sin(a), c = cell(3, 1);
    layer.setFrame(drum, [ca, 0, -sa, 0, 0, 1, 0, 0, sa, 0, ca, 0, c[0], c[1], c[2], 1]);
  };

  const model = layer.apply(galleryBase, { name: 'Material gallery', scene: { maxSteps: 260 } });
  return { model, layer };
}

export const VIEWS = {
  gallery: { group: 'gallery', pos: [0.0, 0.60, 1.06], target: [0.0, 0.045, -0.02], fov: 47, animation: 'turn' },
  pbr: { group: 'gallery', pos: [0.0, 0.34, 0.50], target: [0.0, 0.085, -0.15], fov: 62, animation: 'turn' },
  procedural: { group: 'detail', pos: [-0.56, 0.26, 0.62], target: [-0.52, 0.08, 0.15], fov: 36, animation: 'turn' },
  wear: { group: 'detail', pos: [-0.02, 0.24, 0.52], target: [-0.13, 0.065, 0.15], fov: 30, animation: 'turn' },
  decals: { group: 'detail', pos: [0.20, 0.24, 0.55], target: [0.13, 0.07, 0.15], fov: 30, animation: 'turn' },
  displace: { group: 'detail', pos: [0.36, 0.20, 0.45], target: [0.39, 0.045, 0.15], fov: 30, animation: 'turn' },
  housing: { group: 'detail', pos: [0.80, 0.24, 0.52], target: [0.65, 0.07, 0.15], fov: 30, animation: 'turn' },
  default: { group: 'gallery', hidden: true, pos: [0.0, 0.60, 1.06], target: [0.0, 0.045, -0.02], fov: 47 },
};
