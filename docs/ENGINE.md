# Engine module map

The engine is a set of plain ES modules under `engine/`, with no build step and relative imports only. Everything on
screen is sphere-traced from signed distance fields on the GPU. Nothing is ever triangulated. Each module has one
public entry point, `index.js`. The examples use only those entry points, so any example is a working template for
a new scene.

```
engine/
  core/         SDF math kit: GLSL chunks + JS mirror           index.js
  scene/        world layer, scene graph, bounds tree, bakes     index.js, bake/index.js
  render/       renderer, shader variants, presets, textures     index.js
  materials/    palettes, Mat/Env, BRDF, sky/fog, tone mapping   index.js
  terrain/      heightfield terrain + displacement stamps        index.js
  motion/       sim, locomotion, deformation, anim layers, time  index.js
  kinematics/   URDF / JSON chains, forward kinematics           index.js
  stepsdf/      STEP-to-SDF runtime (converted libraries)        index.js
  host/         viewer shell (raylab): UI, camera, HUD, shots    index.js
  tools/        serve, shoot, video, gpu-probe, gate
  examples/     sandworm, chase, wormkit, creature, primitives, worldbench
  vendor/implicitjs/   upstream implicit.js (MIT): GLSL library, parameters, animation
stepsdf/        STEP converter pipeline (Python) and the STEP viewer app
```

Dependency direction (an arrow means "imports"):

```
examples ──> host ──> render ──> materials
    │                   │
    ├──> scene ─────────┤──> core
    ├──> terrain        └──> vendor/implicitjs
    ├──> motion
    └──> core
stepsdf ──> kinematics
```

`core`, `motion`, `terrain`, `scene` and `kinematics` have no DOM and no three.js dependency. They run the same
in the browser, in a Web Worker and in node, which is what tests and offline video rely on.

## core: SDF math kit

GLSL chunks with the `kit_` prefix, plus a JS mirror of the same formulas for CPU evaluation (tests, picking,
bounds fitting). Chunk order: `SDFKIT_CORE` → `SDFKIT_BOUNDS` → `SDFKIT_DEFORM` → `SDFKIT_PATTERN` →
`SDFKIT_SPLINE`; `SDFKIT_GLSL` is all five.

| export | what |
|---|---|
| `SDFKIT_*`, `SDFKIT_GLSL` | primitives, smooth ops with material ids, bounds and ray intervals, deformers with Lipschitz factors, repetition patterns, spline tubes |
| `kitSplinePack`, `kitSplineGLSL` | CPU packing of a Catmull-Rom spine (control points, rotation-minimising frames, arc-length table) |
| `NOISE_GLSL` | `lab_hash`, `lab_noise`, `lab_fbm` |
| `KIT_REPEAT_GLSL` | domain repetition with footprint LOD (neighbour cells only when needed) |
| `KIT_LIPSCHITZ_GLSL` | Lipschitz-tracked fields `vec2(f, L)`: the ops carry the bound, and `kit_Ldist` returns the safe step |
| `sdf`, `field` | JS mirror (primitives, operators, noise, tracked ops, `measureLipschitz`) |

Details: [engine/core/README.md](../engine/core/README.md).

## scene: world, scene graph, bounds tree, bakes

| export | what |
|---|---|
| `createWorld({ maxObjects, terrain, objects, sceneRay })` | N moving SDF objects in a world frame over an optional terrain, raymarched as one field: bound-sphere early-out, per-ray culling, shadow proxies. `set / upload / extendScene`, `glslHead`, `glsl`. Only changed arrays are uploaded. |
| `quat` | quaternions `[x, y, z, w]` |
| `createSceneGraph()` | transform hierarchy with local bounds → world AABB/sphere, a refitted bounds tree, dirty-range packing |
| `createBvh`, `buildBVH`, `bvhGlsl` | binned-SAH BVH (2 texels per node), CPU raycast, GPU traversal from a uniform or a texture |
| `bake/` | baked static distance fields (R16F 3D textures) with conservative sampling: `bakedFieldGLSL`, `bakedTextureEntry`, half floats. Node baker: `bake/bake.node.mjs` |

Details: [engine/scene/README.md](../engine/scene/README.md), [WORLD-API.md](WORLD-API.md).

## render: the renderer

`createSceneRenderer(THREE, webglRenderer, model, opts)` (alias `createRenderer`) takes an `implicit.js/0.1.0`
scene model with a `scene` block and returns `sr`. While nothing changes it accumulates jittered samples. While
moving it draws one sample per pixel at an adaptive internal scale, resolved through TAA. `renderShot({ spp, seed,
quality })` renders fixed-spp offline frames.

- Quality presets are data (`QUALITY_PRESETS`: draft / high / ultra, where ultra is the path tracer). Each preset
  is one shader variant with `#define`s, from a program cache. Compiles use `KHR_parallel_shader_compile` when
  available.
- Pipeline chunks live in `render/shaders/` (prelude, march, ao, shadow, shading, hybrid, pathtrace, main, taa,
  display).
- `createSceneTextures` holds the baked 3D fields and the 2D data textures. Uploads cover dirty rows and columns
  only.
- `gpu.js` covers GPU detection and timer queries. `opts.passTimers` (host: `?passms=1`) exposes per-pass GPU ms
  as `sr.passMs` / `window.__labPassMs`.
- `WORLDPERF_HELPERS`, `worldPerfGlsl()` give a per-ray terrain march and footprint LOD for world scenes.
- Nothing is uploaded per frame unless it changed (uniform dirty checks, dirty texture ranges).

Scene-model format and GLSL contract: [engine/render/README.md](../engine/render/README.md).

## materials

`definePalette(map)` / `paletteGlsl()` / `BASE_COLORS` (sRGB references → linear), `MATERIAL_GLSL` (Mat / Env
structs, default environment, GGX BRDF, sky, fog), `DEFAULT_ENV`, `TONEMAP_GLSL` (ACES fitted, Khronos PBR
Neutral). Scene-specific colours belong to the scene. For example, `examples/sandworm/palette.js` adds the
sandworm tones to `BASE_COLORS`.

## terrain

`createTerrain({ name, size, extent, base, ... })` is an analytic base (dunes, hills) plus an R16F displacement
grid. Stamps (`mound`, `furrow`, `crater`, `splash`, or a custom kernel) write into the grid, and only the changed
rows and column spans are re-uploaded. `terrainGlsl` emits `terrainSDF` with a slope bound, so the per-ray march
never steps through a crest. The dunes base takes `ripples: 'curved'` (two phase-warped wavelengths, weaker on steep faces) besides the default straight ripples.

## motion

| export | what |
|---|---|
| `createRng`, `mulberry32` | seedable PRNG with snapshot-able state |
| `createSim(seed, params, { init, step })` | deterministic fixed-step sim with `snapshot / restore` |
| `steerSeek / steerFlee / steerArrive`, `integrateHeading`, `approach` | steering |
| `createTrail`, `spineHeight`, `headingDir` | locomotion: head-history trail followed by arc length (no foot sliding), plus a depth channel |
| `applyDeform`, `breath*`, `DEFORM_BREATHE_GLSL`, `createBulgeChain` | additive deformation channels on the path frame: breathing (driven by an exertion signal), wave, peristalsis, bulge, strike (`profile: 'quintic'` rears from `from` to a flat lip) |
| `createLayerStack`, `breathLayer`, `ingestLayer` | animation layer stack with weights. `ingestLayer` is the generic "ingest + travelling bulge" |
| `createSimCache`, `createTimeline` | keyframe snapshot cache (scrub costs at most `keyEvery` steps), play / pause / scrub clock |
| `followTracker`, `followCam`, `wideCam` | camera rigs that read the sim frame (`of()` may return a world `look` point) |
| `createSimHost` | the same sim in a Web Worker (`sim.worker.js`), with a local fallback. `host.at(t, seed, params)` |
| `hashValue` | deterministic snapshot fingerprints (determinism tests) |

Determinism test: `node engine/motion/test/determinism.mjs`. It checks that a fresh run, a scrub, a node worker
and host playback all give the same state.

## kinematics

`parseURDF`, `chainFromURDF`, `chainFromJSON`, `KinematicChain`, `loadKinematics(base)`, `mat4`. Per-link world
matrices are packed into one persistent Float32Array and recomputed only when a joint or the root changes. Joint
limits and wrap are supported. Format: [KINEMATICS.md](KINEMATICS.md).

## stepsdf

`StepSdfScene` loads converted STEP libraries (primitive lists + grid SDF textures). It also handles instancing,
per-part bounds (`partBounds()` for a scene bounds tree) and kinematic links from `engine/kinematics`.
`urlSource`, `filesLibrary` (a user-picked folder) and `fetchIndex` are the library sources. No model data ships
in the engine: the viewer loads it from a folder the user supplies. Format: [STEPSDF-FORMAT.md](STEPSDF-FORMAT.md).

## host: raylab

`createRayLab({ title, model, views, timeline, panel, demos, onFrame })` is the viewer shell. It provides an
AUTO/FREE orbit camera, the params panel, quality presets, a timeline, the HUD and the adaptive-resolution
display. URL options: `?view=`, `?quality=draft|high|ultra`, any model param (`?breathe=1`), `?taa=0`,
`?passms=1`.

**Shot contract** (used by every tool): `?shot=<view>&t=<s>&spp=<n>&w=&h=` renders one fixed-spp frame with seed
`round(t*60)`, then sets `window.__labInfo` and `window.__labReady = true`. `window.__rayLab.sr` is the live
renderer.

## Examples

Each example is `preview.html` + `preview.js` (a `createRayLab` call), `views.js` (cameras) and a model module.

| example | model | shows |
|---|---|---|
| `primitives/` | `sdf.implicit.js` | gallery of exact primitives, operators, smooth blends, repetition (core) |
| `creature/` | `creature.model.js` | serpent on locomotion + deformation over terrain (motion, terrain, scene world) |
| `sandworm/` | `sandworm.implicit.js` (+ `breathe.js`, `swallow.js`, `longworm.js`, `perf.js`, `bake.js`, `palette.js`) | port of earthtojake's sandworm.gsl, plus a long body, an elastic swallow, breathing, LOD and a baked base (see NOTICE) |
| `chase/` | `chase.implicit.js`, `chase-sim.js` + `chase.sim.js` (sim host definition), `layers.js`, `prey.glsl.js`, `views.js`, `media/chase.mp4` | the worm hunts a fleeing animal over curved-ripple dunes: seedable sim on the Web Worker sim host, terrain stamps, anim layer stack, follow / wide / director cameras; the worm is the detailed worm kit |
| `wormkit/` | `wormkit.js`, `wormkit.glsl.js`, `wormkit.maw.glsl.js` (+ `README.md`) | reusable character kit (creature-specific, so not in core): one spline spine carrying ring strata, thousands of shingled plates and a maw with tooth and needle rings, all by domain repetition with footprint LOD and per-ray segment culling. Pages: `preview.html` (bench), `mawtest/` (the maw alone), `live/` (the chase in its follow rig over `?t0=&t1=`, for `tools/gpu-probe.mjs`) |
| `worldbench/` | `worldbench.model.js` | world-layer performance bench with run-time A/B toggles (`wperf`, `wlod`, `wshadow`) |

## Tools (`engine/tools`)

| tool | what |
|---|---|
| `serve.mjs [port] [--open]` | zero-dependency static server. On Windows, `--open` starts Chrome on the discrete GPU with ANGLE Vulkan |
| `shoot.mjs [filter]` | headless fixed-spp stills from `tools/shots.json` (SwiftShader) |
| `video.mjs <example> --view --seconds` | offline video from shot-mode frames |
| `gpu-probe.mjs [page] [seconds]` | real-GPU fps, GPU ms and per-pass ms per preset (still, orbit, orbit + animation) |
| `gpu-id.mjs` | prints the GPU the browser uses |
| `gate.mjs` | parity + frame-time gate of one engine tree against another (see below) |

### Parity gate

`node tools/gate.mjs --base <other engine dir> [filter]` renders each scene in `tools/gate-scenes.json` from both
trees at the same view, t, spp and seed. It prints mean |d| (0..255), the percentage of pixels with any channel
off by more than 16, and the ms per sample of each tree. A scene passes at mean |d| ≤ 0.5 and px>16 ≤ 0.05 %.
Frame time is reported and warns above 1.10× (use `--strict-time` to fail on it). Measure fps on a real GPU with
`gpu-probe.mjs`: software rendering is too noisy for timing.
