// Chase demo. A dune heightfield, a long worm and a fleeing animal, all GPU SDF.
// The worm's spine is the locomotion trail (src/loco.js) with the deformation stack summed on it
// (src/deform.js, src/anim.js): breath, wave, peristalsis, strike, swallow bulge. The sim
// (chase-sim.js) is the same one live play, scrub and offline frames run.
import { createWorld, quat } from '../../src/world.js';
import { createTerrain } from '../../src/terrain.js';
import { createSimCache, followTracker } from '../../src/timeline.js';
import { WORLDPERF_HELPERS, worldPerfGlsl } from '../../src/worldperf.glsl.js';
import { SDFKIT_CORE, SDFKIT_BOUNDS, SDFKIT_SPLINE, kitSplinePack } from '../../src/sdfkit.glsl.js';
import { DEFORM_BREATHE_GLSL, applyDeform, bodyRadius, breathPad01 } from '../../src/deform.js';
import { chaseLayers } from '../../src/anim.js';
import { createChaseSim, CHASE_DURATION } from './chase-sim.js';

const terrain = createTerrain({
  name: 'terHeight', size: [384, 384], extent: [-24, -24, 24, 24],
  base: { type: 'dunes', amp: 0.7, ripple: 0.015, scale: 1.15, y: 0 }, maxSlope: 2.2,
});

const world = createWorld({
  maxObjects: 4,
  terrain,
  sceneRay: false, // worldperf emits the hook and calls worldSceneRay
  objects: [
    { id: 'worm', fn: 'chWorm', shadowFn: 'chWormShadow', bound: { center: [0, 0.4, 0], radius: 8 } },
    { id: 'target', fn: 'chTarget', shadowFn: 'chTargetShadow', bound: { center: [0, 0.6, 0], radius: 1.2 } },
    { id: 'fx', fn: 'chFx', shadowFn: 'chFxShadow', bound: { center: [0, 1, 0], radius: 1 } },
  ],
});

const layers = chaseLayers();

const cache = createSimCache({
  create: (seed, params) => createChaseSim(seed, params, terrain),
  dt: 1 / 120,
  keyEvery: 0.5,
  trackers: {
    follow: followTracker({
      of: (sim) => {
        const h = sim.state.head;
        const y = Math.max(h.y, h.ground + 0.5);
        return { pos: [h.x, y + 0.35, h.z], dir: h.dir };
      },
      back: 9.2, up: 4.0, side: 3.6, lead: 3.8, lookUp: 0.55, smooth: 0.3,
      ground: (x, z) => terrain.heightAt(x, z),
    }),
  },
});

const OBJ = /* glsl */ `
// chCtrl / chAux / chBnd / chCount / chLen / chBreath / chBrW / chBrD / chGape /
// chFwd / chRight / chUp / chHead / chGait / fxPos are scene.uniforms (the engine declares them).
float chTailFade(float arc01) { return smoothstep(0.03, 0.18, arc01); }

// plate relief on the tube. The radius already carries the breath swell; this opens the seams.
float chPlates(vec3 p, KitSpine sp, float arc01) {
  float detail = worldFade(WORLD_OBJ_worm, 0.012, 0.045, true);
  if (detail <= 0.0) return 0.0;
  float swell = df_br_swell01(arc01, chTailFade(arc01), chBreath, chBrW, chBrD);
  float open = clamp((df_br_plate(swell) - 1.0) / 0.30, 0.0, 1.0);
  float spacing = mix(0.46, 0.24, smoothstep(0.0, 0.35, arc01));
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

vec2 chWorm(vec3 p) {
  KitSpine sp = kit_splineClosestB(p, chCtrl, chAux, chBnd, chCount, 5.0);
  float tube = sp.d - sp.r;
  if (sp.seg < 0) return vec2(max(tube, 0.0), 1.0);
  float arc01 = clamp(sp.s / max(chLen, 1e-3), 0.0, 1.0);
  float d = tube - chPlates(p, sp, arc01);

  vec3 head = chHead.xyz;
  float R = max(chHead.w, 0.05);
  float hd = length(p - head);
  float id = 1.0;
  if (hd < R + 1.35) {
    vec3 rel = p - head;
    float along = dot(rel, chFwd);
    float sx = dot(rel, chRight);
    float sy = dot(rel, chUp);
    vec3 q = vec3(sx, along, sy);                 // y = forward, xz = the mouth plane
    float pulse = df_br_maw(chBreath, chBrW, chBrD);
    float mouthR = R * (0.34 + 0.50 * clamp(chGape, 0.0, 1.0)) * pulse;
    float cav = kit_sdCapsule(q, vec3(0.0, -0.15 * R, 0.0), vec3(0.0, 0.95 * R, 0.0), mouthR * 0.88);
    d = max(d, -cav);
    float rimPulse = df_br_rim01(chBreath, chBrW, chBrD) / max(chBrD, 0.02);
    float rim = kit_sdTorus(q - vec3(0.0, 0.08 * R, 0.0), vec2(mouthR * 1.08, R * 0.10 * (1.0 + 0.65 * rimPulse)));
    d = min(d, rim);
    if (worldFade(WORLD_OBJ_worm, 0.02, 0.06, true) > 0.2 && hd < R + 0.85) {
      float nd = 1e3;
      for (int i = ENGINE_ZERO; i < 6; i++) {
        float a = (float(i) + 0.5) * 1.04719755;
        float c = cos(a), s = sin(a);
        float flex = df_br_needle01(float(i) / 5.0, chBreath, chBrW, chBrD);
        float flare = 0.22 + 0.70 * flex / max(chBrD, 0.02);
        vec3 root = vec3(c, 0.02, s) * mouthR * 0.95;
        vec3 tip = root + vec3(c * flare, 0.25 + 0.9 * chGape, s * flare) * (0.16 + 0.22 * R);
        nd = min(nd, kit_sdCapsule(q, root, tip, 0.022 + 0.008 * R));
      }
      d = min(d, nd);
    }
    if (along > -0.05 && length(q.xz) < mouthR * 0.95) id = 2.0;
  }
  return vec2(d * 0.82, id);
}
float chWormShadow(vec3 p) {
  KitSpine sp = kit_splineClosestB(p, chCtrl, chAux, chBnd, chCount, 3.0);
  return (sp.d - sp.r) * 0.9;
}

float chTargetShadow(vec3 p) {
  return min(wpEllipsoid(p - vec3(0.0, 0.72, 0.05), vec3(0.28, 0.26, 0.62)),
             wpCapsule(p, vec3(0.0, 0.55, 0.0), vec3(0.0, 0.0, 0.0), 0.2));
}
vec2 chTarget(vec3 p) {
  float body = wpEllipsoid(p - vec3(0.0, 0.74, 0.02), vec3(0.22, 0.20, 0.52));
  float chest = wpEllipsoid(p - vec3(0.0, 0.78, 0.28), vec3(0.18, 0.16, 0.22));
  float head = wpEllipsoid(p - vec3(0.0, 0.98, 0.62), vec3(0.11, 0.10, 0.20));
  float earL = wpEllipsoid(p - vec3(-0.07, 1.12, 0.58), vec3(0.03, 0.07, 0.04));
  float earR = wpEllipsoid(p - vec3(0.07, 1.12, 0.58), vec3(0.03, 0.07, 0.04));
  float neck = wpCapsule(p, vec3(0.0, 0.8, 0.32), vec3(0.0, 0.96, 0.5), 0.09);
  float legs = 1e3;
  for (int i = ENGINE_ZERO; i < 4; i++) {
    float sx = (i & 1) == 0 ? -0.14 : 0.14;
    float sz = i < 2 ? 0.30 : -0.28;
    float sw = 0.18 * sin(chGait + float(i) * 1.57);
    legs = min(legs, wpCapsule(p, vec3(sx, 0.62, sz), vec3(sx + sw * 0.15, 0.02, sz + sw), 0.042));
  }
  float tail = wpCapsule(p, vec3(0.0, 0.72, -0.42), vec3(0.0, 0.55, -0.85), 0.035);
  float d = min(min(min(body, chest), min(head, neck)), min(min(earL, earR), min(legs, tail)));
  return vec2(d, 3.0);
}

vec2 chFx(vec3 p) {
  float d = 8.0;
  for (int i = ENGINE_ZERO; i < 12; i++) {
    if (fxPos[i].w <= 0.001) continue;
    d = min(d, length(p - fxPos[i].xyz) - fxPos[i].w);
  }
  return vec2(d, 4.0);
}
float chFxShadow(vec3 p) {
  float d = 8.0;
  for (int i = ENGINE_ZERO; i < 12; i++) {
    if (fxPos[i].w <= 0.001) continue;
    d = min(d, length(p - fxPos[i].xyz) - fxPos[i].w);
  }
  return d;
}
`;

const GLSL = /* glsl */ `
#define KIT_MAX_CTRL 24
${world.glslHead}
${WORLDPERF_HELPERS}
${SDFKIT_CORE}
${SDFKIT_BOUNDS}
${SDFKIT_SPLINE}
${DEFORM_BREATHE_GLSL}
${OBJ}
${worldPerfGlsl({ terrain: true })}
${world.glsl}
vec2 map(vec3 p) { return worldMapV(p); }
bool mapShadowOn() { return true; }
float mapShadow(vec3 p) { return worldMapShadow(p); }
bool sceneBounds(vec3 ro, vec3 rd, out float t0, out float t1) {
  return engineBoxClip(ro, rd, vec3(-40.0, -6.0, -40.0), vec3(40.0, 16.0, 40.0), t0, t1);
}
void material(float id, vec3 pos, vec3 n, inout Mat m) {
  m.metal = 0.0; m.spec = 0.045; m.sss = 0.0; m.emissive = vec3(0.0);
  if (id < 0.5) {
    float g = 0.5 + 0.5 * sin(pos.x * 0.31 + pos.z * 0.23);
    m.albedo = mix(vec3(0.55, 0.40, 0.24), vec3(0.78, 0.62, 0.38), g);
    m.roughness = 0.96;
  } else if (id < 1.5) {
    float band = 0.5 + 0.5 * sin(dot(pos, vec3(0.4, 1.6, 0.2)));
    m.albedo = mix(vec3(0.36, 0.22, 0.13), vec3(0.55, 0.36, 0.20), band);
    m.roughness = 0.74;
    m.sss = 0.18; m.sssColor = vec3(0.40, 0.16, 0.07);
  } else if (id < 2.5) {
    m.albedo = vec3(0.62, 0.16, 0.12);
    m.roughness = 0.42;
    m.sss = 0.62; m.sssColor = vec3(0.65, 0.10, 0.06);
  } else if (id < 3.5) {
    vec3 lp = worldToLocal(WORLD_OBJ_target, pos);
    float saddle = smoothstep(0.12, 0.0, abs(lp.y - 0.92)) * smoothstep(0.22, 0.0, abs(lp.z - 0.02));
    m.albedo = mix(vec3(0.30, 0.22, 0.16), vec3(0.62, 0.14, 0.10), saddle);
    m.roughness = 0.68;
  } else {
    m.albedo = vec3(0.84, 0.70, 0.46);
    m.roughness = 0.88;
  }
}
void environment(inout Env e) {
  e.sunDir = normalize(vec3(0.48, 0.66, 0.28));
  e.sunColor = vec3(2.3, 1.95, 1.5);
  e.skyColor = vec3(0.50, 0.64, 0.84);
  e.bounceColor = vec3(0.32, 0.22, 0.12);
  e.fogColor = vec3(0.80, 0.64, 0.44);
  e.fogDensity = 0.016;
  e.fogHeight = 0.0;
  e.fogFalloff = 0.08;
  e.exposure = 1.05;
  e.shadowSoftness = 2.4;
  e.sunScatter = 0.6;
}
`;

const FXN = 12;
const fxBuf = new Float32Array(FXN * 4);

function basis(fwd) {
  const fl = Math.hypot(fwd[0], fwd[1], fwd[2]) || 1;
  const f = [fwd[0] / fl, fwd[1] / fl, fwd[2] / fl];
  let r = [f[2], 0, -f[0]];
  let rl = Math.hypot(r[0], r[2]);
  if (rl < 1e-4) r = [1, 0, 0];
  else { r[0] /= rl; r[2] /= rl; }
  const u = [f[1] * r[2] - f[2] * r[1], f[2] * r[0] - f[0] * r[2], f[0] * r[1] - f[1] * r[0]];
  return { f, r, u };
}

function onFrame(ctx) {
  const p = ctx.params || {};
  const frame = cache.at(ctx.t, p.seed | 0, {
    targetSpeed: +p.targetSpeed, wormSpeed: +p.wormSpeed, aggression: +p.aggression,
  });
  const s = frame.state;
  const pts = frame.sim.spine();
  for (const q of pts) q.r = bodyRadius(q.arc);
  const out = layers.apply({ sim: s });
  applyDeform(pts, {
    breathe: { breaths: s.breaths, weight: out.breathWeight, depth: out.breathDepth },
    wave: { amp: out.waveAmp, k: 7.5, phase: out.wavePhase },
    peristalsis: { amp: out.periAmp, k: 15, phase: out.periPhase },
    bulge: { nodes: s.bulgeNodes },
    strike: { lift: out.lift || 0, dir: s.head.dir },
  });
  const pack = kitSplinePack(pts.map((q) => [q.x, q.y, q.z, q.r]), 24);
  const head = pts[pts.length - 1];
  const prev = pts[pts.length - 2];
  const b = basis([head.x - prev.x, head.y - prev.y, head.z - prev.z]);
  let cx = 0, cy = 0, cz = 0;
  for (const q of pts) { cx += q.x; cy += q.y; cz += q.z; }
  cx /= pts.length; cy /= pts.length; cz /= pts.length;
  let rad = 0;
  for (const q of pts) rad = Math.max(rad, Math.hypot(q.x - cx, q.y - cy, q.z - cz) + q.r);
  const pad = breathPad01(out.breathWeight, out.breathDepth) * 0.55 + (out.waveAmp || 0) + 0.5;
  let above = false;
  for (const q of pts) if (q.y + q.r > (q.ground || 0) - 0.02) above = true;
  world.set('worm', {
    pos: [0, 0, 0], quat: quat.identity(), visible: above,
    bound: { center: [cx, cy, cz], radius: rad + pad },
  });

  const tg = s.target;
  let tx = tg.x, ty = tg.y, tz = tg.z;
  let tdir = (tg.dir[0] || tg.dir[1] || tg.dir[2]) ? tg.dir : [1, 0, 0];
  let tScale = 1.05;
  if (s.phase === 'strike' && s.caught) {
    // the whole animal in front of the open mouth, chest at the lip, head toward the throat
    tScale = 0.78;
    const hl = Math.hypot(b.f[0], b.f[2]) || 1;
    const fx = b.f[0] / hl, fz = b.f[2] / hl;
    tx = head.x + fx * (head.r * 0.55 + 0.42);
    ty = head.y + b.f[1] * 0.12 - 0.62 * tScale;
    tz = head.z + fz * (head.r * 0.55 + 0.42);
    tdir = [-fx, 0, -fz];
  }
  world.set('target', {
    pos: [tx, ty, tz],
    quat: quat.lookRotation(tdir),
    scale: tScale,
    visible: !tg.hide,
    bound: { center: [0, 0.55, 0.05], radius: tScale > 0.8 ? 1.25 : 0.9 },
  });

  fxBuf.fill(0);
  const parts = s.particles || [];
  let fxC = [0, 0, 0], fxR = 0, nFx = 0;
  for (let i = 0; i < parts.length && i < FXN; i++) {
    const q = parts[i];
    fxBuf[i * 4] = q.x; fxBuf[i * 4 + 1] = q.y; fxBuf[i * 4 + 2] = q.z; fxBuf[i * 4 + 3] = q.r;
    fxC[0] += q.x; fxC[1] += q.y; fxC[2] += q.z; nFx++;
  }
  if (nFx) { fxC = fxC.map((v) => v / nFx); for (let i = 0; i < nFx; i++) fxR = Math.max(fxR, Math.hypot(parts[i].x - fxC[0], parts[i].y - fxC[1], parts[i].z - fxC[2]) + parts[i].r + 0.2); }
  world.set('fx', { pos: [0, 0, 0], quat: quat.identity(), visible: nFx > 0, bound: { center: nFx ? fxC : [0, 0, 0], radius: nFx ? fxR : 0.01 } });
  world.upload(ctx.sr);

  const set = ctx.setUniform;
  // the march reads this bound; set it from the flushed field (upload already flushed)
  set('terHeightSlope', terrain.slope);
  set('terHeightRange', [terrain.minHeight, terrain.maxHeight]);
  set('chCtrl', pack.ctrl); set('chAux', pack.aux); set('chBnd', pack.bnd);
  set('chCount', pack.count); set('chLen', pack.length || 1);
  set('chBreath', s.breaths); set('chBrW', out.breathWeight); set('chBrD', out.breathDepth);
  set('chGape', out.gape != null ? out.gape : s.gape);
  set('chFwd', b.f); set('chRight', b.r); set('chUp', b.u);
  set('chHead', [head.x, head.y, head.z, head.r]);
  set('chGait', tg.hide ? 0 : s.t * (5.5 + tg.speed * 2.2));
  set('fxPos', fxBuf);
  return frame;
}

const params = {
  targetSpeed: { type: 'number', label: 'Target speed', min: 1.5, max: 6, step: 0.1, default: 3.5 },
  wormSpeed: { type: 'number', label: 'Worm speed', min: 3, max: 11, step: 0.1, default: 7.6 },
  aggression: { type: 'number', label: 'Aggression', min: 0, max: 1, step: 0.05, default: 0.8 },
  seed: { type: 'number', label: 'Seed', min: 1, max: 999, step: 1, default: 1 },
};

export default {
  schema: 'implicit.js/0.1.0',
  name: 'Chase',
  description: 'A sandworm tunnels in, breaches, runs down a fleeing animal, swallows it on the move and dives away.',
  units: 'm',
  params,
  animations: {
    chase: { label: 'Chase', duration: CHASE_DURATION, loop: true, update() {} },
  },
  bounds: [[-24, -2, -24], [24, 8, 24]],
  onFrame,
  scene: world.extendScene({
    uniforms: {
      ...world.uniforms,
      chCtrl: { type: 'vec4', count: 24 },
      chAux: { type: 'vec4', count: 24 },
      chBnd: { type: 'vec4', count: 24 },
      chCount: { type: 'int' },
      chLen: { type: 'float' },
      chBreath: { type: 'float' },
      chBrW: { type: 'float' },
      chBrD: { type: 'float' },
      chGape: { type: 'float' },
      chFwd: { type: 'vec3' },
      chRight: { type: 'vec3' },
      chUp: { type: 'vec3' },
      chHead: { type: 'vec4' },
      chGait: { type: 'float' },
      fxPos: { type: 'vec4', count: 12 },
    },
    maxDist: 80, maxSteps: 220, shadowSteps: 64,
    exposure: 1.05, background: [0.53, 0.66, 0.86],
    aoRadius: 0.4, shadowBias: 0.02, shadowProxyStart: 0.04,
  }),
  glsl: GLSL,
};

export { onFrame, CHASE_DURATION };
