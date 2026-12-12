# REPORT: ReSTIR direct lighting + denoiser (`engine/restir`, demo `engine/examples/manylights`)

Branch `feat/restir` off main 55c1222. New files only; no existing file was edited and there is no hook commit.

## Status in one paragraph

The module is built, runs and is tested on this box (software WebGL only). ReSTIR DI with temporal and spatial reuse,
SDF shadow rays, an SVGF-style denoiser and the engine's TAA render a hall of SDF primitives lit by 266 / 522 / 1034
lights. At an equal ray budget it scores clearly better against the converged reference than plain light sampling
(FLIP 0.130 vs 0.195 on the close view, 0.195 vs 0.260 on the hall view). **Not measured: real GPU frame time.**
Whether High fits 16.6 ms at 1080p on the RTX is unknown until `bench.mjs` runs there; the knobs to tune it are in
place. The comparison is against the module's own converged many-light reference, not the engine's ultra path tracer
(which only knows the sun and a fill light; see "Left out").

## What was built

- **`engine/restir/`** (raw WebGL2 fragment passes on float targets; needs `EXT_color_buffer_float`):
  - light table with power-proportional alias sampling: point, spot, sphere, tube (emissive primitives) and
    directional lights; lights are re-packed per frame, so they can move;
  - G-buffer pass from the scene model's `map()` / `material()` / `environment()` (albedo, roughness, normal, metal,
    spec, hit distance, per-pixel motion, base radiance);
  - RIS over 4 / 8 / 16 candidates per pixel, temporal reuse with motion-vector reprojection, depth / normal
    validation and M-capping; spatial reuse with normal / depth similarity tests; visibility through SDF shadow rays;
  - two documented combination modes: **biased** (1/M, draft and high) and **unbiased** (1/Z contribution count with
    visibility rays, ultra); two soft-shadow modes: analytic cone penumbra (noise-free) and area sampling (exact);
  - denoiser on demodulated diffuse and specular illumination: temporal accumulation with luminance moments and a
    variance-guided history clamp, then 5 a-trous iterations with depth (plane distance), normal and
    variance-normalised luminance edge-stopping;
  - TAA-compatible output: jittered primary rays, colour + hit distance in the engine's accumulation layout, then the
    engine's own TAA resolve and display passes, unchanged;
  - modes `restir`, `plain` (independent light samples, same denoiser: the comparison toggle) and `reference`
    (accumulated, area shadows, RIS per ray);
  - quality presets draft / high / ultra as data, every field overridable per scene, per renderer and at run time.
- **`engine/examples/manylights/`**: scene model (hall, 16 pedestals with different SDF primitives and materials,
  bulb lattice mirrored exactly between GLSL and the JS light list through an integer hash, a third of the bulbs
  orbiting, 4 tube lights, 6 spots), views, the ReSTIR page (`preview.html`) and a classic-renderer page
  (`classic.html`).
- **Docs**: `docs/RESTIR.md` (pipeline, light units, bias modes, denoiser, API, presets, limits).

WebGPU compute was not used: the work is full-screen passes dominated by the SDF march, which fragment shaders
handle as well; a compute port would not reduce the per-pixel work.

## How to run

```
cd engine
node tools/serve.mjs --open        # /examples/manylights/preview.html   ?quality=draft|high|ultra ?mode=restir|plain|reference ?lights=256|512|1024 ?view=hall|aisle|close|orbit
                                   # keys: M mode, D denoiser, T TAA, space pause, 1-4 views, F free camera
node restir/bench.mjs              # RTX: one JSON line per demo (manylights-restir, manylights-plain) and preset; env RUNS=3 PRESETS=high HEADED=1 CHROME=...
OUT=out GPU=1 node restir/render.mjs          # 1920x1080 stills (hall, aisle, close; restir and plain) + 8 s 30 fps mp4 of the orbit view
OUT=cmp GPU=1 W=1920 H=1080 REF_SPP=256 node restir/tools/compare.mjs   # FLIP / SSIM / PSNR vs the reference, equal-ray and equal-time rows
node restir/test/restir.test.mjs; node restir/test/metrics.test.mjs; node examples/manylights/lights.test.mjs
node restir/test/gpu.test.mjs      # headless Chrome; GPU=1 for the real GPU
```

- Bench page: `preview.html?bench=1[&frames=300&warm=60&passms=1]` sets
  `window.__bench = { done, frames, gpuMsMean, gpuMsP95, gpuMsMin, fps, timer, passMs, info }`. GPU time is the timer
  query over all passes of a frame (`timer: 'query'`), or submit-to-read-back wall time without the extension.
- `bench.mjs` uses the launch flags of `tools/gpu-probe.mjs` (ANGLE Vulkan on Windows), `HEADED=1`, `CHROME`,
  `RUNS` (3), and prints the minimum of the per-run means plus that run's p95.
- `render.mjs` without `GPU=1` renders in software (minutes per 1080p frame); use `GPU=1` on the RTX.

## API (short; full list in `docs/RESTIR.md`)

```js
import { createRestirRenderer } from './engine/restir/index.js';
const rr = createRestirRenderer(canvas, model, { quality: 'high', mode: 'restir' });
rr.setLights([{ type: 'sphere', pos, color, intensity, radius }, ...]);   // also 'point', 'spot', 'tube', 'dir'
rr.setCamera({ pos, target, fov }); rr.setTime(t); rr.setParams({ ... });
rr.render();
rr.set({ candidates: 4, scale: 0.75 }); rr.setMode('plain'); rr.setQuality('draft');
```

Scene opt-in: `scene.restir = { maxLights, ...preset overrides }` in the model, plus a light list from the page.
Optional model hook `vec3 restirPrevPos(vec3 p, float id)` gives motion vectors for animated geometry.

## Cost knobs for the 16.6 ms target (High, 1080p)

High per pixel: one primary march (up to 200 steps) with normal and 5 AO taps, 8 light candidates, 2 shadow rays (up
to 40 steps each), 4 neighbour merges, temporal accumulation, 5 a-trous iterations of 3x3 taps, TAA. If the RTX
measurement is over budget, in order of effect: `scale` (0.75 cuts every pass but TAA to 56 %), `initVis: 0` (one
shadow ray less), `shadowSteps`, `atrous`, `candidates`, `spatialSamples`. `EXTRA="scale=0.75"` passes overrides to
`bench.mjs`; `PASSMS=1` adds per-pass GPU ms to its output.

## Results on this box (SwiftShader; correctness and image quality only)

### Pixel gate against main

`node tools/gate.mjs --base <main>/engine --overlay <node_modules> --no-time`, 480x270, 2 spp: **all 18 scenes
mean|d| 0.000, px>16 0.000 %**. The gate prints PASS for 11 and "FAIL errors" for 7 (4 sandworm, 3 worldbench): those
log a console error because `examples/sandworm/baked/base.r16f.bin` is a git-lfs pointer in this checkout, in main
as well as here; their pixels are identical. `git diff --name-status 55c1222 HEAD` lists only added files, so the
classic renderer's programs are byte-identical and its speed cannot have changed. The gate ran before the last
commits, which again only added or changed files of this module.

### Estimator correctness (`restir/test/gpu.test.mjs`, 24 mixed lights, 96 frames averaged, no denoiser)

| configuration | mean / reference | relative L1 (8x8 blocks) |
|---|---|---|
| plain sampling, area shadows | 0.998 | 0.017 |
| ReSTIR unbiased, spatial reuse only | 1.000 | 0.008 |
| ReSTIR unbiased, temporal + 2 spatial passes (ultra) | 1.000 | 0.051 |
| ReSTIR unbiased, temporal + 1 spatial pass | 0.985 | 0.038 |
| ReSTIR unbiased, temporal reuse only | 0.979 | 0.031 |
| ReSTIR biased (high), area shadows | 0.967 | 0.035 |
| ReSTIR biased (high), cone shadows | 0.975 | 0.029 |

The unbiased spatial combination matches the reference. Temporal reuse alone reads about 2 % low: the temporal
neighbour is treated as the same surface point without its own visibility ray (documented approximation). The biased
mode loses about 3 % of energy on this scene. All 13 checks pass.

### Quality against the reference (`restir/tools/compare.mjs`, 320x180, High, 1034 lights, 24 warm-up frames)

| view | configuration | shadow rays / px | FLIP (lower is better) | SSIM | PSNR dB |
|---|---|---|---|---|---|
| close | **ReSTIR** | 2 | **0.130** | 0.780 | 26.5 |
| close | plain sampling | 2 | 0.195 | 0.768 | 24.2 |
| close | plain sampling | 4 | 0.146 | 0.778 | 25.9 |
| close | ReSTIR, no denoiser / TAA | 2 | 0.213 | 0.486 | 13.5 |
| close | plain, no denoiser / TAA | 4 | 0.304 | 0.141 | 13.0 |
| hall | **ReSTIR** | 2 | **0.195** | 0.777 | 21.2 |
| hall | plain sampling | 2 | 0.260 | 0.760 | 19.4 |
| hall | plain sampling | 4 | 0.206 | 0.770 | 20.6 |
| hall | ReSTIR, no denoiser / TAA | 2 | 0.269 | 0.536 | 12.5 |
| hall | plain, no denoiser / TAA | 4 | 0.326 | 0.258 | 12.1 |

ReSTIR with 2 rays per pixel beats plain sampling with 4 on both views. Software-rendered frame times were
2.4-2.6 s for ReSTIR, 2.3-2.7 s for plain with 2 rays and 3.4-3.9 s for plain with 4, so "equal rays" was also
"equal time" here; that has to be re-measured on the RTX (`GPU=1`). The reference is 48 frames x 4 rays with
16-candidate RIS per ray and still has a little noise at this size, which puts a floor under every score.

### Tests

- `restir/test/restir.test.mjs`: 31 checks pass (alias table, light table layout, presets, program assembly with one
  `map()` call site per scene program, CPU model of the 1/M and 1/Z estimators).
- `restir/test/metrics.test.mjs`: 12 pass. FLIP was written from the paper and is not validated against the
  reference implementation's numbers; use it for relative comparisons.
- `examples/manylights/lights.test.mjs`: 59 pass. `restir/test/gpu.test.mjs`: 13 pass (above).
- Live page driven headless: mode, quality, light count, denoiser, TAA, resize and debug views switch without GL
  errors (after a fix for stale history textures on resize).
- `bench.mjs`, `render.mjs`, `compare.mjs` ran end to end here at small sizes (bench: 256x144, 8 frames, with the
  full GPU flag set on SwiftShader).

## Known limits

- **GPU performance is unmeasured.** Nothing here predicts the RTX frame time.
- Direct lighting only; ambient is the engine's analytic term with AO taps.
- One shaded light sample per pixel: raw frames have chroma noise where many differently coloured lights contribute
  equally; the denoiser removes it but faint contact shadows from individual weak lights are smoothed away with it.
  Shadows of the strong lights (spots) survive.
- Temporal behaviour was only checked on a 2 s, 320x180 software render (stable; low-frequency colour blotches were
  visible with the paper's M-cap of 20 and are much weaker with the cap of 5 now used). Lag under fast-moving
  lights and the history clamp (`clampK`) need a look at full resolution on the RTX.
- Light selection is global by power; no light grid. Fine for the hall, weaker for scenes much larger than a
  light's reach.
- Scene textures (`scene.textures3d` / `textures2d`) are not supported by this renderer; it throws a clear error.
  Models using baked distance textures (the sandworm) cannot use it yet.
- Visible emitters are the scene's job (`map()`); the module does not draw the light list.
- Animated geometry needs the model's `restirPrevPos()` for correct reprojection; without it only camera motion is
  reprojected (the demo's moving bulbs are emitters, which the denoiser never filters).
- The page needs the `three` importmap (a vendored module in the import chain imports it), although the renderer
  itself does not use three.js.

## Left out, and why

- **Comparison against the engine's ultra path tracer**: it has no notion of a light list, so it cannot render the
  reference for this lighting. The module's `reference` mode (unbiased, accumulated, area shadows) is the ground
  truth instead, and the same FLIP / SSIM loop is scripted in `tools/compare.mjs`.
- **Integration into the raylab host** (`engine/host/raylab.js`): it would need a renderer-factory hook in an existing
  file. The demo has its own small page instead. If wanted later: let `createRayLab` accept `o.createRenderer` and
  call it in place of `createSceneRenderer`.
- **WebGPU compute path**: no clear gain (see above).
- **1080p stills and video in the repo**: software rendering takes 6-9 s per 640x360 frame here. Two 640x360
  software-rendered stills are in `engine/examples/manylights/shots/` (hall, close; High, 1034 lights, 24 warm-up
  frames); `render.mjs` produces the 1080p stills and the mp4 on the RTX.
- README / `docs/ENGINE.md` entries for the new module: those are existing files; a one-line pointer to
  `docs/RESTIR.md` should be added when the trees merge.

## Files

```
engine/restir/index.js, renderer.js, lights.js, presets.js, shader.js
engine/restir/shaders/common.glsl.js, gbuffer.glsl.js, reservoir.glsl.js, denoise.glsl.js
engine/restir/bench.mjs, render.mjs
engine/restir/tools/metrics.mjs, compare.mjs
engine/restir/test/restir.test.mjs, metrics.test.mjs, gpu.test.mjs, gpu.html, gpu-page.js
engine/examples/manylights/manylights.model.js, views.js, preview.html, preview.js, classic.html, classic.js, lights.test.mjs
engine/examples/manylights/shots/hall-restir.png, close-restir.png
docs/RESTIR.md
REPORT.md
```

No third-party code or assets were added (NOTICE unchanged). Hook commits: none.

DONE
