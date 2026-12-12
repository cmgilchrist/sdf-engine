// Placeholder worm with the wormkit interface (wormkit.js): a plated kit_splineClosestB tube with a maw, rim and
// six needles, the same look and uniform layout as the chase worm. The bench swaps it for createWormKit.
//   const worm = createStubWorm({ objId: 'worm', ringScale: 1 });
//   worm.glsl: vec2 wkWorm(vec3 p), float wkWormShadow(vec3 p), void wkMaterial(float id, vec3 pos, vec3 n, inout Mat m)
//              (needs KIT_MAX_CTRL 24, SDFKIT_CORE / BOUNDS / SPLINE, DEFORM_BREATHE_GLSL and WORLDPERF_HELPERS before it; ids 10..11)
//   worm.update(pts, { gape, breaths, breathWeight, breathDepth, lod, ringScale }) -> { bound: { center, radius } }
//   worm.upload(setUniform), worm.counts()
import { kitSplinePack } from '../../core/index.js';
import { breathPad01 } from '../../motion/index.js';

const MAXC = 24;

function basis(fwd) {
  const fl = Math.hypot(fwd[0], fwd[1], fwd[2]) || 1;
  const f = [fwd[0] / fl, fwd[1] / fl, fwd[2] / fl];
  let r = [f[2], 0, -f[0]];
  const rl = Math.hypot(r[0], r[2]);
  if (rl < 1e-4) r = [1, 0, 0];
  else { r[0] /= rl; r[2] /= rl; }
  const u = [f[1] * r[2] - f[2] * r[1], f[2] * r[0] - f[0] * r[2], f[0] * r[1] - f[1] * r[0]];
  return { f, r, u };
}

export function createStubWorm({ objId = 'worm', ringScale = 1 } = {}) {
  const O = `WORLD_OBJ_${objId}`;
  const glsl = /* glsl */ `
float wkTailFade(float arc01) { return smoothstep(0.03, 0.18, arc01); }
float wkFadeAt(float a, float b) { return wkLodOn > 0.5 ? worldFade(${O}, a, b, true) : (gPass >= 2 ? 0.0 : 1.0); }

float wkPlates(vec3 p, KitSpine sp, float arc01) {
  float detail = wkFadeAt(0.012, 0.045);
  if (detail <= 0.0) return 0.0;
  float swell = df_br_swell01(arc01, wkTailFade(arc01), wkBreath, wkBrW, wkBrD);
  float open = clamp((df_br_plate(swell) - 1.0) / 0.30, 0.0, 1.0);
  float spacing = mix(0.46, 0.24, smoothstep(0.0, 0.35, arc01)) / max(wkRingK, 0.05);
  float f = fract(sp.s / spacing);
  float lip = smoothstep(0.0, 0.16, f) * smoothstep(1.0, 0.58, f);
  float ang = atan(dot(p - sp.c, sp.B), dot(p - sp.c, sp.N));
  float fu = fract(ang * (11.0 / 6.2831853) + 0.17 * sin(floor(sp.s / spacing) * 1.7));
  float seam = min(fu, 1.0 - fu);
  float gap = mix(0.035, 0.08, open);
  float seamK = smoothstep(0.0, gap, seam);
  float amp = sp.r * (0.07 * lip * seamK + 0.018 * lip);
  return detail * amp * (1.0 - smoothstep(0.86, 0.96, arc01));
}

vec2 wkWorm(vec3 p) {
  KitSpine sp = kit_splineClosestB(p, wkCtrl, wkAux, wkBnd, wkCount, 5.0);
  float tube = sp.d - sp.r;
  if (sp.seg < 0) return vec2(max(tube, 0.0), 10.0);
  float arc01 = clamp(sp.s / max(wkLen, 1e-3), 0.0, 1.0);
  float d = tube - wkPlates(p, sp, arc01);
  vec3 head = wkHead.xyz;
  float R = max(wkHead.w, 0.05);
  float hd = length(p - head);
  float id = 10.0;
  if (hd < R + 1.35) {
    vec3 rel = p - head;
    vec3 q = vec3(dot(rel, wkRight), dot(rel, wkFwd), dot(rel, wkUp));   // y = forward, xz = the mouth plane
    float pulse = df_br_maw(wkBreath, wkBrW, wkBrD);
    float mouthR = R * (0.34 + 0.50 * clamp(wkGape, 0.0, 1.0)) * pulse;
    float cav = kit_sdCapsule(q, vec3(0.0, -0.15 * R, 0.0), vec3(0.0, 0.95 * R, 0.0), mouthR * 0.88);
    d = max(d, -cav);
    float rimPulse = df_br_rim01(wkBreath, wkBrW, wkBrD) / max(wkBrD, 0.02);
    d = min(d, kit_sdTorus(q - vec3(0.0, 0.08 * R, 0.0), vec2(mouthR * 1.08, R * 0.10 * (1.0 + 0.65 * rimPulse))));
    if (wkFadeAt(0.02, 0.06) > 0.2 && hd < R + 0.85) {
      float nd = 1e3;
      for (int i = ENGINE_ZERO; i < 6; i++) {
        float a = (float(i) + 0.5) * 1.04719755;
        float c = cos(a), s = sin(a);
        float flex = df_br_needle01(float(i) / 5.0, wkBreath, wkBrW, wkBrD);
        float flare = 0.22 + 0.70 * flex / max(wkBrD, 0.02);
        vec3 root = vec3(c, 0.02, s) * mouthR * 0.95;
        vec3 tip = root + vec3(c * flare, 0.25 + 0.9 * wkGape, s * flare) * (0.16 + 0.22 * R);
        nd = min(nd, kit_sdCapsule(q, root, tip, 0.022 + 0.008 * R));
      }
      d = min(d, nd);
    }
    if (q.y > -0.05 && length(q.xz) < mouthR * 0.95) id = 11.0;
  }
  return vec2(d * 0.82, id);
}
float wkWormShadow(vec3 p) {
  KitSpine sp = kit_splineClosestB(p, wkCtrl, wkAux, wkBnd, wkCount, 3.0);
  return (sp.d - sp.r) * 0.9;
}
void wkMaterial(float id, vec3 pos, vec3 n, inout Mat m) {
  if (id < 10.5) {
    float band = 0.5 + 0.5 * sin(dot(pos, vec3(0.4, 1.6, 0.2)));
    m.albedo = mix(vec3(0.36, 0.22, 0.13), vec3(0.55, 0.36, 0.20), band);
    m.roughness = 0.74;
    m.sss = 0.18; m.sssColor = vec3(0.40, 0.16, 0.07);
  } else {
    m.albedo = vec3(0.62, 0.16, 0.12);
    m.roughness = 0.42;
    m.sss = 0.62; m.sssColor = vec3(0.65, 0.10, 0.06);
  }
}
`;
  const uniforms = {
    wkCtrl: { type: 'vec4', count: MAXC }, wkAux: { type: 'vec4', count: MAXC }, wkBnd: { type: 'vec4', count: MAXC },
    wkCount: { type: 'int' }, wkLen: { type: 'float' },
    wkBreath: { type: 'float' }, wkBrW: { type: 'float' }, wkBrD: { type: 'float' }, wkGape: { type: 'float' },
    wkFwd: { type: 'vec3' }, wkRight: { type: 'vec3' }, wkUp: { type: 'vec3' }, wkHead: { type: 'vec4' },
    wkRingK: { type: 'float' }, wkLodOn: { type: 'float' },
  };
  let vals = null, len = 12.5;

  function update(pts, inp = {}) {
    const pack = kitSplinePack(pts.map((q) => [q.x, q.y, q.z, q.r]), MAXC);
    len = pack.length || 1;
    const head = pts[pts.length - 1], prev = pts[pts.length - 2];
    const b = basis([head.x - prev.x, head.y - prev.y, head.z - prev.z]);
    let cx = 0, cy = 0, cz = 0;
    for (const q of pts) { cx += q.x; cy += q.y; cz += q.z; }
    cx /= pts.length; cy /= pts.length; cz /= pts.length;
    let rad = 0;
    for (const q of pts) rad = Math.max(rad, Math.hypot(q.x - cx, q.y - cy, q.z - cz) + q.r);
    const w = inp.breathWeight ?? 0, dep = inp.breathDepth ?? 0;
    vals = {
      wkCtrl: pack.ctrl, wkAux: pack.aux, wkBnd: pack.bnd, wkCount: pack.count, wkLen: len,
      wkBreath: inp.breaths ?? 0, wkBrW: w, wkBrD: dep, wkGape: inp.gape ?? 0,
      wkFwd: b.f, wkRight: b.r, wkUp: b.u, wkHead: [head.x, head.y, head.z, head.r],
      wkRingK: inp.ringScale ?? ringScale, wkLodOn: inp.lod ?? 1,
    };
    // the needles reach ~1.2 m past the head along the mouth axis
    return { bound: { center: [cx, cy, cz], radius: rad + breathPad01(w, dep) * 0.55 + 1.3 } };
  }
  function upload(set) { if (vals) for (const [k, v] of Object.entries(vals)) set(k, v); }
  function counts() {
    const k = vals?.wkRingK ?? ringScale;
    const rings = Math.round((len / 0.27) * k);
    return { rings, plates: rings * 11, needles: 6, teeth: 0 };
  }
  return { glsl, uniforms, update, upload, counts };
}
