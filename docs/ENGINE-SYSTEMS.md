# Engine systems reference

Every component is GPU SDF raymarching (engine/render + engine/host/raylab.js); nothing is triangulated. Each section: what it
does, the file, the API, and how another asset reuses it.

## Performance: bounds, culling, LOD, proxies, bakes

**Per-object bounds and per-ray culling** (engine/scene/world.glsl.js, worldSkip / worldSceneRay). Every world object has a bound sphere (local
centre + radius, moved with the object by `world.set(id, { pos, quat, scale, bound })`). Outside it, worldMap uses the sphere distance
instead of the object. Once per ray, the engine hook `sceneRay()` intersects the ray with every sphere, so a ray that misses an object never
evaluates it, and a ray heading for one jumps straight to its entry. This per-ray test is finer than screen tiles and follows moving
objects with no extra pass. Reuse: give each object a tight bound and update it with its pose, padded by any deformation (swell, wave).

**Per-ray terrain march** (engine/render/worldperf.glsl.js, `worldPerfGlsl({ terrain: true })`). For primary and bounce rays, the heightfield is
marched alone, once per ray, inside `sceneRay()`. Each step is one height fetch, with no objects and no engine-loop overhead, and the step
is bounded by the terrain's slope, so it never passes a crossing. worldMap's terrain term on that ray is then the distance along the ray to
the hit, divided by the engine's over-relaxation so a relaxed step never passes a crest. The exact `terrainSDF()` is used within a few
pixels of the hit and for normals, AO taps and shadow rays (a per-ray march on shadow rays cost more than it saved on the NVIDIA RTX PRO 4000 Blackwell Laptop GPU: low sun
angles over steep stamps). Reuse: put `WORLDPERF_HELPERS` before the object functions and `worldPerfGlsl()` after them,
before `world.glsl`. It defines the engine hook itself and calls `worldSceneRay`.

**Footprint LOD** (engine/render/worldperf.glsl.js). `worldFootprint(WORLD_OBJ_<id>)` gives metres per pixel in the object's local frame (it
follows the camera distance and the object's scale). `worldFade(i, a, b, shadowDrop)` fades a detail term from 1 to 0 as the footprint
passes a..b, smoothly, so detail never pops. It is 0 on shadow and AO rays when `shadowDrop` is set. Reuse: multiply sub-pixel relief by
it and skip the noise call when it is 0. The sandworm uses the same scheme (examples/sandworm/perf.js: fades, a mid-level hide bound, needle-layer
culling, a fast whole-worm lower bound).

**Shadow and AO proxies**. A world object can declare `shadowFn` (a smooth, cheap local SDF: `wpCapsule`, `wpEllipsoid`, a tube
without relief). The model defines `float mapShadow(vec3 p) { return worldMapShadow(p); }` and `bool mapShadowOn()`. The engine then uses
the proxy on shadow and AO rays beyond `scene.shadowProxyStart` metres from their origin (nearer, it uses map(), so surfaces never
self-shadow). A single-model asset can instead switch inside map() on the ray kind stored by `sceneRay()`, as the sandworm does; that
keeps one copy of the scene in the shader.

**Baked static parts** (examples/sandworm/bake.js pattern; engine `scene.textures3d`). Static geometry such as a plinth or rock groups is baked
into an R16F 3D distance texture. It is sampled trilinearly and kept conservative (the measured overestimate is subtracted), the exact
field is used near the surface, and it stays valid in a moving world because objects sample in their local frame. Reuse: copy bake.js,
point it at your static lines, and add `scene.textures3d`.

**Measuring**. `engine/examples/worldbench/` is a chase-like bench (dunes with stamps, a moving relief worm, a running target) with run-time
toggles `?wperf=0|1&wlod=0|1&wshadow=0|1`. Probe it with tools/gpu-probe.mjs (on a discrete GPU, pass ANGLE=vulkan). Numbers: docs/PERFORMANCE.md.

## Renderer, world, terrain, timeline (systems 1, 4, 7)

**Renderer** (engine/render: shader.js, renderer.js, shaders/). GPU sphere tracer for implicit.js scene models. One `map()` call site per program, so big SDFs compile. Presets draft / high / ultra, progressive accumulation when still, adaptive resolution while moving. Model hooks: `mapShadow(p)`, `sceneRay(...)`, `scene.textures2d` / `scene.textures3d`, `scene.uniforms` + `sr.setUniform`. The engine emits the uniform declarations; a model that also writes `uniform` lines for the same names will not compile.

**Host** (engine/host/raylab.js). `createRayLab({ title, model, views, panel, onFrame })`. Shot mode is `?shot=<view>&t=&w=&h=&spp=&quality=`. A view may set `camera(t, ctx)` and `duration`. `onFrame`'s return value is `ctx.frame` for the rig.

**World** (engine/scene/world.js, engine/scene/world.glsl.js). `createWorld({ maxObjects, terrain, objects: [{ id, fn, shadowFn, bound }], sceneRay })`. Each object is a GLSL function in its local frame. `world.set(id, { pos, quat, scale, bound, visible })`, then `world.upload(sr)`. `vec2 map(vec3 p) { return worldMapV(p); }` and, when every object has a `shadowFn`, `float mapShadow(vec3 p) { return worldMapShadow(p); }`. Quaternions are `[x, y, z, w]`; `quat.lookRotation(fwd, up)` maps local +Z to `fwd`. Give each object a cheap `shadowFn` and a tight bound padded by swell and wave. `scale` must be > 0; hide with `visible: false`.

**Terrain** (engine/terrain/terrain.js, engine/terrain/terrain.glsl.js). `createTerrain({ name, size, extent, base, maxSlope })`. Height is an analytic base plus an R16F displacement. `add(x, z, radius, fn)`, `stamp(x, z, kernel)`, `decay(k, dt)`, `heightAt`, `upload`. Kernels: `mound(radius, height)` (`.dh` is the travelling bump: `add` of `-dh` at the old centre and `+dh` at the new one), `furrow(dirX, dirZ, width, depth)`, `crater(radius, depth, rim)`. Keep the measured slope under `maxSlope` or the march oversteps. `decay` relaxes displacement back toward the base and leaves the dunes.

**Timeline** (engine/motion/timeline.js). `createSimCache({ create, dt, keyEvery, trackers })`. `cache.at(t, seed, params)` is the frame for live play, scrub and offline video. `params` is plain JSON (no functions, no terrain). `followTracker` / `followCam` and `wideCam` are the rigs. The sim contract is `step(dt)`, `snapshot()`, `restore(s)`, `state`, `t`.

## Locomotion (system 2) — engine/motion/loco.js

The head moves. The body is that path, sampled by arc length, so the skin does not slide along the ground. Each sample stores `x, z, depth, heading`. Depth is 0 on the surface and 1 buried, and it stays with the sample, so a dive or a breach is carried by the segments that were there when the head passed. `y` is not stored. `spineHeight(ground, depth, arch)` drapes the centreline: belly in the sand, buried under it, and an arch on the way between. Pose (wave, strike, swell) is not written into the trail.

```js
const trail = createTrail({ spacing: 0.18, keep: bodyLength + 6 });
trail.prefill({ x, z, heading, depth: 1, length: bodyLength });
trail.move(x, z, depth, heading);                 // once per sim step
const pts = trail.polyline(18, bodyLength);      // tail -> head, each with .arc in 0..1
```

`headingDir(heading)` is the horizontal forward, heading 0 = +X. Another asset reuses the trail for any spline body (a vehicle rut, a snake, a root).

## Deformation channel (system 3) — engine/motion/deform.js

Layers sum on the path frame. None of them replaces the path. `applyDeform(points, ctx)` reads `{ x, y, z, r, arc }` from tail to head and adds:

- `breathe: { breaths, weight, depth }` — radius swell, tail to head
- `wave: { amp, k, phase }` — lateral offset, horizontal, normal to the tangent
- `peristalsis: { amp, k, phase }` — a small travelling radius wave
- `bulge: { nodes }` — swallow, from `createBulgeChain` (metres of radius along the spine). `bulge: { center, width, amp }` is the gaussian used when there is no chain
- `strike: { lift, dir, lunge }` — the front rears up; `lunge` is the forward fraction (default 0.08)

**Breathing is one layer, shared with the sandworm.** The formulas are `breathShape`, `breathSwell01`, `breathPlate`, `breathMaw`, `breathRim01`, `breathNeedle01`, `breathPad01`, and the same GLSL in `DEFORM_BREATHE_GLSL` (`df_br_*`). Weight, rate and depth are the inputs. Depth is a fraction of the local radius (the sandworm slider is 0..0.1). `breaths` is the integrated phase, so a changing rate does not pop. A constant rate is `breathClock(time, rate) = rate/60 * time` (`df_br_clock`).

What one breath does, tail to head, lag 0.30 breaths: the radius swells, the plates part (`breathPlate = 1 + 3 * swell`), the needles flex a little later (lag 0.10 at the rim, 0.22 on the deepest layer), the rim and the maw pulse. Bounds are padded by `breathPad01(weight, depth)` times the radius, the largest growth, not the instantaneous one.

The sandworm's Breathe toggle is this layer at idle. `examples/sandworm/breathe.js` keeps the old hook names (`br_swell`, `br_skin`, `br_globals`) and calls `df_br_*`. The hooks still sit behind `breathe > 0`, and `gLong` still zeroes the body swell, so the verified port at breathe 0 is unchanged. At breathe 1 the swell, plate gap, rim, maw and needle flex match the previous idle formulas. The preview sliders are the layer's rate and depth.

Chase bakes the swell into the spline radii on the CPU (so the bound matches) and uses `df_br_*` on the GPU only for the plate gap, the needle flex and the rim/maw pulse, so the tube is not swollen twice.

## Behaviour sim (system 5) — engine/motion/sim.js, examples/chase/chase-sim.js

`createSim(seed, params, spec)` is a fixed-step, seedable sim. `spec.init(ctx)` and `spec.step(state, dt, ctx)` with `ctx = { rng, params, vec }`. `snapshot` / `restore` are structured clones, so a scrub returns to the same state. Helpers: `steerSeek`, `steerFlee`, `steerArrive`, `integrateHeading` (rate-limited speed and yaw), `approach` (exponential). `vec.wrap` folds an angle into (-π, π].

`createChaseSim(seed, params, terrain)` is the hunt. `params` is `{ targetSpeed, wormSpeed, aggression }`. Phases, in order: tunnel (travelling mound + furrow), emerge (crater + spray), chase, strike / catch, swallow while still moving, dive (splash, then `decay` so the furrow fades). The stamp log lives in `state.stamps`. Playing forward applies each op once; a rewind `terrain.reset()`s and replays the log, so the heightfield matches `t` without storing the grid. The same object is what `createSimCache` steps, so a video frame equals the live frame at that `t`.

Exertion is a smoothed goal: low in the tunnel, up through the emerge and the chase, 1 at the strike, held through the swallow, then a slow decay to idle after the devour. Breath rate is `9 + 9 * exertion` breaths/min and depth is `0.042 + 0.058 * exertion`. The phase `breaths += rate/60 * dt` is continuous. The sandworm sliders are the same numbers at idle (rate 10, depth 0.04, weight 1).

## Animation layering (system 6) — engine/motion/anim.js

`createLayerStack()` is named layers with weights. Each layer reads `ctx.sim` and writes `ctx.out`. Later layers see earlier writes. `chaseLayers()` is the hunt stack: breathe, wave, peristalsis, strike, swallow. The swallow does not replace locomotion or the breath; it adds a gape and the bulge weight. `stack.setWeight(name, w)` turns a layer down without another code path.

The chase page (`examples/chase/chase.implicit.js`) builds the spine from the trail, runs `chaseLayers`, then `applyDeform`, and uploads the packed spline (`kitSplinePack` from engine/core/sdfkit.glsl.js). The worm, the animal and the spray are world objects, each with a `shadowFn` and a per-frame bound. Plates and needles fade with `worldFade(WORLD_OBJ_worm, ...)`.

## Terrain stamps in the chase

The travelling mound uses `mound(radius, height).dh` (`add` of `-dh` at the old centre, `+dh` at the new one). Furrows and craters are `stamp` digs written in the chase sim: they only lower the ground, and the weight is 0 with a flat derivative on the stamp rim. The stock `furrow` berm lifts whatever is already there, so a furrow across the breach stood one cell up and the march cut the dune into discs.

- While the head is buried, a mound about 4.6 m across travels with it. Its height follows the breath (`breathShape`), so the tunnel pulse is the idle breath in the wide shot. It stays high enough to read on the exhale.
- A furrow is stamped every 0.55 m of travel, behind the head. The floor is flat along most of the stamp so the overlaps do not leave ribs.
- One crater and a spray of sand when the head breaks the surface, and another when it dives. `decay(0.55, dt)` during the dive lets the furrow settle back into the dunes.

The page sets `terHeightSlope` from `terrain.slope` after `world.upload`, so the march uses the measured bound.

## Chase page

`engine/examples/chase/preview.html`. Views `follow`, `wide`, `director` (wide on the tunnel and the dive, follow through the breach and the chase, a close flank on the strike so the animal is in the open mouth, then a profile of the mid-body while the swallow bulge travels). Duration 24 s. Panel: target speed, worm speed, aggression, seed. Credit line: Sandworm model © earthtojake, MIT.
