// Creature demo: a generic serpent built only from engine pieces and plain primitives.
// - terrain:     engine/terrain rolling dunes (analytic base + R16F displacement)
// - locomotion:  engine/motion/loco.js head-history trail; the body is the path sampled by arc length (no foot sliding)
// - deformation: engine/motion/deform.js layers summed on the path (breath swell, lateral wave, peristalsis)
// - body:        engine/core/sdfkit.glsl.js spline tube (kit_splineClosestB) with ring relief that fades with footprint LOD
// - world:       engine/scene world objects with bounds and shadow proxies; engine/render/worldperf.glsl.js per-ray terrain march
// Motion is a pure function of t (the trail is re-run over the last few seconds each frame), so live play,
// scrubbing and offline shots agree.
import { createWorld, quat } from '../../scene/index.js';
import { createTerrain } from '../../terrain/index.js';
import { WORLDPERF_HELPERS, worldPerfGlsl } from '../../render/index.js';
import { SDFKIT_CORE, SDFKIT_BOUNDS, SDFKIT_SPLINE, kitSplinePack } from '../../core/index.js';
import { applyDeform, breathClock, breathPad01 } from '../../motion/index.js';
import { createTrail, spineHeight } from '../../motion/index.js';

const BODY = 7.0, SPEED = 2.2, N = 20, R0 = 0.32;
const terrain = createTerrain({ name: 'terHeight', size: [256, 256], extent: [-20, -20, 20, 20], base: { type: 'dunes', amp: 0.45, ripple: 0.01, scale: 0.9, y: 0 }, maxSlope: 2.0 });

const world = createWorld({
  maxObjects: 4,
  terrain,
  sceneRay: false,
  objects: [
    { id: 'body', fn: 'crBody', shadowFn: 'crBodyShadow', bound: { center: [0, 0.3, 0], radius: 6 } },
    { id: 'rocks', fn: 'crRocks', shadowFn: 'crRocksShadow', bound: { center: [0, 0.4, 0], radius: 2.2 } },
    { id: 'post', fn: 'crPost', shadowFn: 'crPostShadow', bound: { center: [0, 1.0, 0], radius: 1.3 } },
  ],
});

// head path: a gently wobbling loop around the post, parameterised by distance travelled
function headAt(dist) {
  const a = dist / 6.5;
  const r = 6.5 + 0.9 * Math.sin(2.3 * a);
  return { x: r * Math.cos(a), z: r * Math.sin(a), heading: Math.atan2(Math.cos(a), -Math.sin(a)) };
}
function spineAt(t) {
  const trail = createTrail({ spacing: 0.15, keep: BODY + 4 });
  const d1 = SPEED * t, d0 = d1 - BODY - 2;
  const h0 = headAt(d0);
  trail.prefill({ x: h0.x, z: h0.z, heading: h0.heading, depth: 0, length: BODY + 2 });
  for (let d = d0; d <= d1; d += 0.05) { const h = headAt(d); trail.move(h.x, h.z, 0, h.heading); }
  const h = headAt(d1); trail.move(h.x, h.z, 0, h.heading);
  const pts = trail.polyline(N, BODY);
  for (const p of pts) {
    const g = terrain.heightAt(p.x, p.z);
    p.y = spineHeight(g, p.depth, 1.0, 1.0) + 0.18;
    // tapered profile: thin tail, full body, rounded head
    p.r = R0 * (0.25 + 0.75 * Math.min(1, p.arc / 0.45)) * (1 - 0.25 * Math.max(0, (p.arc - 0.93) / 0.07));
  }
  return pts;
}

const OBJ = /* glsl */ `
float crHash(vec3 p) { return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }
vec2 crBody(vec3 p) {
  KitSpine sp = kit_splineClosestB(p, crCtrl, crAux, crBnd, crCount, 3.0);
  float tube = sp.d - sp.r;
  if (sp.seg < 0) return vec2(max(tube, 0.0), 1.0);
  float k = worldFade(WORLD_OBJ_body, 0.01, 0.04, true);
  float rings = k * sp.r * 0.06 * (0.5 + 0.5 * cos(sp.s * 6.2831853 / 0.22));
  float d = tube + rings;
  // eyes: two small spheres near the head
  vec3 e = crHead.xyz + crUp * crHead.w * 0.45;
  d = min(d, length(p - (e + crRight * crHead.w * 0.5 + crFwd * crHead.w * 0.3)) - crHead.w * 0.16);
  d = min(d, length(p - (e - crRight * crHead.w * 0.5 + crFwd * crHead.w * 0.3)) - crHead.w * 0.16);
  return vec2(d * 0.85, 1.0);
}
float crBodyShadow(vec3 p) { KitSpine sp = kit_splineClosestB(p, crCtrl, crAux, crBnd, crCount, 3.0); return (sp.d - sp.r) * 0.9; }
vec2 crRocks(vec3 p) {
  float d = wpEllipsoid(p - vec3(0.0, 0.2, 0.0), vec3(0.9, 0.55, 0.7));
  d = min(d, wpEllipsoid(p - vec3(1.1, 0.1, 0.5), vec3(0.45, 0.3, 0.4)));
  d = min(d, wpEllipsoid(p - vec3(-0.9, 0.05, -0.6), vec3(0.35, 0.25, 0.5)));
  return vec2(d, 2.0);
}
float crRocksShadow(vec3 p) { return crRocks(p).x; }
vec2 crPost(vec3 p) {
  float pole = wpCapsule(p, vec3(0.0, 0.0, 0.0), vec3(0.0, 2.0, 0.0), 0.08);
  float flag = max(abs(p.z) - 0.01, max(abs(p.y - 1.75) - 0.2, abs(p.x - 0.36) - 0.3));
  return vec2(min(pole, flag), 3.0);
}
float crPostShadow(vec3 p) { return crPost(p).x; }
`;

const GLSL = /* glsl */ `
#define KIT_MAX_CTRL 24
$WH
$WP
$K1
$K2
$K3
$OBJ
$WPG
$WG
vec2 map(vec3 p) { return worldMapV(p); }
bool mapShadowOn() { return true; }
float mapShadow(vec3 p) { return worldMapShadow(p); }
bool sceneBounds(vec3 ro, vec3 rd, out float t0, out float t1) { return engineBoxClip(ro, rd, vec3(-30.0, -4.0, -30.0), vec3(30.0, 10.0, 30.0), t0, t1); }
void material(float id, vec3 pos, vec3 n, inout Mat m) {
  m.metal = 0.0; m.spec = 0.04;
  if (id < 0.5) { float g = 0.5 + 0.5 * sin(pos.x * 0.6 + pos.z * 0.4); m.albedo = mix(vec3(0.42, 0.40, 0.22), vec3(0.58, 0.55, 0.30), g); m.roughness = 0.95; }
  else if (id < 1.5) { float b = 0.5 + 0.5 * sin(dot(pos, vec3(3.0, 0.5, 2.0))); m.albedo = mix(vec3(0.10, 0.28, 0.20), vec3(0.20, 0.42, 0.26), b); m.roughness = 0.45; }
  else if (id < 2.5) { m.albedo = vec3(0.36, 0.34, 0.32); m.roughness = 0.85; }
  else { m.albedo = vec3(0.75, 0.18, 0.12); m.roughness = 0.5; }
}
void environment(inout Env e) {
  e.sunDir = normalize(vec3(0.45, 0.6, 0.35)); e.sunColor = vec3(2.2, 2.0, 1.7); e.skyColor = vec3(0.40, 0.50, 0.66);
  e.bounceColor = vec3(0.20, 0.18, 0.10); e.fogDensity = 0.0; e.exposure = 1.0; e.shadowSoftness = 3.0;
}
`;

let uploadedFor = null;
function basis(a, b) {
  let f = [b.x - a.x, b.y - a.y, b.z - a.z]; const l = Math.hypot(...f) || 1; f = f.map((v) => v / l);
  let r = [f[2], 0, -f[0]]; const rl = Math.hypot(r[0], r[2]) || 1; r = [r[0] / rl, 0, r[2] / rl];
  const u = [f[1] * r[2] - f[2] * r[1], f[2] * r[0] - f[0] * r[2], f[0] * r[1] - f[1] * r[0]];
  return { f, r, u };
}
function onFrame(ctx) {
  const t = ctx.t || 0;
  const pts = spineAt(t);
  const breaths = breathClock(t, 14), depth = 0.06;
  applyDeform(pts, {
    breathe: { breaths, weight: 1, depth },
    wave: { amp: 0.28, k: 9, phase: -3.2 * t },
    peristalsis: { amp: 0.012, k: 16, phase: 5 * t },
  });
  const pack = kitSplinePack(pts.map((q) => [q.x, q.y, q.z, q.r]), 24);
  let c = [0, 0, 0]; for (const q of pts) { c[0] += q.x / N; c[1] += q.y / N; c[2] += q.z / N; }
  let rad = 0; for (const q of pts) rad = Math.max(rad, Math.hypot(q.x - c[0], q.y - c[1], q.z - c[2]) + q.r);
  world.set('body', { pos: [0, 0, 0], quat: quat.identity(), bound: { center: c, radius: rad + 0.4 + breathPad01(1, depth) * R0 } });
  world.set('rocks', { pos: [2.2, terrain.heightAt(2.2, -1.5) - 0.1, -1.5], quat: quat.fromAxisAngle([0, 1, 0], 0.7) });
  world.set('post', { pos: [-1.2, terrain.heightAt(-1.2, 1.4) - 0.05, 1.4], quat: quat.identity() });
  world.upload(ctx.sr);
  if (uploadedFor !== ctx.sr) { terrain.upload(ctx.sr); uploadedFor = ctx.sr; }
  const head = pts[N - 1], b = basis(pts[N - 2], head);
  const set = ctx.setUniform;
  set('terHeightSlope', terrain.slope);
  set('terHeightRange', [terrain.minHeight, terrain.maxHeight]);
  set('crCtrl', pack.ctrl); set('crAux', pack.aux); set('crBnd', pack.bnd); set('crCount', pack.count);
  set('crHead', [head.x, head.y, head.z, head.r]); set('crFwd', b.f); set('crRight', b.r); set('crUp', b.u);
  return { head, pts };
}

export default {
  schema: 'implicit.js/0.1.0',
  name: 'Creature',
  description: 'A generic serpent on locomotion + deformation layers over a dune terrain, with static primitives.',
  units: 'm',
  params: {},
  animations: { run: { label: 'Run', duration: 20, loop: true, update() {} } },
  bounds: [[-20, -1, -20], [20, 6, 20]],
  onFrame,
  scene: world.extendScene({
    uniforms: {
      ...world.uniforms,
      crCtrl: { type: 'vec4', count: 24 }, crAux: { type: 'vec4', count: 24 }, crBnd: { type: 'vec4', count: 24 },
      crCount: { type: 'int' }, crHead: { type: 'vec4' }, crFwd: { type: 'vec3' }, crRight: { type: 'vec3' }, crUp: { type: 'vec3' },
    },
    maxDist: 80, maxSteps: 220, shadowSteps: 64, exposure: 1.0, background: [0.55, 0.64, 0.78], aoRadius: 0.3, shadowBias: 0.01, shadowProxyStart: 0.03,
  }),
  glsl: GLSL.replace('$WH', world.glslHead).replace('$WP', WORLDPERF_HELPERS).replace('$K1', SDFKIT_CORE).replace('$K2', SDFKIT_BOUNDS)
    .replace('$K3', SDFKIT_SPLINE).replace('$OBJ', OBJ).replace('$WPG', worldPerfGlsl({ terrain: true })).replace('$WG', world.glsl),
  spineAt,
};
