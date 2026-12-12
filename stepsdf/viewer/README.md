# STEP-SDF viewer

Standalone WebGL2 viewer for `library/<id>/` entries produced by `pipeline/step2sdf.py`.
Every pixel is GPU-raymarched against signed distance functions: there are **no triangle meshes**
in the rendering path. Units are mm; the viewer world is Y-up.

## How to run

```sh
npm install && npm start        # http://localhost:5190/?model=arm, opens your browser
```

three.js is vendored in `vendor/`, so `npm install` is optional for viewing:

```sh
node tools/serve.mjs [port]     # default 5190 (or PORT env); add --open to launch the browser
```

The server serves `viewer/` at `/`, `../../engine/` at `/engine/` (the renderer lives in
`engine/stepsdf` + `engine/kinematics`) and a library folder at `/library/`: `../library/` (public
samples) by default, or any folder with `--library <dir>` / `STEPSDF_LIBRARY=<dir>` — point it at your
own converted entries instead of copying them here. `/library/index.json` is the file itself if
present, otherwise a generated list of every subdirectory with a `manifest.json` (`_`-prefixed entries
are listed last).

URL parameters: `?model=<id>`, `?lib=<url>` (library root on any server that allows the request, e.g.
`?lib=http://localhost:8000/my-library/`), `?enclosure=1`. **Folder…** (top left) opens a library
folder or a single entry folder from disk; files are read locally, nothing is uploaded.

## Controls

| Input | Action |
| --- | --- |
| Left-drag / one finger | orbit |
| Right-drag / two fingers | pan |
| Wheel / pinch | zoom (toward cursor) |
| Click | pick part (info card); click empty space to dismiss |
| Double-click | set orbit target to the picked point |
| `1`–`5` | views: Iso, Front, Side, Top, Detail |
| `F` | fit model in view (keeps view direction) |
| `A` | auto joint demo (one rotary joint: 90° indexing + spin; X/Y/Z machines: axes in sequence then combined; others: sweep each joint) |
| `S` | screenshot PNG (`<model>-<timestamp>.png`) |
| `H` | hide/show UI |
| `Esc` | dismiss info card |

Joint sliders, numeric inputs and per-joint home buttons are in the right panel. Joints come from
`library/<id>/kinematics.json` when present (else the manifest groups); limits are enforced (clamped,
continuous joints wrap). Quality
(Draft / Balanced / High) and adaptive resolution are in the bottom bar, next to accumulation, render
scale, FPS and model statistics. `window.viewer = { scene, camera, renderer, controls }` is available
for debugging.

## Embedding in another page

`engine/stepsdf/index.js` (re-exported by `src/stepsdf.js`) is a plain ES module that imports `three` as a
bare specifier. It works with any three 0.186.1 import map:

```html
<script type="importmap">{ "imports": { "three": "../node_modules/three/build/three.module.js" } }</script>
```
```js
import { StepSdfScene } from '<engine>/stepsdf/index.js';   // engine/stepsdf + engine/kinematics + engine/scene (BVH), no copies
const scene = await StepSdfScene.load('/library/arm/', { onProgress: (f) => {} });
scene.attach(renderer, camera);   // WebGL2 WebGLRenderer, PerspectiveCamera in mm (near ~1, far ~1e5)
const v = scene.viewPreset('iso-front-left', camera.aspect);
camera.position.copy(v.position); controls.target.copy(v.target);
renderer.setAnimationLoop(() => { controls.update(); scene.render(); });
scene.setAxis('J2', 30);  // joint name, link name, label or group id (limits enforced)
const demo = scene.demo();         // {name, duration, at(t) -> {joint: value}}; scene.setAxes(demo.at(t))
```

The page must also serve the `library/` folder (e.g. map `/library/*` in your server), or pass a source
built from a user-picked folder: `StepSdfScene.load(filesLibrary(input.files).entry(id))`
(`engine/stepsdf/source.js`).
`scene.render()` draws to the default framebuffer; it does not compose with a three.js scene graph.
See `docs/API.md` for the full contract.

## Previews

```sh
node tools/shoot.mjs --model arm [--size 1600x1000] [--frames 32] [--quality high]   # 6 stills
node tools/shoot.mjs --model arm --mp4          # axis.mp4: each joint sweeps its range, camera orbits
node tools/shoot.mjs --model arm --joints-mp4   # joints.mp4: the auto demo (1280x720, 30 fps, ~10 s)
node tools/shoot.mjs --model arm --limits       # limits.png: contact sheet, every joint at lower/upper limit
```

Output goes to `../library/<id>/previews/` (+ `timing.json` with ms/sample). Headless Chrome via
playwright-core, `--use-angle=swiftshader` (no GPU needed, slow). mp4 options: `--mp4-size 1280x720`,
`--mp4-samples 4` (jittered samples accumulated per frame), `--mp4-frames N`, `--fps 30`, `--orbit-deg 50`;
limits: `--limits-size 640x400 --limits-frames 8`. Stills run by default only if no mp4/limits mode is
given (add `--views a,b` to force them).

`node tools/validate-gpu.mjs --model <id>` evaluates the shader SDF on the GPU at ~1000 points per shape
and compares with `pipeline/sdfeval.py` (needs python3 + numpy); exact shapes agree to ~1e-5 mm.

## Rendering notes

- One fullscreen triangle; everything visible is sphere-traced. Per pixel and per link: transform the ray
  into the link frame, traverse that link's BVH (binned SAH over instance boxes, fixed 24-entry stack,
  front to back), march each candidate instance only inside its shape-AABB slab interval, nearest hit wins.
- Exact shapes: EXTRUDE (opExtrusion), REVOLVE (opRevolution, partial sweeps with exact end caps), BOX,
  CYLINDER, union/subtract; prims are culled by a per-prim bounding-box lower bound. 2D profiles: min
  distance over lines/arcs, even-odd sign (arc crossings = chord crossings xor inside the arc segment).
- Grid shapes: brick map + hardware-trilinear R8 3D atlas, conservative empty-cell skipping
  (max(|centerDist| − dist, band − 0.87h)); AO uses a smooth coarse-field lookup instead.
- Shading: GGX + Smith, split-sum env (studio cyc + softboxes), clearcoat lobe, procedural cast-iron /
  paint micro-normals, thin-glass layer, IQ improved soft shadows and 5-tap SDF AO through the same BVH
  query kernel, exact ground plane with contact AO, ACES, sRGB, vignette, grain. High quality adds one
  GGX-sampled traced reflection per sample for mirror metals / clearcoat.
- Robustness: every BVH query (primary, shadow, AO, reflection) goes through one `query()` call site
  so ANGLE/SwiftShader compiles in ~0.5 s; hard caps on steps and node visits; still frames are drawn
  in 512 px tiles so no single GPU submission is long.
- Adaptive: while the camera or joints move, render scale adapts to hold ~30 fps; when still, jittered
  progressive accumulation (12 / 24 / 32 samples for draft / balanced / high) to a clean still.

## Perf notes

SwiftShader (CPU rasterizer, 8 cores, **no GPU**; Chrome 157), per accumulated sample. Expect ±30% noise.

| model | quality | 960x600 | 1280x720 | 1600x1000 |
| --- | --- | --- | --- | --- |
| `mini-machine` (25 inst, 13 shapes) | draft / balanced / high | 3.4 / 4.5 / 5.4 s | | – / 9.9 / – s |

Background (floor/sky) pixels cost ~0.9 µs/px; model pixels ~15–40 µs/px, mostly shading (4-tap normal,
soft-shadow ray, AO taps, high: traced reflection). Shader compile ~0.5 s. A desktop GPU is two to three
orders of magnitude faster: interactive at reduced scale while moving, converging to a clean still in
well under a second. Per-model numbers: `library/<id>/previews/timing.json`.

Debugging: `scene.debugView = 1|2|3|4|5` shows sun shadow, AO, normals, albedo, primary step heat map.

## Known issues

- Grid shapes are only as good as their voxel size: slits narrower than ~2 voxels can't be resolved (the
  key light is gated by AO there so they read dark instead of noisy), and the trilinear surface shows faint
  voxel-scale shading on large grid parts at grazing light.
- Glass is a thin tinted layer (no refraction). Reflections are traced only in High quality.
- Shadow-ray step budgets are capped; a ray that exhausts its budget counts as shadowed (no light leaks,
  but very complex assemblies may show slightly too much shadow in Draft).

## Files

| Path | Purpose |
| --- | --- |
| `index.html`, `src/app.js`, `src/ui.css` | viewer UI shell (model picker, views, axes, picking, stats) |
| `../../engine/stepsdf/` | `StepSdfScene` raymarch renderer (`docs/API.md`), data sources (URL / picked folder), shaders, demos; BVH builder from `../../engine/scene/bvh.js` |
| `../../engine/kinematics/` | URDF + kinematics.json loading, joint chain, limits, forward kinematics, per-link matrix packing |
| `src/stepsdf.js`, `src/shader.js`, `src/bvh.js`, `src/demo.js` | re-export shims of `engine/stepsdf` (old import paths keep working) |
| `tools/serve.mjs` | zero-dependency static server; `export startServer(port)` |
| `tools/shoot.mjs`, `tools/shoot.html`, `tools/shoot-page.js` | headless stills / axis.mp4 / joints.mp4 / limits.png |
| `tools/gate.mjs` | parity + speed gate: two viewer roots, same library folder, pixel diff + ms/sample |
| `tools/validate-gpu.mjs`, `tools/ref-sdf.py` | GPU SDF vs `pipeline/sdfeval.py` check |
| `tools/check-entry.py` | CPU structural + SDF sanity check of a library entry |
| `tools/make-arm-entry.py` | synthetic `library/arm` entry (4-joint arm, exact primitives only) |
| `tools/make-test-entry.py` | synthetic `library/mini-machine` entry (all primitive types, grid knot, 3 joints + kinematics.json) |
| `tools/vendor-three.mjs` | `postinstall`: keeps `vendor/` in sync with `node_modules/three` |
| `vendor/` | three.js 0.186.1 single-file minified ESM bundle + OrbitControls (MIT) |
| `THIRD_PARTY_NOTICES.md` | licenses (three.js, implicit.js, Inigo Quilez) |
