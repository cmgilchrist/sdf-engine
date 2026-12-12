// Worm kit bench. Chase dunes and one 12.5 m worm slithering along a deterministic S-curve, head reared, mouth open.
// The body follows its own path (the skin does not slide), so any t is a pure function of the params.
// Params (also ?rings= ?gape= ?wkLod= ?wormScale= in the URL): rings = ring-count multiplier, wkLod 1 = footprint LOD
// on, 0 = full detail everywhere.
import { createWorld, quat } from '../../scene/index.js';
import { createTerrain } from '../../terrain/index.js';
import { WORLDPERF_HELPERS, worldPerfGlsl } from '../../render/index.js';
import { SDFKIT_CORE, SDFKIT_BOUNDS, SDFKIT_SPLINE } from '../../core/index.js';
import { DEFORM_BREATHE_GLSL, applyDeform, breathClock } from '../../motion/index.js';
import { bodyRadius } from '../chase/body.js';
import { createWormKit } from './wormkit.js';
import { createStubWorm } from './stub-worm.js';

export const BENCH_DURATION = 20;
const LEN = 12.5, NPTS = 18, SPEED = 1.45, U0 = -13;
const AMP = 0.95, WL = 6.4;              // path: z = AMP sin(2 pi x / WL)
const REAR = 1.0;                        // head lift (m)

const URLP = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
const url = (k, d) => (URLP.get(k) != null && Number.isFinite(+URLP.get(k)) ? +URLP.get(k) : d);

const terrain = createTerrain({
  name: 'terHeight', size: [384, 384], extent: [-24, -24, 24, 24],
  base: { type: 'dunes', amp: 0.7, ripple: 0.015, scale: 1.15, y: 0, ripples: 'curved' }, maxSlope: 2.2,
});

// ?wkStub=1: the plain plated tube with the same interface (baseline)
const worm = url('wkStub', 0)
  ? createStubWorm({ objId: 'worm', ringScale: url('rings', 1) })
  : createWormKit({ obj: 'worm' });   // ringScale and lod come per frame through update()

const world = createWorld({
  maxObjects: 2,
  terrain,
  sceneRay: false,
  objects: [{ id: 'worm', fn: 'wkWorm', shadowFn: 'wkWormShadow', bound: { center: [0, 0.4, 0], radius: 8 } }],
});

const GLSL = /* glsl */ `
#define KIT_MAX_CTRL 24
${world.glslHead}
${WORLDPERF_HELPERS}
${SDFKIT_CORE}
${SDFKIT_BOUNDS}
${SDFKIT_SPLINE}
${DEFORM_BREATHE_GLSL}
${worm.glsl}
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
  if (id > 9.5 && id < 19.5) { wkMaterial(id, pos, n, m); return; }
  float g = 0.5 + 0.5 * sin(pos.x * 0.31 + pos.z * 0.23);
  m.albedo = mix(vec3(0.55, 0.40, 0.24), vec3(0.78, 0.62, 0.38), g);
  m.roughness = 0.96;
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

const smooth01 = (x) => { x = Math.min(1, Math.max(0, x)); return x * x * (3 - 2 * x); };
const pathZ = (x) => AMP * Math.sin((2 * Math.PI * x) / WL);
const loopT = (t) => ((t % BENCH_DURATION) + BENCH_DURATION) % BENCH_DURATION;

/** Spine tail -> head at time t: { x, y, z, r, arc, ground }, plus the head pose. */
export function spineAt(t, { wormScale = 1 } = {}) {
  const uh = U0 + SPEED * loopT(t);
  // walk back along the path from the head, one sample every LEN / (NPTS - 1) of arc
  const step = LEN / (NPTS - 1), du = 0.01;
  const back = [[uh, pathZ(uh)]];
  let u = uh, acc = 0, px = uh, pz = pathZ(uh);
  while (back.length < NPTS) {
    u -= du;
    const x = u, z = pathZ(u);
    acc += Math.hypot(x - px, z - pz);
    px = x; pz = z;
    if (acc >= step * back.length) back.push([x, z]);
  }
  const pts = back.reverse().map(([x, z], i) => {
    const arc = i / (NPTS - 1);
    const r = bodyRadius(arc) * wormScale;
    const ground = terrain.heightAt(x, z);
    const lift = REAR * wormScale * smooth01((arc - 0.78) / 0.22) ** 1.5;
    return { x, y: ground + 0.06 + 0.25 * r + lift, z, r, rest: r, arc, ground };
  });
  const h = pts[NPTS - 1], p = pts[NPTS - 3];
  const dl = Math.hypot(h.x - p.x, h.z - p.z) || 1;
  return { pts, head: h, dir: [(h.x - p.x) / dl, 0, (h.z - p.z) / dl] };
}

function onFrame(ctx) {
  const p = ctx.params || {};
  const S = spineAt(ctx.t, { wormScale: +p.wormScale || 1 });
  const breaths = breathClock(ctx.t, 12);
  applyDeform(S.pts, { breathe: { breaths, weight: 1, depth: 0.06 } });
  const { bound } = worm.update(S.pts, {
    gape: +p.gape, breaths, breathWeight: 1, breathDepth: 0.06, lod: +p.wkLod, ringScale: +p.rings || 1,
  });
  world.set('worm', { pos: [0, 0, 0], quat: quat.identity(), bound });
  world.upload(ctx.sr);
  ctx.setUniform('terHeightSlope', terrain.slope);
  ctx.setUniform('terHeightRange', [terrain.minHeight, terrain.maxHeight]);
  worm.upload(ctx.setUniform);
  return { head: S.head, dir: S.dir, pts: S.pts, counts: worm.counts() };
}

const params = {
  gape: { type: 'number', label: 'Gape', min: 0, max: 1, step: 0.01, default: 0.7 },
  rings: { type: 'number', label: 'Rings x', min: 0.25, max: 4, step: 0.25, default: 1 },
  wkLod: { type: 'number', label: 'LOD', min: 0, max: 1, step: 1, default: 1 },
  wormScale: { type: 'number', label: 'Worm scale', min: 0.5, max: 2, step: 0.05, default: 1 },
};

export default {
  schema: 'implicit.js/0.1.0',
  name: 'Worm kit bench',
  description: 'One detailed worm slithering over dunes, for timing the worm kit.',
  units: 'm',
  params,
  animations: {
    slither: { label: 'Slither', duration: BENCH_DURATION, loop: true, update() {} },
  },
  bounds: [[-24, -2, -24], [24, 8, 24]],
  onFrame,
  scene: world.extendScene({
    uniforms: { ...world.uniforms, ...worm.uniforms },
    maxDist: 80, maxSteps: 220, shadowSteps: 64,
    exposure: 1.05, background: [0.53, 0.66, 0.86],
    aoRadius: 0.4, shadowBias: 0.02, shadowProxyStart: 0.04,
  }),
  glsl: GLSL,
};

export { onFrame };
