# Architecture

The engine has five layers. Each one is a plain ES module that contributes GLSL source, uniforms, or both.
Nothing is triangulated: every pixel is the result of sphere tracing one distance field.

```
5  scenes / examples   engine/examples/*                   a model module: params, animations, scene block, GLSL, onFrame
4  behaviour + time    engine/motion (sim, timeline)       seedable fixed-step sims, sim cache, camera rigs, worker host
3  motion              engine/motion (loco, deform, anim)  trails, additive deformation channels, layer stack
2  world               engine/scene, engine/terrain        bounded objects, scene graph, BVH, terrain, culling, LOD, proxies
1  math + renderer     engine/core, engine/render,         SDF kit + JS mirror; sphere tracer, presets, TAA;
                       engine/materials, engine/host       palettes, BRDF, tone mapping; viewer shell
```
Module map and public APIs: [ENGINE.md](ENGINE.md).

## 1. Renderer

`engine/render` is a GPU sphere tracer for implicit.js scene models (a fork of
earthtojake's implicit.js, see its README for the scene format). One `map()` call site per program so very large
fields still compile. Presets **draft / high / ultra** (ultra is a path tracer with bounces and a firefly clamp),
progressive jittered accumulation while still, adaptive resolution while moving.

GLSL contract for a model:
- required `vec2 map(vec3 p)`: (distance in metres, material id)
- required `void material(float id, vec3 p, vec3 n, inout Mat m)` (linear albedo)
- optional `sky`, `environment`, `sceneBounds` (clips primary and shadow rays), `atmosphere`,
  `mapShadow` + `mapShadowOn` (cheap proxy field for shadow and AO rays), `sceneRay` (a per-ray hook)
- `scene.uniforms` declares typed uniforms (`float`, `int`, `vec3`, `vec4` arrays); the engine emits
  the declarations. `scene.textures2d` / `scene.textures3d` load data textures (R16F heightfields, baked fields).

The host (`engine/host/raylab.js`) adds cameras, the timeline scrubber, a parameter panel and **shot mode**
(`?shot=<view>&t=&w=&h=&spp=`), which `tools/shoot.mjs`, `tools/video.mjs` and `tools/gpu-probe.mjs` drive headless.

## 2. SDF math kit (engine/core/sdfkit.glsl.js, engine/core/sdf.js)

All GLSL symbols are prefixed `kit_` so the kit composes with any model.

- **Primitives**: exact sphere, box, round box, capsule, capped cylinder, torus; ellipsoid as a bound
  (Quilez formulas). `engine/core/sdf.js` has the same catalogue in JS for CPU evaluation and tests.
- **Operators with material ids**: `kit_opU` (keep the closer id), `kit_opS` (cut faces take the cutter's id),
  `kit_opI`, smooth union with blended or dominant id (`kit_opSmoothUw` returns the blend weight so attributes
  can be mixed). Smooth min/max are the quadratic form, where k is the maximum inflation.
- **Bounds**: exact AABB, sphere and capsule distances; ray-AABB and ray-sphere slabs; interval helpers for
  `sceneBounds`; `KIT_EARLY_OUT` / `KIT_SKIP` macros. A bound is a lower bound of the true distance, so it can be
  returned instead of the part whenever it exceeds the current best distance.
- **Deformers** (fields that are no longer distances; divide by the documented Lipschitz factor L):
  twist, cheap bend, smooth windows, radial bulge, taper, displacement. The kit gives the L for each.
- **Patterns**: limited repetition along arc length, polar and mirrored repetition with neighbour evaluation.
- **Spline tubes ("skeleton bend")**: centripetal Catmull-Rom spines of up to `KIT_MAX_CTRL` control points
  (xyz + radius), rotation-minimising frames and an arc-length table precomputed on the CPU by
  `kitSplinePack`. `kit_splineClosestB` finds the closest spine point with per-chunk bound culling and returns
  `KitSpine { d, r, s, seg, c, N, B }`; `sp.d - sp.r` is always a valid tube distance (or bound).
- **Surface placement**: `kit_placeOnSurface(uvh, ...)` maps a point to cell-local coordinates on the tube surface
  (u = arc length, v = angle, h = height), so plates, scales, needles or rivets are placed in cells and evaluated
  only in the nearest cells.
- **Material ids**: every operator returns `vec2(d, id)`; fractional ids from smooth unions are resolved in
  `material()`.

The sandworm example also shows **staged construction**: the sculpture is assembled from parts whose
appearance is driven by a `build` parameter (pop-in curves per part), which the turntable-build video plays.

## 3. World and terrain

`createWorld({ maxObjects, terrain, objects })`: each object is a GLSL function in its local frame with a bound
sphere and optionally a cheap `shadowFn`. `world.set(id, { pos, quat, scale, bound, visible })` then
`world.upload(sr)`.
- Outside an object's bound sphere, `worldMap` uses the sphere distance instead of the object.
- `sceneRay()` intersects each ray with every bound once, so a ray that misses an object never evaluates it.
- Shadow and AO rays past `scene.shadowProxyStart` use the proxies.
- Footprint LOD: `worldFootprint` gives metres per pixel in an object's frame; `worldFade(i, a, b)` fades
  sub-pixel detail smoothly, so detail never pops.

Terrain is an analytic base (dunes, hills) plus an R16F displacement grid. Stamps (`mound`, `furrow`,
`crater`, custom kernels) write into it; `decay` relaxes it. The terrain is marched once per ray with a step
bounded by its measured slope (`worldperf.glsl.js`), so the march never steps through a crest.

## 4. Motion: locomotion, deformation, animation layers

- **Locomotion** (`loco.js`): the head moves; the body is the head's path sampled by arc length, so the skin
  never slides along the ground. Samples store x, z, depth and heading; `spineHeight` drapes the spine on
  the ground or buries it.
- **Deformation** (`deform.js`): layers sum on the path frame and never replace it: breathing (radius swell
  travelling tail to head, with matching GLSL for the plate gap and maw), lateral wave, peristalsis, swallow
  bulge (a spring-damper chain), strike. Bounds are padded by the largest growth a layer can produce.
- **Animation layers** (`anim.js`): named layers with weights read the sim state and write additive
  channels; `stack.setWeight(name, w)` blends a behaviour in or out without another code path.

## 5. Behaviour and time

`createSim(seed, params, spec)` is a fixed-step seedable simulation with structured-clone snapshots and steering
helpers. `createSimCache` keeps keyframes of the sim so `cache.at(t, seed, params)` returns the same frame for live
play, scrubbing and offline video. The chase example (`examples/chase/chase-sim.js`) is a full hunt built on it,
including a replayable terrain stamp log so the heightfield always matches t.

## Kinematic machines

`stepsdf/` converts STEP assemblies into SDF library entries and articulates them; see
[KINEMATICS.md](KINEMATICS.md) and [STEPSDF-FORMAT.md](STEPSDF-FORMAT.md).

## Reference

- [ENGINE-SYSTEMS.md](ENGINE-SYSTEMS.md): each system's file, API and reuse notes in detail.
- [WORLD-API.md](WORLD-API.md): world, terrain and timeline API.
- [PERFORMANCE.md](PERFORMANCE.md): measured frame rates.
