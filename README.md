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
engine/                    browser engine: plain ES modules, relative imports, no bundler; one index.js per module
  core/                    SDF math kit: GLSL primitives, operators, smooth ops, bounds, deformers, repetition with LOD,
                           noise, Lipschitz-tracked ops, spline tubes; the same formulas in JS for CPU evaluation
  scene/                   world layer (bounded objects, per-ray culling, shadow proxies), scene graph, BVH bounds tree,
                           bake/ (baked R16F 3D distance textures)
  render/                  renderer: over-relaxed sphere tracing, draft/high presets, ultra path tracer, accumulation,
                           TAA, adaptive resolution, shader variants per preset, per-pass GPU timers
  materials/               palettes, Mat/Env, BRDF, sky and fog, tone mapping
  terrain/                 heightfield terrain: analytic base + R16F displacement, stamps, dirty-region uploads
  motion/                  seedable fixed-step sim, steering, locomotion, deformation channels, anim layer stack,
                           timeline cache and camera rigs, Web Worker sim host
  kinematics/              URDF + JSON chains, forward kinematics, packed per-link matrices
  stepsdf/                 runtime for converted STEP libraries (instancing, part bounds, kinematic links)
  host/                    raylab viewer shell: cameras, params panel, timeline, HUD, shot mode for headless renders
  tools/                   static server, headless shots, video, GPU probe, parity gate
  examples/
    primitives/            gallery of exact SDF primitives and operators
    creature/              a generic serpent on locomotion + deformation over terrain
    sandworm/              port of earthtojake's sandworm.gsl + long body, swallow, breathing (see NOTICE)
    chase/                 the worm hunts a fleeing animal: sim, terrain stamps, anim layers, director camera
    worldbench/            performance bench with run-time A/B toggles
  vendor/implicitjs/       upstream implicit.js (MIT): GLSL library, parameters, animation
stepsdf/                   STEP assemblies -> SDF library entries + kinematics
  pipeline/                Python converter (OCP / cadquery-ocp, numpy, open3d)
  viewer/                  WebGL2 raymarched viewer with per-link transforms and joint sliders
  library/arm, library/mini-machine    synthetic example entries (no CAD source)
docs/                      ENGINE (module map), ARCHITECTURE, ENGINE-SYSTEMS, WORLD-API, KINEMATICS, PERFORMANCE, STEPSDF-FORMAT
```

The module map with each module's public API is in [docs/ENGINE.md](docs/ENGINE.md).

## Architecture in one picture

```
 sim + behaviour (motion)  ->  timeline cache (motion)  ->  frame at t (live, scrub, video; sim optionally in a Worker)
          |                                                         |
 locomotion trail (motion) -> deformation channels + anim layers (motion) -> spline pack (core)
          |                                                         |
 world objects + terrain (scene, terrain) -> uniforms -> one GLSL map(p) -> sphere tracer (render) -> host (raylab)
                                                                    |
     perf: bounds, BVH, per-ray culling, footprint LOD, proxies, bakes, accumulation, TAA, adaptive resolution
```

A scene is an `implicit.js/0.1.0` module with params, animations, bounds, a `scene` block and a GLSL string that
defines `vec2 map(vec3 p)` (distance in metres, material id) and `material()`. Modules contribute GLSL chunks and
uniforms; `onFrame(ctx)` updates the world each frame from a pure function of time. See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [engine/render/README.md](engine/render/README.md).

## Quick start

```sh
cd engine
npm install
npm start                      # http://localhost:5178/ ; opens the browser
# examples: /examples/sandworm/preview.html  /examples/chase/preview.html
#           /examples/creature/preview.html  /examples/primitives/preview.html  /examples/worldbench/preview.html
node tools/shoot.mjs creature  # headless stills (SwiftShader) from tools/shots.json
node tools/video.mjs examples/sandworm --view turntable-build --seconds 12
node tools/gpu-probe.mjs /examples/sandworm/preview.html   # fps, GPU ms and per-pass ms per preset (real GPU)
node tools/gate.mjs --base ../../older-checkout/engine     # pixel parity + frame time vs another engine tree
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

## Haas machine models

Four converted Haas machines ship as library entries in the STEP-SDF viewer: the UMC-750 5-axis mill
(`umc750`), the VF-5/40SS with TR210 trunnion (`vf5tr`), the ST-20Y lathe (`st20y`) and the HRT160
rotary table (`hrt160`). Each folder under `stepsdf/library/<id>/` holds the converted SDF data, the joint manifest
(`manifest.json`, `kinematics.json`, `kinematics.urdf`) and previews, and loads with `?model=<id>` (for example
`http://localhost:5190/?model=umc750`).

Each machine folder holds only the SDF model and links to the originals: `stepsdf/library/<id>/source/SOURCE.md` lists
each original STEP file and layout drawing PDF with what it is, its size, its SHA-256 and its exact download URL on the
Haas Automation website (haascnc.com), plus the matching haascnc.com product page. The originals are by Haas Automation,
Inc., are publicly downloadable from haascnc.com, and are not included in this repository. The code and these SDF models
are under the MIT license below. Haas Automation, Inc. owns the original CAD, drawings and trademarks. This project is
not affiliated with or endorsed by Haas Automation, Inc.

## License

MIT, Copyright (c) 2026 Colin M. Gilchrist. See [LICENSE](LICENSE). Third-party work, including the sandworm model
by earthtojake (MIT) that the sandworm example ports, is credited in [NOTICE](NOTICE). The Haas SDF models under
`stepsdf/library/{umc750,vf5tr,st20y,hrt160}` are covered by the same MIT license; see "Haas machine models" above.
