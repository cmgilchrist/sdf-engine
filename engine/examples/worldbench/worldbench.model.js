// World bench: a chase-like world scene for measuring the world-layer performance systems on the GPU:
// dune terrain (engine/terrain) with stamps, a 10 m relief worm and a four-legged target (engine/scene), moving.
// Run-time toggles (params, also ?wperf=0 etc. in the URL) for A/B probes in ONE compiled shader:
//   wperf   per-ray terrain march (engine/render/worldperf.glsl.js)            1 on / 0 plain terrainSDF stepping
//   wlod    footprint LOD on the worm's relief (worldFade)              1 on / 0 full detail at every distance
//   wshadow shadow proxies (shadowFn -> mapShadow past 2 cm)           1 on / 0 shadows march the full objects
import { createWorld, quat } from '../../scene/index.js';
import { createTerrain, mound, crater, furrow } from '../../terrain/index.js';
import { WORLDPERF_HELPERS, worldPerfGlsl } from '../../render/index.js';
// the full sandworm sculpture as a static world object (its own lod, baked base and shadow proxy), scaled up 12x
import sandworm from '../sandworm/sandworm.implicit.js';
const SW_SCALE = 12;
const SW_GLSL = sandworm.glsl
  .replace(/\bmap\(/g, 'swMap(').replace(/\bsceneBounds\(/g, 'swSceneBounds(').replace(/\bmaterial\(/g, 'swMaterial(')
  .replace(/\benvironment\(/g, 'swEnvironment(').replace(/\batmosphere\(/g, 'swAtmosphere(').replace(/\bsceneRay\(/g, 'swSceneRay(');

const terrain = createTerrain({ name: 'terHeight', size: [512, 512], extent: [-20, -20, 20, 20], base: 'dunes', maxSlope: 1.5 });
// static stamps: an eruption crater, a travelling furrow, a few mounds (baked into the heightfield once)
terrain.stamp(4, 2, 2.2, crater(2.2, 0.7, 0.35));
for (let i = 0; i < 12; i++) terrain.stamp(-14 + i * 1.2, -3 + 0.3 * Math.sin(i), 1.0, furrow(1, 0.2, 0.45, 0.25));
for (const [x, z] of [[-6, 6], [8, -7], [12, 5]]) terrain.stamp(x, z, 1.5, mound(1.5, 0.4));

const world = createWorld({
  maxObjects: 4,
  terrain,
  objects: [
    { id: 'worm', fn: 'wbWorm', shadowFn: 'wbWormShadow', bound: { center: [0, 0, 5], radius: 5.6 } },
    { id: 'target', fn: 'wbTarget', shadowFn: 'wbTargetShadow', bound: { center: [0, 0.55, 0], radius: 1.0 } },
    { id: 'sculpt', fn: 'wbSculpt', shadowFn: 'wbSculptShadow', bound: { center: [0, 0.11, 0], radius: 0.2 } },
  ],
  sceneRay: false,   // worldperf emits the engine hook (it calls worldSceneRay)
});

const OBJ = /* glsl */ `
// ---- the sandworm sculpture (sandworm/sandworm.implicit.js, renamed entry points), in its local metre frame. Its footprint
// LOD and shadow-proxy distance read gPixel / gRayS: hand it local units (/ scale) around the call.
${SW_GLSL}
vec2 wbSculpt(vec3 pL) {
  float gp = gPixel, rs = gRayS, sc = objPosScale[WORLD_OBJ_sculpt].w;
  gPixel = gp / sc; gRayS = rs / sc;
  vec2 h = swMap(pL);
  gPixel = gp; gRayS = rs;
  return vec2(h.x, h.y + 10.0);
}
float wbSculptShadow(vec3 pL) { sw_globals(); return sw_mapProxy(pL); }
// ---- the worm: a 10 m tube along local +z on a travelling sine (wbPhase), ring relief + noise, head cap
float wbHash(vec3 p) { return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }
float wbNoise(vec3 p) {   // smooth value noise, |n| <= 1
  vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(wbHash(i), wbHash(i + vec3(1, 0, 0)), f.x), mix(wbHash(i + vec3(0, 1, 0)), wbHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(wbHash(i + vec3(0, 0, 1)), wbHash(i + vec3(1, 0, 1)), f.x), mix(wbHash(i + vec3(0, 1, 1)), wbHash(i + vec3(1, 1, 1)), f.x), f.y), f.z) * 2.0 - 1.0;
}
vec2 wbSpine(vec3 p, out float r) {        // (lateral distance in the tube section, z along) and the radius
  float z = clamp(p.z, 0.0, 10.0);
  float cx = 0.6 * sin(0.6 * z + wbPhase);
  r = 0.45 * (0.55 + 0.45 * smoothstep(0.0, 2.5, z)) * (1.0 + 0.12 * smoothstep(8.5, 9.6, z));
  vec3 d = p - vec3(cx, 0.0, z);
  return vec2(length(d.xy) + max(abs(p.z - 5.0) - 5.0, 0.0), z);
}
vec2 wbWorm(vec3 p) {
  float r; vec2 s = wbSpine(p, r);
  float rel = 0.03 * (0.5 + 0.5 * cos(s.y * 6.2832 / 0.25));          // segment rings (0.25 m)
  float k1 = wlod > 0.5 ? worldFade(WORLD_OBJ_worm, 0.02, 0.05, true) : 1.0;
  float k2 = wlod > 0.5 ? worldFade(WORLD_OBJ_worm, 0.006, 0.015, true) : 1.0;
  if (k1 > 0.0) rel += 0.025 * k1 * wbNoise(p * 9.0);                   // plates (0.1 m)
  if (k2 > 0.0) rel += 0.010 * k2 * (wbNoise(p * 31.0) + 0.5 * wbNoise(p * 67.0));   // grain (2-3 cm)
  return vec2((s.x - r - rel) * 0.6, 1.0);
}
float wbWormShadow(vec3 p) { float r; vec2 s = wbSpine(p, r); return (s.x - r - 0.015) * 0.8; }
// ---- the target: a four-legged animal ~1.3 m long, local +z forward, standing on y = 0
float wbTargetShadow(vec3 p) { return min(wpEllipsoid(p - vec3(0, 0.75, 0), vec3(0.28, 0.25, 0.6)), wpCapsule(p, vec3(0, 0.45, 0), vec3(0, 0.0, 0), 0.22)); }
vec2 wbTarget(vec3 p) {
  float body = wpEllipsoid(p - vec3(0, 0.75, 0), vec3(0.25, 0.22, 0.55));
  float head = length(p - vec3(0, 0.95, 0.65)) - 0.14;
  float legs = 1e9;
  for (int i = ENGINE_ZERO; i < 4; i++) {
    float sx = (i & 1) == 0 ? -0.15 : 0.15, sz = i < 2 ? 0.38 : -0.38;
    float sw = 0.12 * sin(wbGait + float(i) * 1.7);
    legs = min(legs, wpCapsule(p, vec3(sx, 0.7, sz), vec3(sx, 0.03, sz + sw), 0.045));
  }
  float d = min(min(body, head), legs);
  return vec2(d, 2.0);
}
`;

const GLSL = /* glsl */ `
${world.glslHead}
${WORLDPERF_HELPERS}
${OBJ}
${worldPerfGlsl({ terrain: true, toggle: 'wperf', extraSceneRay: 'swSceneRay' })}
${world.glsl}
vec2 map(vec3 p) { return worldMapV(p); }
// shadow proxies (engine: mapShadow past scene.shadowProxyStart when mapShadowOn())
bool mapShadowOn() { return wshadow > 0.5; }
float mapShadow(vec3 p) { return worldMapShadow(p); }
bool sceneBounds(vec3 ro, vec3 rd, out float t0, out float t1) { return engineBoxClip(ro, rd, vec3(-60.0, -2.0, -60.0), vec3(60.0, 12.0, 60.0), t0, t1); }
void material(float id, vec3 pos, vec3 n, inout Mat m) {
  if (id > 9.5) { swMaterial(id - 10.0, worldToLocal(WORLD_OBJ_sculpt, pos), n, m); return; }
  if (id < 0.5) { float g = 0.5 + 0.5 * sin(pos.x * 0.7 + pos.z * 0.3); m.albedo = mix(vec3(0.62, 0.46, 0.29), vec3(0.72, 0.56, 0.36), g); m.roughness = 0.95; }
  else if (id < 1.5) { m.albedo = vec3(0.45, 0.33, 0.22); m.roughness = 0.8; }
  else { m.albedo = vec3(0.35, 0.27, 0.2); m.roughness = 0.7; }
  m.metal = 0.0; m.spec = 0.04;
}
void environment(inout Env e) {
  e.sunDir = normalize(vec3(0.5, 0.55, 0.3)); e.sunColor = vec3(2.2, 2.0, 1.7); e.skyColor = vec3(0.35, 0.42, 0.55);
  e.bounceColor = vec3(0.25, 0.18, 0.1); e.fogDensity = 0.0; e.exposure = 1.0; e.shadowSoftness = 3.0;
}
`;

// motion: deterministic in t (a 16 s loop): the target runs along +x over the dunes; the worm's origin (the tail end of its
// 10 m tube, laid along ~+x by lookRotation([1, 0, 0.15])) trails the target's x by 8 m, its sideways sway 5 s behind
function poseAt(t) {
  const u = ((t % 16) + 16) % 16;
  const tx = -12 + 1.6 * u, tz = 1.5 * Math.sin(0.35 * u);
  const dir = [1.6, 0, 1.5 * 0.35 * Math.cos(0.35 * u)];
  const wx = tx - 8, wz = 1.5 * Math.sin(0.35 * (u - 5));
  return { u, target: [tx, terrain.heightAt(tx, tz), tz], dir, worm: [wx, terrain.heightAt(wx, wz) + 0.1, wz] };
}
const SCULPT_POS = [2, terrain.heightAt(2, -5) - 0.05, -5];
let uploadedFor = null;
function onFrame(ctx) {
  const P = poseAt(ctx.t);
  world.set('target', { pos: P.target, quat: quat.lookRotation(P.dir) });
  world.set('worm', { pos: P.worm, quat: quat.lookRotation([1, 0, 0.15]) });
  world.set('sculpt', { pos: SCULPT_POS, quat: quat.fromAxisAngle([0, 1, 0], 0.6), scale: SW_SCALE });
  world.upload(ctx.sr);
  if (uploadedFor !== ctx.sr) { terrain.upload(ctx.sr); uploadedFor = ctx.sr; }
  ctx.setUniform?.('wbPhase', -2.2 * ctx.t);
  ctx.setUniform?.('wbGait', 9.0 * ctx.t);
  return { pose: P };
}

export default {
  schema: 'implicit.js/0.1.0',
  name: 'World bench',
  description: 'World-layer performance bench: dune heightfield with stamps, a moving relief worm and a running target.',
  units: 'm',
  params: {
    wperf: { type: 'number', label: 'Terrain ray march', min: 0, max: 1, step: 1, default: 1 },
    wlod: { type: 'number', label: 'Footprint LOD', min: 0, max: 1, step: 1, default: 1 },
    wshadow: { type: 'number', label: 'Shadow proxies', min: 0, max: 1, step: 1, default: 1 },
    ...sandworm.params,                 // the sculpture's sliders (incl. its lod: 1 fast, 0.7 port-only, 0 exact)
  },
  animations: { run: { label: 'Run', duration: 16, loop: true, update() {} } },
  bounds: [[-20, -1, -20], [20, 6, 20]],
  onFrame,
  scene: terrain.extendScene({
    uniforms: { ...sandworm.scene.uniforms, ...world.uniforms, wbPhase: { type: 'float' }, wbGait: { type: 'float' } },
    maxDist: 120, maxSteps: 300, shadowSteps: 96, exposure: 1.0, background: [0.55, 0.62, 0.72], aoRadius: 0.25, shadowBias: 0.01, shadowProxyStart: 0.02,
    textures3d: { swBaseTex: { ...sandworm.scene.textures3d.swBaseTex, file: '../sandworm/baked/base.r16f.bin' } },
  }),
  glsl: GLSL,
  poseAt,
};
