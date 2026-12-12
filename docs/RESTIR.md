# ReSTIR direct lighting and denoiser (`engine/restir`)

Many-light direct lighting for raymarched SDF scenes: hundreds to thousands of point, spot, sphere, tube and
directional lights, one or two shadow rays per pixel, at interactive rates. The module implements ReSTIR DI
(Bitterli et al. 2020) as WebGL2 fragment passes over float reservoir textures, an SVGF-style denoiser
(Schied et al. 2017) on demodulated illumination, and feeds the engine's own TAA resolve and display passes.
Everything stays sphere traced: primary rays and shadow rays march the scene model's `map()`; nothing is triangulated.

![Many lights, hall view](../engine/examples/manylights/shots/hall-restir.png)

Demo: `engine/examples/manylights/preview.html` (a hall of SDF primitives lit by 266 / 522 / 1034 small coloured
lights, a third of them moving). `M` or the LIGHTING buttons switch between ReSTIR, plain light sampling and the
converged reference.

## Opt-in and cost

The module is a separate renderer. A page that wants many lights creates `createRestirRenderer()` instead of
`engine/render`'s `createSceneRenderer()`; scenes that do not use it never load it, and no existing file of the
engine changed (the classic renderer's programs and images are identical; see the gate result in `REPORT.md`).
A scene model opts in with a `scene.restir` block (optional preset overrides, `maxLights`) and a light list.

WebGL2 was kept on purpose: the pipeline is a chain of full-screen passes that read a handful of textures, which is
what fragment shaders do well, and the SDF march dominates the frame. A WebGPU compute port would not change the
per-pixel work, so none is included.

## Pipeline

```
 lights (JS objects) -> light table rgba32f + alias table        scene model GLSL: map(), material(), environment()
                                   |                                             |
 G-buffer pass (primary march, normal, AO taps, material) -> G0 albedo/rough  G1 normal/metal/spec  G2 t + motion  G3 base
                                   |
 RIS pass: M power-sampled candidates -> reservoir, [visibility ray], temporal reuse (reprojected, M-capped)
                                   |
 spatial pass(es): k neighbours (normal / depth tests), final visibility ray, shading -> diffuse + specular illumination
                                   |
 temporal accumulation (moments, variance, variance-guided history clamp) -> a-trous x N (depth / normal / luminance)
                                   |
 compose: base + albedo * kd * diffuse + specular -> engine TAA resolve (output resolution) -> engine display pass
```

| file | role |
|---|---|
| `renderer.js` | `createRestirRenderer(canvas or gl, model, opts)`: targets, pass order, histories, GPU timers |
| `lights.js` | light objects -> packed light table, power-proportional alias table (pure JS, node-testable) |
| `presets.js` | draft / high / ultra as data: every cost knob |
| `shader.js` | program assembly: scene GLSL between the engine's chunks and this module's passes |
| `shaders/common.glsl.js` | G-buffer decode, light table access, light samples, target function, shadow ray |
| `shaders/gbuffer.glsl.js` | G-buffer pass (one `map()` call site) |
| `shaders/reservoir.glsl.js` | RIS + temporal reuse; spatial reuse + visibility + shading; plain light sampling |
| `shaders/denoise.glsl.js` | temporal accumulation, a-trous filter, compose |
| `bench.mjs`, `render.mjs` | GPU benchmark (JSON lines), stills + mp4 |
| `tools/metrics.mjs`, `tools/compare.mjs` | FLIP / SSIM / PSNR, quality comparison against the reference |
| `test/*.test.mjs` | CPU tests, metric tests, GPU correctness test |

Each scene program has exactly one `map()` call site (primary march, normal and AO taps share a state machine;
all shadow rays of a pass go through one function called from one loop), which keeps ANGLE compile times low, like
the engine's own programs.

## Lights

```js
{ type: 'point',  pos, color, intensity, radius }                     // radius: soft-shadow size (0 = hard)
{ type: 'spot',   pos, dir, color, intensity, radius, inner, outer }  // dir: unit direction it shines; half-angles in degrees
{ type: 'sphere', pos, color, intensity, radius }                     // emissive sphere (area light)
{ type: 'tube',   pos, end, color, intensity, radius }                // emissive capsule from pos to end (area light)
{ type: 'dir',    dir, color, intensity, radius }                     // dir: unit vector toward the light; radius: angular radius (rad)
```

`color` is linear RGB and `intensity` the radiant intensity in engine units: a surface facing the light at distance
`d` receives `color * intensity / d^2`, and the diffuse response is `albedo * E` (the engine's sun convention, where
`Env.sunColor` is about 3). Emitters keep that far-field intensity whatever their size (a sphere of radius r has
radiance `I / (pi r^2)`, a tube `I / (2 r L)`).

Lights are data, not geometry. A scene that wants to see its emitters adds them to `map()` as emissive SDF primitives
(the demo does: the bulbs are a jittered lattice evaluated by domain repetition, the same formulas as its JS light
list). Shadow rays stop short of the emitter they aim at, so a visible bulb does not shadow its own light. Lights
move by calling `rr.setLights(list)` again; reservoirs keep the light index and re-evaluate the sample against the
light's current state, so moving lights need no special handling.

Selection is proportional to power (luminance x intensity; spots scaled by their cone) through a Walker / Vose alias
table: one texture fetch per candidate. The table is rebuilt only when a power or the count changes.

## Reservoir passes

- **Initial candidates**: streaming RIS over `candidates` lights; the target function is the luminance of the
  unshadowed outgoing radiance (diffuse + GGX specular, the engine's BRDF conventions). With `initVis` the survivor
  gets a shadow ray before reuse.
- **Temporal reuse**: the G-buffer stores every surface point's previous-frame pixel position and distance (static
  geometry through the previous camera; animated geometry through the optional model hook
  `vec3 restirPrevPos(vec3 p, float id)`). The previous reservoir is rejected when its depth differs by more than 5 %
  or its normal by more than ~25 degrees; its `M` is capped at `mCap x candidates` so stale samples cannot dominate.
  The paper's cap of 20 suits an undenoised image. Here a pixel shades one light per frame, and with a cap of 20 it
  keeps the same light for about 20 frames, so the frames the denoiser accumulates are strongly correlated (slow
  colour blotches where many differently coloured lights contribute equally). A cap of 5 turns samples over four
  times faster; on the demo's `close` view it scored FLIP 0.130 against the reference instead of 0.163 (together
  with a fifth a-trous iteration), so draft and high use 5 and ultra 10.
- **Spatial reuse**: `spatialSamples` random neighbours in a disc of `spatialRadius` px (at 1080p), rejected on a
  normal difference above ~25 degrees or a depth difference above 10 %; `spatialPasses` iterations.
- **Final visibility and shading**: one shadow ray for the chosen sample; the result is stored in the reservoir
  (`W = 0` when blocked), so occluded samples die out of the history.

### Bias: what each mode guarantees

| mode | normalisation | shadow rays / pixel | result |
|---|---|---|---|
| `bias: 'biased'` (draft, high) | `1 / M` | `initVis` + 1 | energy loss where a merged neighbour cannot see the chosen light: penumbrae and contact regions come out slightly dark. The normal / depth tests bound it. |
| `bias: 'unbiased'` (ultra) | `1 / Z` contribution count (the paper's Algorithm 6): a neighbour counts only if the chosen sample has a non-zero target at its surface, visibility included | `initVis` + 1 + one per merged neighbour, per spatial pass | converges to the reference |

Measured by `test/gpu.test.mjs` (24 mixed lights, frames averaged without denoiser, against the accumulated
reference; see `REPORT.md` for the numbers of the last run): the unbiased mode matches the reference mean within
noise, the biased mode loses a few percent of energy overall. `test/restir.test.mjs` has a CPU model of the same
estimators that shows the `1/M` loss and the `1/Z` fix on a toy problem.

Remaining approximations in the unbiased mode: the temporal neighbour is treated as the same surface point (its
visibility is taken from the final ray instead of a second ray), and reprojection picks the nearest previous pixel.

### Soft shadows

- `shadows: 'cone'` (draft, high): every light is sampled at its centre (a tube at a random point of its axis) and
  the shadow ray returns the engine's analytic two-sided penumbra for the light's angular radius (one SDF march, no
  noise from the light's area). Penumbra shapes are approximate.
- `shadows: 'area'` (ultra, reference): emitters are sampled uniformly on their surface with a binary visibility
  ray: exact penumbrae, resolved by the reuse and the denoiser.

Shadow rays use the model's `mapShadow()` proxy when it has one, and the model's `sceneRay()` / `sceneBounds()`
hooks, like the classic renderer's.

## Denoiser

Diffuse illumination (irradiance, without albedo) and specular illumination are filtered side by side.

- **Temporal accumulation**: history reprojected with the G-buffer motion, bilinear, each tap validated against the
  previous frame's depth and normal; blend weight `1 / N`, `N` capped at `maxHistory`. First and second luminance
  moments give the variance; a history shorter than 4 frames uses the spatial 3x3 estimate.
- **Variance-guided history**: the reprojected colour is clamped to the current frame's 3x3 mean +- `clampK`
  standard deviations, and a history that had to move far is shortened. Noisy input (plain sampling) gives a wide
  box and keeps the long history; clean input under changing lighting gives a tight box, so shadows of moving
  lights follow instead of ghosting. `clampK: 0` turns it off.
- **A-trous filter**: `atrous` iterations with steps 1, 2, 4, ...; 3x3 or 5x5 B-spline taps (`atrousRadius` 1 / 2);
  edge-stopping on plane distance (`sigmaZ`), normal (`sigmaN`) and luminance normalised by the 3x3-prefiltered
  standard deviation (`sigmaL`). The first iteration's output is the next frame's colour history (as in SVGF).
- **Compose**: `base + albedo * kd * diffuse + specular`; base is emission plus the engine's ambient term with AO
  taps (or the sky on a miss); fog transmittance, exposure and vignette are folded in by the G-buffer pass.

## TAA-compatible output

Primary rays are jittered with the engine's Halton (2, 3) cycle. The compose pass writes linear HDR colour and hit
distance in the layout of the engine's accumulation target, so the engine's TAA resolve (`engine/render/shaders/taa.glsl.js`)
and display pass run on it unchanged; with `scale < 1` the TAA resolve also upsamples to the output resolution
(draft renders the lighting at 0.67 scale).

## API

```js
import { createRestirRenderer } from '../../restir/index.js';
const rr = createRestirRenderer(canvas, model, { quality: 'high', mode: 'restir' });
rr.setLights(model.lights(t, params));        // light objects; call whenever lights change
rr.setCamera({ pos, target, fov });            // or { pos, rot, fov }, or a three.js camera
rr.setTime(t); rr.setParams({ ... });
rr.render();                                   // false while programs still compile (never blocks)
```

- `opts`: `quality`, `mode` (`'restir' | 'plain' | 'reference'`), any preset field, `maxLights`, `lights`,
  `accumulate` (average frames instead of TAA; convergence tests), `tonemap`, `grain`, `passTimers`,
  `preserveDrawingBuffer`, `specMinRough`.
- `rr.set({ field: value })` changes preset fields at run time; `rr.setQuality(q)`, `rr.setMode(m)`, `rr.resize(w, h)`,
  `rr.reset()` (drop histories), `rr.view = 0..7` (debug buffers), `rr.info`, `rr.gpuMs`, `rr.passMs`,
  `rr.onGpuFrame = (ms) => {}`, `rr.readAccumulation()`, `rr.sync()`, `rr.dispose()`.
- Modes: `restir` (the pipeline above); `plain` (`plainSamples` independent power-sampled lights per pixel, a shadow
  ray each, same denoiser: the comparison baseline); `reference` (plain sampling with area shadows, frames averaged,
  no denoiser: the ground truth for direct lighting).
- Scene model: the usual `implicit.js/0.1.0` module (`map()`, `material()`, optional `environment()`, `sky()`,
  `sceneBounds()`, `mapShadow()`, `sceneRay()`), plus `scene.restir = { maxLights, ...preset overrides }` and optional
  `vec3 restirPrevPos(vec3 p, float id)`. Params and `scene.uniforms` work as in the classic renderer. Scene textures
  (`textures3d` / `textures2d`) are not supported yet.

## Quality presets (cost knobs)

| field | draft | high | ultra | meaning |
|---|---|---|---|---|
| `scale` | 0.67 | 1 | 1 | internal resolution of G-buffer, reservoirs and denoiser |
| `steps` / `shadowSteps` | 128 / 24 | 200 / 40 | 400 / 64 | march caps (min with the model's) |
| `candidates` | 4 | 8 | 16 | initial light candidates per pixel |
| `initVis` | 0 | 1 | 1 | shadow ray for the initial sample |
| `mCap` | 5 | 5 | 10 | temporal history cap, in units of `candidates` |
| `spatialSamples` / `spatialPasses` | 3 / 1 | 4 / 1 | 5 / 2 | neighbours merged, iterations |
| `bias` / `shadows` | biased / cone | biased / cone | unbiased / area | see above |
| `atrous` / `atrousRadius` | 5 / 1 | 5 / 1 | 5 / 2 | filter iterations, taps (3x3 / 5x5) |
| `maxHistory` | 24 | 32 | 48 | temporal accumulation length |
| `plainSamples` | 1 | 2 | 4 | rays per pixel of mode `plain` |

High traces two shadow rays per pixel (initial + final), which is why plain sampling's `plainSamples` is 2 there:
the toggle compares at an equal ray budget. To fit a frame budget after measuring, lower `scale` first (cost is
linear in pixels), then `initVis: 0` (one march less), `candidates`, `spatialSamples`, `atrous`.

## Running

```
node engine/tools/serve.mjs --open        # then /examples/manylights/preview.html  (?quality= ?mode= ?lights=256|512|1024 ?view=)
node engine/restir/bench.mjs              # one JSON line per demo / preset: GPU ms mean / p95 at 1920x1080 (env RUNS, PRESETS, DEMOS, LIGHTS, HEADED, CHROME)
OUT=out node engine/restir/render.mjs     # 1920x1080 stills + an 8 s 30 fps mp4 (env GPU=1 for the real GPU, W, H, SECONDS, ...)
GPU=1 node engine/restir/tools/compare.mjs   # reference vs ReSTIR vs plain sampling: FLIP / SSIM / PSNR table
node engine/restir/test/restir.test.mjs && node engine/restir/test/metrics.test.mjs && node engine/restir/test/gpu.test.mjs
```

The bench page is `preview.html?bench=1` (`window.__bench = { frames, gpuMsMean, gpuMsP95, fps, ... }`): per-frame GPU
time from `EXT_disjoint_timer_query_webgl2` over all passes, or submit-to-finish wall time without the extension.

## Measured

Software rendering (SwiftShader), so image quality and correctness only; GPU frame times are measured with
`bench.mjs` on the target machine.

- Estimators (`test/gpu.test.mjs`, 96 averaged frames, 24 mixed lights): plain sampling 0.998 x the reference mean;
  unbiased ReSTIR 1.000 (spatial only, and temporal + 2 spatial passes), 0.979 with temporal reuse only (the
  temporal approximation above); biased ReSTIR 0.967 with area shadows, 0.975 with cone shadows.
- Quality on the demo (`tools/compare.mjs`, 320x180, High, 1034 lights, 24 warm-up frames, FLIP against the
  reference, lower is better): close view ReSTIR 0.130, plain sampling 0.195 at the same 2 rays per pixel and
  0.146 at 4; hall view 0.195, 0.260 and 0.206. Without denoiser and TAA: ReSTIR 0.213 / 0.269 against 0.304 /
  0.326 for plain sampling with 4 rays.

## Limits

- Direct lighting only: no indirect bounce from the light list (the ambient term is the engine's analytic one).
- One reservoir and one shaded sample per pixel: where many lights of different colours contribute equally, the
  raw frame has chroma noise that only the denoiser removes; very fast lighting changes show a short lag.
- Light selection is global (by power). A scene much larger than each light's reach would benefit from a light grid.
- Specular illumination is denoised with the same filter as diffuse; mirror-like surfaces keep some noise
  (`specMinRough` floors the sampled lobe's roughness, 0.12 by default).
- Motion vectors exist for the camera and for geometry that provides `restirPrevPos()`; other animated geometry is
  handled by the validation tests and the history clamp only.
- Visible emitters are the scene's job (`map()`); the module does not draw the light list.

## References

- B. Bitterli, C. Wyman, M. Pharr, P. Shirley, A. Lefohn, W. Jarosz: Spatiotemporal reservoir resampling for
  real-time ray tracing with dynamic direct lighting. ACM TOG 39(4), 2020.
- C. Schied et al.: Spatiotemporal variance-guided filtering: real-time reconstruction for path-traced global
  illumination. HPG 2017.
- H. Dammertz, D. Sewtz, J. Hanika, H. Lensch: Edge-avoiding a-trous wavelet transform for fast global
  illumination filtering. HPG 2010.
- P. Andersson et al.: FLIP: a difference evaluator for alternating images. HPG 2020 (metric in `tools/metrics.mjs`).
- I. Quilez: soft shadows in raymarched SDFs (the engine's shadow march used for the cone penumbra).
