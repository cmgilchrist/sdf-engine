# SDF Engine

A GPU signed-distance-field engine for the browser. Everything on screen is sphere-traced from distance
functions in a fragment shader: no triangle meshes in the rendering path. On top of the renderer sit
reusable systems for moving characters and machines: a world of bounded objects over a heightfield
terrain, locomotion, additive deformation layers, animation blending, a seedable behaviour sim and a
deterministic timeline, plus a kinematics format (URDF with a JSON mirror) and a STEP-to-SDF converter.

![Sandworm turntable](engine/examples/sandworm/shots/turntable.png)

| Breathing | Swallow | Chase |
|---|---|---|
| [breathing.mp4](engine/examples/sandworm/media/breathing.mp4) | [swallow.mp4](engine/examples/sandworm/media/swallow.mp4) | [chase.mp4](engine/examples/chase/media/chase.mp4) |
| ![](engine/examples/sandworm/shots/breathing.png) | ![](engine/examples/sandworm/shots/swallow.png) | ![](engine/examples/chase/sheets/director.png) |

More: [turntable-build.mp4](engine/examples/sandworm/media/turntable-build.mp4),
[length-surfacing.mp4](engine/examples/sandworm/media/length-surfacing.mp4),
[surfacing.mp4](engine/examples/sandworm/media/surfacing.mp4), render sheets in
`engine/examples/*/sheets/`.

## What is in the repository

```
engine/                    browser engine (plain ES modules, no bundler)
  vendor/implicitjs/       renderer: sphere tracer, presets, accumulation, adaptive resolution (implicit.js fork)
  preview/raylab.js        host page: cameras, timeline, params panel, shot mode for headless renders
  src/                     the systems
    sdfkit.glsl.js         math kit: primitives, operators, bounds, deformers, patterns, spline tubes, surface placement
    sdf.js                 the same primitives and operators in JS (CPU evaluation)
    world.js, world.glsl.js        world objects: per-object bounds, per-ray culling, shadow proxies
    worldperf.glsl.js      per-ray terrain march, footprint LOD
    terrain.js, terrain.glsl.js    heightfield terrain: analytic base + R16F displacement, stamps
    loco.js                locomotion: head-history trail, body sampled by arc length
    deform.js              deformation layers: breath, wave, peristalsis, bulge, strike
    anim.js                animation layer stack with weights
    sim.js                 fixed-step seedable sim, steering helpers
    timeline.js            sim cache for live play, scrub and offline frames; camera rigs
  examples/
    primitives/            gallery of exact SDF primitives and operators
    creature/              a generic serpent on locomotion + deformation over terrain
    sandworm/              port of earthtojake's sandworm.gsl + long body, swallow, breathing (see NOTICE)
    chase/                 the worm hunts a fleeing animal: sim, terrain stamps, director camera
    worldbench/            performance bench with run-time A/B toggles
  tools/                   static server, headless shots, video, GPU frame-rate probe
stepsdf/                   STEP assemblies -> SDF library entries + kinematics
  pipeline/                Python converter (OCP / cadquery-ocp, numpy, open3d)
  viewer/                  WebGL2 raymarched viewer with per-link transforms and joint sliders
  library/arm, library/mini-machine    synthetic example entries (no CAD source)
docs/                      ARCHITECTURE, KINEMATICS, PERFORMANCE, ENGINE-SYSTEMS, WORLD-API, STEPSDF-FORMAT
```

## Architecture in one picture

```
 sim (sim.js, behaviour)  ->  timeline cache (timeline.js)  ->  frame at t (live, scrub, video)
          |                                                         |
 locomotion trail (loco.js) -> deformation layers (deform.js, anim.js) -> spline pack (sdfkit)
          |                                                         |
 world objects + terrain (world.js, terrain.js) -> uniforms -> one GLSL map(p) -> sphere tracer (implicitjs scene)
                                                                    |
                    perf layer: bounds, per-ray culling, LOD, proxies, bakes, accumulation, adaptive resolution
```

A scene is an `implicit.js/0.1.0` module with params, animations, bounds, a `scene` block and a GLSL string that
defines `vec2 map(vec3 p)` (distance in metres, material id) and `material()`. Systems contribute GLSL chunks and
uniforms; `onFrame(ctx)` updates the world each frame from a pure function of time. See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quick start

```sh
cd engine
npm install
npm start                      # http://localhost:5178/ ; opens the browser
# examples: /examples/sandworm/preview.html  /examples/chase/preview.html
#           /examples/creature/preview.html  /examples/primitives/preview.html  /examples/worldbench/preview.html
node tools/shoot.mjs creature  # headless stills (SwiftShader) from tools/shots.json
node tools/video.mjs examples/sandworm --view turntable-build --seconds 12
```

The kinematics viewer:

```sh
cd stepsdf/viewer
node tools/serve.mjs --open    # http://localhost:5190/?model=arm  (three.js is vendored; npm install optional)
python3 tools/make-arm-entry.py   # regenerate library/arm (python3 + numpy)
```

URL options: `?view=`, `?quality=draft|high|ultra`, any model param (`?breathe=1`), shot mode
`?shot=<view>&t=&w=&h=&spp=`. Use a WebGL2 browser on a discrete GPU; on Windows laptops the server's
`--open` starts Chrome with ANGLE on Vulkan and the high-performance GPU.

## Performance

Measured on an **NVIDIA RTX PRO 4000 Blackwell Laptop GPU**, Chrome + ANGLE Vulkan, 1920x1080
(full tables and method in [docs/PERFORMANCE.md](docs/PERFORMANCE.md)):

| scene | preset | phase | before | after |
|---|---|---|---|---|
| Sandworm turntable | Ultra (path traced) | still | 0.1 fps (8.3 s per frame) | **87.5 fps** |
| Sandworm turntable | High | orbit + animation | 133 fps* | **159 fps** |
| Sandworm maw close-up | High | orbit | 168 GPU ms | **42 GPU ms** full res |
| Sculpture in world bench | High | orbit + animation | 14 fps | **74.7 fps** |
| Chase wide camera | High | orbit | 64 fps at 1344x756 | **115 fps** at full 1920x1080 |

\* the "before" probe counted animation ticks, so it reads high; GPU ms is the reliable comparison.

## Kinematics

Machines and characters are rigid links joined by revolute, continuous or prismatic joints
(`kinematics.json` mirrors `kinematics.urdf`). The renderer takes one 4x4 transform per link and evaluates each
link's SDF in its own frame, so moving a joint never rebuilds geometry. API: `setAxis`, `setAxes`,
`linkTransforms()`, `setRootTransform(M)`, `poseAt(t)` / `setTime(t)`. See [docs/KINEMATICS.md](docs/KINEMATICS.md).

![Arm joint limits](stepsdf/library/arm/previews/limits.png)

## License

MIT, Copyright (c) 2026 Colin M. Gilchrist. See [LICENSE](LICENSE). Third-party work, including the sandworm model
by earthtojake (MIT) that the sandworm example ports, is credited in [NOTICE](NOTICE).
