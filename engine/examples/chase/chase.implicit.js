// Chase demo. A dune heightfield, a long worm and a fleeing animal, all GPU SDF.
// The worm's spine is the locomotion trail (engine/motion loco.js) with the deformation stack summed on it
// (engine/motion deform.js, anim.js; chase layers in ./layers.js): breath, wave, peristalsis, strike, swallow bulge. The body
// is the worm kit (examples/wormkit): ring plates, and the maw driven by the sim's gape. The sim (chase-sim.js, defined for
// the sim host in chase.sim.js) is the same one live play, scrub and offline frames run.
import { createWorld, quat } from '../../scene/index.js';
import { createSimHost } from '../../motion/index.js';
import { WORLDPERF_HELPERS, worldPerfGlsl } from '../../render/index.js';
import { SDFKIT_CORE, SDFKIT_BOUNDS, SDFKIT_SPLINE } from '../../core/index.js';
import { DEFORM_BREATHE_GLSL, applyDeform, breathPad01 } from '../../motion/index.js';
import { createWormKit, wormKitUrlOptions } from '../wormkit/wormkit.js';
import { chaseLayers } from './layers.js';
import { CHASE_DURATION } from './chase-sim.js';
import { PREY_GLSL, PREY_NOSE } from './prey.glsl.js';
import defineChaseSim from './chase.sim.js';

// The sim (and the heightfield it stamps) comes from the sim definition module; createSimHost runs a copy of it in a Web
// Worker ahead of the playhead and adopts its snapshots (exact: same code, same steps); without a worker it steps here.
const simDef = await defineChaseSim();
const terrain = simDef.terrain;
const host = await createSimHost({ module: new URL('./chase.sim.js', import.meta.url).href, def: simDef });

// worm object (examples/wormkit): plates sized for a dune-scale worm (36 round a ring, rings 0.1 R apart on the body),
// ~3000 plates + the maw's tooth / needle rings. ?wkRings= ?wkLod=0 ?wkPlates= switch it at run time (probes).
const worm = createWormKit({ obj: 'worm', platesAround: 36, ringBody: 0.10, ringHead: 0.075, ...wormKitUrlOptions() });

const world = createWorld({
  maxObjects: 4,
  terrain,
  sceneRay: false, // worldperf emits the hook and calls worldSceneRay
  shadowEnd: true, // worldShadowEnd(): shadow rays stop above the dunes and past the last object range
  objects: [
    { id: 'worm', fn: worm.fn, shadowFn: worm.shadowFn, bound: worm.initialBound },
    { id: 'target', fn: 'chTarget', shadowFn: 'chTargetShadow', bound: { center: [0, 0.6, 0], radius: 1.35 } },
    { id: 'fx', fn: 'chFx', shadowFn: 'chFxShadow', cut: true, bound: { center: [0, 1, 0], radius: 1 } },
  ],
});

const layers = chaseLayers();

const FXN = 72;
// spray grains are uploaded in FXG groups of FXK slots, one bound sphere each (fxGrp), and the groups in FXS runs of FXM with
// one bound sphere per run (fxSup). The groups are the leaves of a median split of the burst (fxCluster: halve along the
// longest axis of the grains' box, down to FXS runs, then each run into its FXM groups), so a run and a group are compact
// in space. chFx skips a run, then a group, whose sphere is no nearer than the best so far: every grain of it lies inside
// the sphere, so none can lower the minimum. "Best so far" starts at the distance the world already holds at the point
// (the world's cut: 'cut' object option), so where the sand or the worm is nearer than every grain no grain is evaluated;
// the world's minimum is the same either way
const FXG = 12, FXK = FXN / FXG, FXM = 3, FXS = FXG / FXM;

const FX_GLSL = /* glsl */ `
vec3 chSandAlbedo(vec3 pos) {
  float x = pos.x, z = pos.z;
  float w = 2.6 * sin(0.071 * x + 0.9) + 3.1 * sin(0.053 * z - 0.4);
  float warp = 2.4 * sin(0.31 * x + 0.22 * z + 0.6) + 1.6 * sin(-0.18 * x + 0.27 * z + 2.1);
  float dune = 0.5 + 0.5 * sin(0.19 * (x + w) + 0.06 * z);
  float rip = 0.68 * sin(2.15 * x + 1.25 * z + warp + 0.35 * w) + 0.32 * sin(3.55 * x - 0.85 * z);
  float k = clamp(0.72 * dune + 0.28 * (0.5 + 0.5 * rip), 0.0, 1.0);
  return mix(vec3(0.42, 0.29, 0.16), vec3(0.72, 0.56, 0.34), k);
}
// Kit paint is the sculpture's sRGB sandstone, darkened by seams and then decoded, so a
// desert fill turns the whole hide near black. Map that relative shade onto the shared palette.
vec3 chGradeHide(float id, vec3 alb) {
  float lum = dot(alb, vec3(0.30, 0.59, 0.11));
  float rel = clamp(lum / 0.12, 0.0, 1.7);
  vec3 pale = chPalSand * 1.22;
  vec3 hide = rel < 1.0 ? mix(chPalCrease, chPalSand, rel) : mix(chPalSand, pale, clamp(rel - 1.0, 0.0, 1.0));
  if (id > 10.5 && id < 11.5) hide = mix(hide, chPalMaw, 0.78);
  return hide;
}
vec2 chFx(vec3 p, float cut) {
  float d = min(12.0, cut);
  for (int s = ENGINE_ZERO; s < ${FXS}; s++) {
    if (fxSup[s].w < 0.0 || length(p - fxSup[s].xyz) - fxSup[s].w >= d) continue;
    for (int g = s * ${FXM}; g < (s + 1) * ${FXM}; g++) {
      if (fxGrp[g].w < 0.0 || length(p - fxGrp[g].xyz) - fxGrp[g].w >= d) continue;
      for (int i = g * ${FXK}; i < (g + 1) * ${FXK}; i++) {
        if (fxPos[i].w <= 0.004) continue;
        d = min(d, length(p - fxPos[i].xyz) - fxPos[i].w);
      }
    }
  }
  return vec2(d, 4.0);
}
float chFxShadow(vec3 p, float cut) {
  float d = min(12.0, cut);
  for (int s = ENGINE_ZERO; s < ${FXS}; s++) {
    if (fxSup[s].w < 0.0 || length(p - fxSup[s].xyz) - fxSup[s].w >= d) continue;
    for (int g = s * ${FXM}; g < (s + 1) * ${FXM}; g++) {
      if (fxGrp[g].w < 0.0 || length(p - fxGrp[g].xyz) - fxGrp[g].w >= d) continue;
      for (int i = g * ${FXK}; i < (g + 1) * ${FXK}; i++) {
        if (fxPos[i].w <= 0.004) continue;
        d = min(d, length(p - fxPos[i].xyz) - fxPos[i].w * 0.65);
      }
    }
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
${worm.glsl}
${PREY_GLSL}
${FX_GLSL}
${worldPerfGlsl({ terrain: true, extraSceneRay: worm.sceneRay })}
${world.glsl}
vec2 map(vec3 p) { return worldMapV(p); }
bool mapShadowOn() { return true; }
float mapShadow(vec3 p) { return worldMapShadow(p); }
float sceneShadowEnd(float ang) { return worldShadowEnd(ang); }
bool sceneBounds(vec3 ro, vec3 rd, out float t0, out float t1) {
  return engineBoxClip(ro, rd, vec3(-48.0, -12.0, -48.0), vec3(48.0, 22.0, 48.0), t0, t1);
}
void material(float id, vec3 pos, vec3 n, inout Mat m) {
  m.metal = 0.0; m.spec = 0.04; m.sss = 0.0; m.emissive = vec3(0.0);
  if (id >= 10.0 && id < 20.0) {
    wkMaterial(id, pos, n, m);
    m.albedo = chGradeHide(id, m.albedo);
    if (id < 10.5) m.occ = max(m.occ, 0.42);
    if (id > 10.5 && id < 11.5) m.occ = max(m.occ, 0.62);
    return;
  }
  if (id < 0.5) {
    m.albedo = chSandAlbedo(pos);
    m.roughness = 0.96;
  } else if (id < 3.5) {
    vec3 lp = worldToLocal(WORLD_OBJ_target, pos);
    float belly = smoothstep(0.55, 0.92, lp.y);
    float leg = 1.0 - smoothstep(0.12, 0.48, lp.y);
    vec3 coat = mix(vec3(0.30, 0.20, 0.10), vec3(0.52, 0.38, 0.20), belly);
    coat = mix(coat, vec3(0.24, 0.16, 0.08), leg * 0.75);
    float tail = smoothstep(-0.42, -0.72, lp.z);
    coat = mix(coat, vec3(0.22, 0.14, 0.07), tail * 0.55);
    m.albedo = coat;
    m.roughness = 0.82;
  } else {
    m.albedo = vec3(0.58, 0.42, 0.22);
    m.roughness = 0.9;
  }
}
void environment(inout Env e) {
  e.sunDir = normalize(vec3(0.70, 0.48, 0.30));
  e.sunColor = vec3(2.6, 1.95, 1.30);
  e.skyColor = vec3(0.36, 0.27, 0.18);
  e.bounceColor = vec3(0.55, 0.36, 0.18);
  e.fillDir = normalize(vec3(-0.35, 0.82, -0.15));
  e.fillColor = vec3(0.38, 0.26, 0.16);
  e.fillSpec = 0.0;   // the fill stands in for sky bounce: a specular lobe from it scores worse against the path-traced reference
  e.fogColor = vec3(0.80, 0.71, 0.58);
  e.fogDensity = 0.022;
  e.fogHeight = 0.0;
  e.fogFalloff = 0.55;
  e.exposure = 1.05;
  e.shadowSoftness = 40.0;
  e.sunScatter = 0.28;
  e.vignette = 0.10;
}
vec4 atmosphere(vec3 ro, vec3 rd, float tHit, Env e) {
  if (tHit < 1e8) return vec4(0.0);
  float h = max(rd.y, 0.0);
  vec3 sky = mix(vec3(0.86, 0.74, 0.58), vec3(0.45, 0.62, 0.78), pow(h, 0.55));
  sky += e.sunColor * 0.18 * pow(max(dot(rd, normalize(e.sunDir)), 0.0), 48.0);
  return vec4(sky, 1.0);
}
`;

const fxBuf = new Float32Array(FXN * 4);
const fxGrpBuf = new Float32Array(FXG * 4);
const fxSupBuf = new Float32Array(FXS * 4);

// Split the grains into k parts of at most FXK each (k * FXK slots hold them all): sort along the longest axis of their
// box and cut in proportion, recursively. Parts come out in tree order, so consecutive parts are neighbours in space.
function fxCluster(items, k) {
  if (k === 1) return [items];
  const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  for (const q of items) { lo[0] = Math.min(lo[0], q.x); lo[1] = Math.min(lo[1], q.y); lo[2] = Math.min(lo[2], q.z); hi[0] = Math.max(hi[0], q.x); hi[1] = Math.max(hi[1], q.y); hi[2] = Math.max(hi[2], q.z); }
  const e = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
  const ax = e[0] >= e[1] && e[0] >= e[2] ? 'x' : (e[1] >= e[2] ? 'y' : 'z');
  const sorted = items.slice().sort((a, b) => a[ax] - b[ax]);
  const k1 = k >> 1, n1 = Math.ceil(sorted.length * k1 / k);
  return fxCluster(sorted.slice(0, n1), k1).concat(fxCluster(sorted.slice(n1), k - k1));
}
// bound sphere (centre of the box, radius over the grains + their radius) of fxBuf slots [i0, i1) into out[o..o+3]; w < 0: empty
function fxSphere(i0, i1, out, o) {
  const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  let n = 0, rad = -1;
  for (let i = i0; i < i1; i++) {
    if (fxBuf[i * 4 + 3] <= 0) continue;
    n++;
    for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], fxBuf[i * 4 + a]); hi[a] = Math.max(hi[a], fxBuf[i * 4 + a]); }
  }
  const c = n ? [0.5 * (lo[0] + hi[0]), 0.5 * (lo[1] + hi[1]), 0.5 * (lo[2] + hi[2])] : [0, 0, 0];
  for (let i = i0; i < i1; i++) {
    if (fxBuf[i * 4 + 3] <= 0) continue;
    rad = Math.max(rad, Math.hypot(fxBuf[i * 4] - c[0], fxBuf[i * 4 + 1] - c[1], fxBuf[i * 4 + 2] - c[2]) + fxBuf[i * 4 + 3]);
  }
  if (n) rad += 1e-3;   // float rounding: the sphere must hold its grains in single precision too
  out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2]; out[o + 3] = rad;
}

function onFrame(ctx) {
  const p = ctx.params || {};
  const frame = host.at(ctx.t, p.seed | 0, {
    targetSpeed: +p.targetSpeed, wormSpeed: +p.wormSpeed, aggression: +p.aggression,
  });
  const s = frame.state;
  const pts = frame.sim.spine();
  for (const q of pts) q.r = q.rest;
  const out = layers.apply({ sim: s });
  applyDeform(pts, {
    breathe: { breaths: s.breaths, weight: out.breathWeight, depth: out.breathDepth },
    wave: { amp: out.waveAmp, k: 6.5, phase: out.wavePhase },
    peristalsis: { amp: out.periAmp, k: 12, phase: out.periPhase },
    bulge: { nodes: s.bulgeNodes },
    strike: { lift: out.lift || 0, dir: s.head.dir, lunge: 0.08, profile: 'quintic', from: 0.22 },
  });
  const gape = out.gape != null ? out.gape : s.gape;
  const posed = worm.update(pts, {
    gape, breaths: s.breaths, breathWeight: out.breathWeight, breathDepth: out.breathDepth, lod: 1,
  });
  const head = pts[pts.length - 1];
  const prev = pts[Math.max(0, pts.length - 2)];
  const b = basis([head.x - prev.x, head.y - prev.y, head.z - prev.z]);
  let above = false;
  for (const q of pts) if (q.y + q.r * 0.15 > (q.ground || 0) + 0.05) above = true;
  const pad = breathPad01(out.breathWeight, out.breathDepth) * head.r + (out.waveAmp || 0) + head.r * 0.45;
  world.set('worm', {
    pos: [0, 0, 0], quat: quat.identity(), visible: above,
    bound: { center: posed.bound.center, radius: posed.bound.radius + pad },
  });

  const tg = s.target;
  let tx = tg.x, ty = tg.y, tz = tg.z;
  let tdir = (tg.dir && (tg.dir[0] || tg.dir[1] || tg.dir[2])) ? tg.dir : [1, 0, 0];
  if (s.phase === 'strike' && s.caught) {
    // nose just inside the lip, chest and legs outside, facing into the mouth
    const into = [-b.f[0], -b.f[1], -b.f[2]];
    const q = quat.lookRotation(into, [0, 1, 0]);
    const noseW = [
      head.x + b.f[0] * -0.85,
      head.y + b.f[1] * -0.85,
      head.z + b.f[2] * -0.85,
    ];
    const noseOff = quat.rotate(q, PREY_NOSE);
    tx = noseW[0] - noseOff[0];
    ty = noseW[1] - noseOff[1];
    tz = noseW[2] - noseOff[2];
    tdir = into;
  }
  world.set('target', {
    pos: [tx, ty, tz],
    quat: quat.lookRotation(tdir),
    scale: 1,
    visible: !tg.hide,
    bound: { center: [0, 0.62, 0.02], radius: 1.45 },
  });

  fxBuf.fill(0);
  const parts = s.particles || [];
  let fxC = [0, 0, 0], fxR = 0, nFx = 0;
  for (let i = 0; i < parts.length && i < FXN; i++) {
    const q = parts[i];
    fxC[0] += q.x; fxC[1] += q.y; fxC[2] += q.z; nFx++;
  }
  if (nFx) {
    fxC = fxC.map((v) => v / nFx);
    // slots by group (the field is a min over the grains: their order does not matter); unused slots stay 0 (skipped)
    const groups = fxCluster(parts.slice(0, nFx), FXG);
    for (let g = 0; g < FXG; g++) {
      for (let j = 0; j < groups[g].length; j++) {
        const q = groups[g][j], i = g * FXK + j;
        fxBuf[i * 4] = q.x; fxBuf[i * 4 + 1] = q.y; fxBuf[i * 4 + 2] = q.z; fxBuf[i * 4 + 3] = Math.min(0.10, Math.max(0.004, q.r));
      }
    }
  }
  for (let g = 0; g < FXG; g++) fxSphere(g * FXK, (g + 1) * FXK, fxGrpBuf, g * 4);
  for (let u = 0; u < FXS; u++) fxSphere(u * FXM * FXK, (u + 1) * FXM * FXK, fxSupBuf, u * 4);
  if (nFx) {
    for (let i = 0; i < nFx; i++) {
      fxR = Math.max(fxR, Math.hypot(parts[i].x - fxC[0], parts[i].y - fxC[1], parts[i].z - fxC[2]) + parts[i].r + 0.4);
    }
  }
  world.set('fx', {
    pos: [0, 0, 0], quat: quat.identity(), visible: nFx > 0,
    bound: { center: nFx ? fxC : [0, 0, 0], radius: nFx ? fxR : 0.01 },
  });
  world.upload(ctx.sr);

  const set = ctx.setUniform;
  set('terHeightSlope', terrain.slope);
  set('terHeightRange', [terrain.minHeight, terrain.maxHeight]);
  worm.upload(set);
  set('chGait', tg.hide || s.caught ? 0 : s.t * (4.2 + tg.speed * 1.6));
  set('fxPos', fxBuf);
  set('fxGrp', fxGrpBuf);
  set('fxSup', fxSupBuf);
  // linear sandstone / crease / throat, shared with the worm kit
  set('chPalSand', [0.58, 0.34, 0.14]);
  set('chPalCrease', [0.16, 0.07, 0.025]);
  set('chPalMaw', [0.42, 0.18, 0.07]);
  return frame;
}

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
  bounds: [[-24, -8, -24], [24, 14, 24]],
  onFrame,
  scene: world.extendScene({
    uniforms: {
      ...world.uniforms,
      ...worm.uniforms,
      chGait: { type: 'float' },
      fxPos: { type: 'vec4', count: FXN },
      fxGrp: { type: 'vec4', count: FXG },
      fxSup: { type: 'vec4', count: FXS },
      chPalSand: { type: 'vec3' },
      chPalCrease: { type: 'vec3' },
      chPalMaw: { type: 'vec3' },
    },
    maxDist: 90, maxSteps: 260, shadowSteps: 48,
    exposure: 1.0, background: [0.86, 0.74, 0.58],
    aoRadius: 0.18, shadowBias: 0.04, shadowProxyStart: 0.08,
  }),
  glsl: GLSL,
};

export { onFrame, CHASE_DURATION };
