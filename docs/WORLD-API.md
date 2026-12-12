# World / terrain / timeline API

All of it is GPU SDF raymarching through engine/render (createSceneRenderer) and engine/host/raylab.js. Reusable by any asset.

## 1. World layer — engine/scene/world.js + engine/scene/world.glsl.js (C) — IMPLEMENTED
```js
import { createWorld, quat } from '../../scene/index.js';
const world = createWorld({
  maxObjects: 8,                                   // GLSL array size (compile-time, >= objects.length)
  terrain,                                          // createTerrain() result / any { glsl } defining float terrainSDF(vec3 p), or null
  objects: [                                        // each object = one GLSL function in its LOCAL frame (metres)
    { id: 'worm',   fn: 'wormSDF',   bound: { center: [0, 0.5, 0], radius: 3.0 } },   // vec2 wormSDF(vec3 pLocal) -> (dist, matId)
    { id: 'target', fn: 'targetSDF', bound: { center: [0, 0.3, 0], radius: 0.6 }, shadowFn: 'targetShadow' },  // shadowFn optional
  ],
  sceneRay: true,                                   // false: emit no engine per-ray hook (model has its own; or no culling)
});
world.extendScene(scene) // -> new scene block: + world.uniforms + terrain.extendScene (R16F textures2d, <name>Range/<name>Slope)
world.glslHead    // OPTIONAL, put BEFORE the object fns: terrain.glsl + TERRAIN_MAT_ID + worldQuatRot/worldQuatInvRot,
                  //   worldToLocal(i, p), worldDirToLocal(i, d), #define WORLD_OBJ_<id> <index>  (guarded: world.glsl repeats it if absent)
world.glsl        // put AFTER the object fns (includes terrain.glsl if glslHead was not used: never add terrain.glsl yourself): worldMap / worldMapV / worldSceneRay (+ the hook) [+ worldMapShadow if any shadowFn]
world.uniforms    // merge into model.scene.uniforms (the ENGINE declares them; world.glsl does not): objPosScale[N] vec4
                  //   (pos xyz, uniform scale w), objQuat[N] vec4 (x,y,z,w), objBound[N] vec4 (world centre xyz, radius w; 0 = off), objCount int
world.set(id, { pos, quat, scale, bound?, visible? })   // partial updates keep the rest; world bound = pos + rot(centre*scale), radius*scale
world.upload(sr)  // onFrame(ctx): setUniform only for arrays that changed (a renderer seen for the first time gets all);
                  //   also calls terrain.upload(sr) (dirty heightfield rows + range/slope; no-op when unchanged)
world.get(id) / world.index(id) / world.reset() / world.objects / world.arrays
quat.fromAxisAngle(axis, a), quat.fromYawPitchRoll(yaw, pitch, roll) (= yaw(Y) * pitch(X) * roll(Z)), quat.lookRotation(fwd, up)
  (local +Z -> fwd, +Y ~ up), quat.multiply/rotate/normalize/slerp/identity — quaternions are [x, y, z, w].
```
Model GLSL order: `${world.glslHead}` (optional) + object fns + `${world.glsl}` + `vec2 map(vec3 p) { return worldMapV(p); }` + material().
Materials can use object-local coordinates: `worldToLocal(WORLD_OBJ_ball, p)` (stripes / decals that move with the object).
GLSL provided: `float worldMap(vec3 p, out float matId)` = min(terrainSDF(p), min over objects of scale * fn(worldToLocal(i, p))),
straight-line code per object (no loop / dispatch); `vec2 worldMapV(vec3 p)`; `float worldMapShadow(vec3 p)` (only if some object has
shadowFn: a conservative float proxy for a model's own shadow-proxy hook). All values are lower bounds (Lipschitz-safe):
- Euclidean early-out: p outside the bound sphere by more than a margin m -> sphere distance instead of the object. m >= 5% radius and
  4 px footprint (never a hit / never a normal-tap value), >= 1.4 aoRadius for AO taps, >= WORLD_SHADOW_ANGLE_NOHOOK (0.5) * gRayS on
  shadow rays when no per-ray hook ran.
- Per-ray culling (`worldSceneRay(ro, rd, tmin, tmax, kind)`, called by the generated engine hook): ray / sphere ranges per object, inflated
  by 5% radius + 8 px footprint (+ WORLD_SHADOW_ANGLE (0.1 rad) * distance for shadow rays). Used for gPass 0 (primary), gPass 2 (shadow,
  ultra bounce) and gPass 3 after a kind-3 ray (AO ray). Behind / missed -> object dropped; ahead -> along-ray distance to the true sphere
  (bigger steps than the Euclidean bound for grazing rays); in range -> the Euclidean test above, except SHADOW rays, which use the sphere
  distance only on the approach half of the range (before closest approach, beyond WORLD_SHADOW_ANGLE * gRayS) and the exact object
  after it: a field that drops to the sphere distance and grows again fools the engine's improved soft-shadow estimator
  (y = h^2/2ph) into near-zero clearance -> dark blotches (seen with the plain Euclidean early-out, fixed). Normal taps (gPass 1) and AO taps (gPass 3 after the
  primary ray) are point queries: Euclidean early-out only.
- Own hook (e.g. the sandworm, which stores kind in its own global): `#define WORLD_NO_SCENE_RAY` before world.glsl (or
  `createWorld({ sceneRay: false })`), then AFTER world.glsl:
  `void sceneRay(vec3 ro, vec3 rd, float tmin, float tmax, int kind) { myKind = kind; worldSceneRay(ro, rd, tmin, tmax, kind); }`
  (tested: worldtest ?ownray=1, draft/high/ultra). The engine detects hooks by TEXT (even inside #ifdef), so with the define the model
  MUST define its own hook; a world with sceneRay:false and no model hook gets no per-ray culling (Euclidean early-out only).
- Tunables (#define before world.glsl): WORLD_BOUND_MARGIN 0.05, WORLD_SHADOW_ANGLE 0.1, WORLD_SHADOW_ANGLE_NOHOOK 0.5,
  WORLD_CULL_PRIMARY 1, WORLD_CULL_SHADOW 1 (0 = that ray class ignores the per-ray ranges), TERRAIN_MAT_ID 0.0.
- Measured (worldtest, 4 objects, 480x270 spp 1, deterministic per-pixel counters): exact object evaluations per pixel with the hook vs
  without: wide draft 1.4 vs 2.9, wide high 2.2 vs 3.8, low draft 2.5 vs 3.6, low high 3.8 vs 5.6 (-30..-52%); total map() calls -1..-2%
  (terrain-dominated scene). SwiftShader wall time on the shared box is within noise (+-30%) for this light scene.
Material ids: object functions return their own ids; the terrain uses TERRAIN_MAT_ID (default 0.0); no terrain + no hit: -1.

## 4. Terrain heightfield — engine/terrain/terrain.js + engine/terrain/terrain.glsl.js (C plumbing; B writes the stamps) — IMPLEMENTED
```js
import { createTerrain, mound, furrow, crater, toHalf, fromHalf } from '../../terrain/index.js';
const terrain = createTerrain({ name: 'terHeight', size: [512, 512], extent: [-20, -20, 20, 20] /* x0 z0 x1 z1 metres */,
                                base: 'dunes' | { type: 'dunes', amp: 1.5, ripple: 0.03, scale: 1, y: 0 } | null, maxSlope: 1.5 });
model.scene = terrain.extendScene(model.scene)   // REQUIRED: adds scene.textures2d.terHeight (R16F, linear, clamp) AND
                        //   scene.uniforms.terHeightRange (vec2 min/max total height; the SDF's far-above bound) and
                        //   scene.uniforms.terHeightSlope (float, measured Lipschitz slope bound, see below). Or merge
                        //   terrain.textures2d + terrain.uniforms yourself. world.js only takes terrain.glsl.
terrain.glsl            // terrainBase(xz) (procedural only), terrainDisp(xz) (texture part), terrainHeight(xz) = base + disp,
                        //   terrainSDF(p) = max((p.y - h) / sqrt(1 + maxSlope^2), p.y - maxH) with a no-fetch early out above
                        //   the range, terrainNormal(xz), terrainRange(); consts TERRAIN_EXTENT/N/K/CELL. Before the first
                        //   upload (terHeightReady = 0): base only. Outside the extent: base only (displacement fades over 1 cell).
// The texture / heights[] hold the DISPLACEMENT above the base (metres); total height = base(x, z) + displacement.
// Grid: sample (i, j) at x0 + i (x1-x0)/(nx-1), z0 + j (z1-z0)/(nz-1); row j = z; texel centres = samples (bilinear agrees).
terrain.reset()                   // displacement 0 (call at t = 0 of a deterministic replay); dirties only rows that were non-zero
terrain.stamp(x, z, radius, fn)   // fn(dx, dz, r01, hOld, hBase) -> new TOTAL height (m); stamp(x, z, kernel) uses kernel.radius
terrain.add(x, z, radius, fn)     // fn(dx, dz, r01) -> dh added
terrain.decay(k, dt, target = 0)  // h += (target - h)(1 - exp(-k dt)); target: displacement number, Float32Array or snapshot.
                                  //   Toward 0 only active (non-zero) rows are touched; |h - target| < 1e-4 m snaps.
terrain.heightAt(x, z)            // CPU: base + bilinear displacement, the same formula as the shader (half-float rounding aside)
terrain.baseAt(x, z), dispAt(x, z), minHeight, maxHeight (conservative total-height bounds), measureSlope() (max |grad h|
                                  //   over active rows: keep it <= maxSlope or the SDF over-steps)
terrain.upload(sr)                // first call per sr: full texture; then only rows whose half values changed, as runs:
                                  //   sr.setTexture(name, half, { rows: [[y0, y1), ...] }); also sets terHeightRange. Returns rows sent.
                                  //   Call from onFrame(ctx) after the stamps. One sr per terrain (dirty flags are shared).
terrain.snapshot() / restore(s)   // { heights copy, active rows, range } for timeline keyframes; restore dirties only differing rows
// Slope: terrainSDF uses k = inversesqrt(1 + s^2) with s = terrainSlope() = uniform terHeightSlope (`#define TERRAIN_SLOPE_U terHeightSlope`):
//   s = min(maxSlope, max(analytic base bound, 1.1 (max cell slope over the displaced rows + base curvature x cell/2))), rounded up
//   to 0.01; per-row cell slopes are recomputed only around dirty rows in upload(); before the first upload: the base bound
//   (TERRAIN_BASE_SLOPE, dunes default 0.54). setUniform only on change. terrain.slope / terrain.baseSlope read it on the CPU.
//   #define TERRAIN_FIXED_SLOPE before terrain.glsl = old behaviour (k from maxSlope). It is ONE global value: any steep stamp
//   anywhere raises it for the whole terrain (gain only while the terrain is gentle). Warns once if the measured slope > maxSlope.
// Example kernels (idempotent: max/min against a target surface with a smooth weight, so per-frame stamping does not pile up
// and never cuts cliffs): mound(radius, height) (+ .dh for add(): a TRAVELLING mound is add(prev, -dh) + add(cur, +dh), so it
// leaves no ridge), furrow(dirX, dirZ, width, depth) (trench + berms, rounded ends), crater(radius, depth, rim).
```
Engine (vendor/implicitjs scene): `scene.textures2d = { name: { data | file | url, size: [nx, nz], format: 'r16f'|'r32f'|'rgba8',
filter: 'linear'|'nearest', wrap: 'clamp'|'repeat' } }` -> `uniform highp sampler2D name; uniform float nameReady;` + `#define ENGINE_TEX2D 1`.
`sr.setTexture(name, fullArray, { rows })`: per-row texture.addUpdateRange (three r186), whole image when > 1/4 of the rows;
uploads are eager (renderer.initTexture); any update restarts accumulation and marks the frame as moving. `sr.textures2d` = ready flags.
Measured (SwiftShader, 512x512 R16F, incl. gl.finish): 40-row band 0.04 ms, all rows 0.2 ms, terrain.upload incl. float->half of the
dirty rows ~0.3 ms; no implicit sync when updating right after a queued draw (0.1-0.2 ms).
Stamp authors: keep slopes <= maxSlope (measureSlope()); a hard min/max against a base-relative target cuts cliffs into raised
ground (the 512-grid shows them as texel staircases) — blend with a smooth radial weight like the example kernels.

## 7. Timeline / cameras / live controls — engine/host/raylab.js + engine/motion/timeline.js (C; B provides the sim)
- Deterministic replay: `createSimCache({ create: (seed, params) => sim, dt: 1/120, keyEvery: 0.5 })` -> `cache.at(t, seed, params)` returns the
  sim advanced to t (restores the nearest keyframe <= t, steps forward with fixed dt; params/seed change clears the cache). The sim contract
  (B, engine/motion/sim.js): `createSim(seed, params)` with `step(dt)`, `snapshot()`, `restore(s)`, `state` (plain object), `t`.
  Live play, scrub and offline video frames all call the same `cache.at(t)`, so frame k of a video equals the live frame at t = k/fps.
- Model hook (exists): `onFrame(ctx)`, ctx = { t, dt, params, sr, shot, setUniform, view } -> the model calls cache.at(ctx.t, ...), writes world /
  terrain state, world.upload(sr), terrain.upload(sr).
- Camera rigs on views: `views.follow = { group, rig: 'follow', camera: (t, ctx) => ({ pos, target, fov }) }` — raylab calls view.camera(t, ctx)
  every frame (live and shot); ctx.state = whatever onFrame returned (e.g. the sim state), so a follow camera can track the target.
  Built-in helper `followCam({ of: (state) => ({ pos, dir }), back, up, lead, smooth })` (critically damped, deterministic in t:
  re-derived from the sim at t, no frame-to-frame state) and `wideCam`. Free orbit (drag) temporarily overrides the rig; CAMERA AUTO returns to it.
- Live controls: model params (e.g. targetSpeed, wormSpeed, aggression, seed) appear in the PARAMS panel (panel: [...] in preview.js);
  a change re-simulates from 0 via the cache.
