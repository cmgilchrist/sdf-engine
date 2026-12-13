# ReSTIR direct lighting and denoiser (`engine/restir`)

Many-light direct lighting for raymarched SDF scenes: hundreds to thousands of point, spot, sphere, tube and
directional lights, one or two shadow rays per pixel, at interactive rates. The module implements ReSTIR DI
(Bitterli et al. 2020) as WebGL2 fragment passes over float reservoir textures, an SVGF-style denoiser
(Schied et al. 2017) on demodulated illumination, and feeds the engine's own TAA resolve and display passes.
Everything stays sphere traced: primary rays and shadow rays march the scene model's `map()`; nothing is triangulated.

![Many lights, hall view](../engine/examples/manylights/shots/hall-restir.jpg)

Demo: `engine/examples/manylights/preview.html`; the scene and its light layout are described in the header comment
of `engine/examples/manylights/manylights.model.js`. `M` or the LIGHTING buttons switch between ReSTIR, plain light
sampling and the converged reference.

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
 RIS pass: M power-sampled candidates -> reservoir, [visibility ray], temporal reuse (reprojected, M-capped)      \
                                   |                                                                               | lighting resolution
 spatial pass(es): k neighbours (normal / depth tests), final visibility ray, shading -> diffuse + specular illum.  /  (lightScale)
                                   |
 [resolve, lightScale 0.5 only: per pixel, pick one of the 4 surrounding reservoirs, re-shade it with the pixel's surface]
                                   |
 temporal accumulation (moments, variance, variance-guided history clamp) -> a-trous x N (depth / normal / luminance)
                                   |
 compose: base + albedo * kd * diffuse + specular -> engine TAA resolve (output resolution)
                                   |
 [bloom, bloom > 0 only: quarter-resolution bright pass, separable blur, add] -> engine display pass
```

Three resolutions are involved: the output (drawing buffer; TAA resolve, bloom add, display), the internal
resolution (`scale` x output; G-buffer, resolve, denoiser, compose) and the lighting resolution (`lightScale` x
internal; RIS, spatial reuse, and the light pass of mode `plain`). `rr.info` reports them as `output`, `internal`
and `lighting`.

| file | role |
|---|---|
| `renderer.js` | `createRestirRenderer(canvas or gl, model, opts)`: targets, pass order, histories, GPU timers |
| `lights.js` | light objects -> packed light table, power-proportional alias table (pure JS, node-testable) |
| `presets.js` | draft / high / ultra as data: every cost knob |
| `shader.js` | program assembly: scene GLSL between the engine's chunks and this module's passes |
| `shaders/common.glsl.js` | G-buffer decode, light table access, light samples, target function, shadow ray |
| `shaders/gbuffer.glsl.js` | G-buffer pass (one `map()` call site) |
| `shaders/reservoir.glsl.js` | RIS + temporal reuse; spatial reuse + visibility + shading; plain light sampling; resolve of half-resolution lighting |
| `shaders/denoise.glsl.js` | temporal accumulation, a-trous filter, compose |
| `shaders/bloom.glsl.js` | display-side bloom: bright pass, blur, add (no scene code) |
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
(the demo does, with the same formulas in `map()` and in its JS light list). Shadow rays stop short of the emitter
they aim at, so a visible bulb does not shadow its own light. Lights
move by calling `rr.setLights(list)` again; reservoirs keep the light index and re-evaluate the sample against the
light's current state, so moving lights need no special handling.

Selection is proportional to power (luminance x intensity; spots scaled by their cone) through a Walker / Vose alias
table: one texture fetch per candidate. The table is rebuilt only when a power or the count changes.

## Reservoir passes

- **Initial candidates**: streaming RIS over `candidates` lights; the target function is the luminance of the
  unshadowed outgoing radiance (diffuse + GGX specular, the engine's BRDF conventions). With `initVis` the survivor
  gets a shadow ray before reuse (unless `shadowMinContribution` skips it, see below).
- **Temporal reuse**: the G-buffer stores every surface point's previous-frame pixel position and distance (static
  geometry through the previous camera; animated geometry through the optional model hook
  `vec3 restirPrevPos(vec3 p, float id)`). The previous reservoir is rejected when its depth differs by more than 5 %
  or its normal by more than ~25 degrees; its `M` is capped at `mCap x candidates` so stale samples cannot dominate.
  The paper's cap of 20 suits an undenoised image. Here a pixel shades one light per frame, and with a cap of 20 it
  keeps the same light for about 20 frames, so the frames the denoiser accumulates are strongly correlated (slow
  colour blotches where many differently coloured lights contribute equally). A cap of 5 turns samples over four
  times faster; on the demo's `close` view it scored FLIP 0.130 against the reference instead of 0.163 (together
  with a fifth a-trous iteration; measured with the first version's presets: full-resolution lighting, `atrous` 5),
  so draft and high use 5 and ultra 10.
- **Spatial reuse**: `spatialSamples` random neighbours in a disc of `spatialRadius` px (at 1080p; the same screen
  area at half lighting resolution, never less than 2 lighting pixels), rejected on a normal difference above
  ~25 degrees or a depth difference above 10 %; `spatialPasses` iterations.
- **Final visibility and shading**: one shadow ray for the chosen sample; the result is stored in the reservoir
  (`W = 0` when blocked), so occluded samples die out of the history.

### Half-resolution lighting (`lightScale: 0.5`)

The G-buffer march and the lighting passes are the two large costs, and the lighting passes scale with the number
of pixels that trace shadow rays. With `lightScale: 0.5` (draft, high) the RIS pass, the spatial pass(es) and the
light pass of mode `plain` run on a grid of half the internal width and height: a quarter of the candidates, reuse
taps and shadow rays. The G-buffer, the denoiser and everything after it stay at the internal resolution.

- **Which surface a lighting pixel sees**: lighting pixel `lp` stands for exactly one G-buffer pixel of its 2x2
  block, `lp * 2 + offset`; the offset rotates over the block in a 4-frame cycle ((0,0), (1,1), (1,0), (0,1)), so
  every G-buffer pixel is the representative once in four frames. Nothing is averaged: reservoirs are built for a
  real surface point, with its normal, depth and material.
- **Temporal reuse** still goes through the full-resolution motion vector of the representative pixel: it is
  reprojected to a previous-frame pixel, the previous lighting pixel covering it is looked up, and the depth /
  normal tests run against the G-buffer pixel that lighting pixel stood for in the previous frame.
- **Spatial reuse** picks neighbours on the lighting grid and tests each against its own representative pixel.
- **Resolve pass** (full internal resolution, no ray): each pixel looks at the 4 lighting pixels around it and
  weights them by bilinear distance, normal agreement and plane distance of their representative surfaces (joint
  bilateral). In mode `restir` it re-shades the accepted reservoirs' samples (light, position on the light, `W`,
  stored visibility) with its own surface and averages them by weight (`resolveTaps: 4`, High and ultra), or picks
  one of them stochastically by weight (`resolveTaps: 1`, draft: one light evaluation instead of four, visibly
  noisier), so normals, roughness and highlights keep the full resolution; only light selection and visibility are
  shared. Where no neighbour passes the tests the
  nearest one is used. In mode `plain` there are no reservoirs, so the pass outputs the weighted average of the
  neighbours' illumination instead.
- Mode `reference` ignores the knob and always lights at the internal resolution. With `lightScale: 1` (ultra)
  there is no resolve pass, and the pipeline is the first version's.

The re-shaded estimate is unbiased where the pixel and the picked neighbour see the same lights; across a shadow
edge inside a 2x2 block the pixel inherits the neighbour's visibility, which the tests bound and the denoiser
blurs. `test/gpu.test.mjs` checks that the mean energy matches full-resolution lighting within 4 % (numbers under
Measured).

### Skipped shadow rays

- `shadowMinContribution` (draft 0.004, high 0.002, ultra 0 = off): when a sample's whole unshadowed contribution,
  as exposed linear radiance (fog transmittance and exposure applied, the units of the display input), is below
  the threshold, its shadow ray is not traced and it is shaded unshadowed. It applies to the initial visibility
  ray, to the final ray of the biased mode and to the rays of mode `plain`; the rays of the unbiased spatial pass
  and mode `reference` ignore it. The error is a missing shadow of at most the threshold per sample.
- Always on: the shadow march returns early once the distance field shows that nothing over the remaining
  distance to the light can lower the result any more (the field is a distance bound, so the clearance over the
  rest of the ray is known to stay wider than the light's cone or the penumbra found so far).

### Bias: what each mode guarantees

| mode | normalisation | shadow rays / pixel | result |
|---|---|---|---|
| `bias: 'biased'` (draft, high) | `1 / M` | `initVis` + 1 | energy loss where a merged neighbour cannot see the chosen light: penumbrae and contact regions come out slightly dark. The normal / depth tests bound it. |
| `bias: 'unbiased'` (ultra) | `1 / Z` contribution count (the paper's Algorithm 6): a neighbour counts only if the chosen sample has a non-zero target at its surface, visibility included | `initVis` + 1 + one per merged neighbour, per spatial pass | converges to the reference |

The ray counts are per lighting pixel: a quarter as many per G-buffer pixel with `lightScale: 0.5`, fewer where
`shadowMinContribution` skips them.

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
(draft renders at 0.67 scale).

### Bloom

Optional glow for small bright emitters, off (`bloom: 0`) in every preset; a scene opts in through `scene.restir`
(the demo does). Between the TAA resolve and the display pass: a quarter-output-resolution bright pass (soft
luminance threshold `bloomThreshold`, in the pre-exposed linear units the display pass tonemaps, about 1 = paper
white; a per-channel cap so one hot texel cannot paint the whole kernel), a separable 13-tap gaussian (`bloomRadius`:
sigma in px at 1080p) and an add at output resolution with strength `bloom`. The engine's display pass is unchanged
and tonemaps the sum. Debug views (`rr.view > 0`) skip it; with `bloom: 0` the programs are not compiled.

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
  `rr.reset()` (drop histories), `rr.view = 0..7` (debug buffers), `rr.info` (settings and the internal / lighting /
  output sizes), `rr.gpuMs`, `rr.passMs` (keys `gbuffer`, `ris`, `spatial`, `resolve`, `temporal`, `bloom`, ...),
  `rr.onGpuFrame = (ms) => {}`, `rr.readAccumulation()`, `rr.sync()`, `rr.dispose()`. With `opts.passTimers`
  (`?passms=1`, `PASSMS=1`) one pass is timed per frame, round-robin (one timer query per frame; a query per pass
  stalled the NVIDIA RTX PRO 4000 Blackwell Laptop GPU's driver for seconds per frame): `passMs` is each pass name's mean cost per frame, `gpuMs` and
  `onGpuFrame` report their sum once per cycle. Take frame totals and p95 from a run without it.
- Modes: `restir` (the pipeline above); `plain` (`plainSamples` independent power-sampled lights per lighting
  pixel, a shadow ray each, same resolution, resolve and denoiser: the comparison baseline); `reference` (plain
  sampling with area shadows at the internal resolution, frames averaged, no denoiser: the ground truth for direct
  lighting).
- Scene model: the usual `implicit.js/0.1.0` module (`map()`, `material()`, optional `environment()`, `sky()`,
  `sceneBounds()`, `mapShadow()`, `sceneRay()`), plus `scene.restir = { maxLights, ...preset overrides }` and optional
  `vec3 restirPrevPos(vec3 p, float id)`. Params and `scene.uniforms` work as in the classic renderer. Scene textures
  (`textures3d` / `textures2d`) are not supported yet.

## Quality presets (cost knobs)

| field | draft | high | ultra | meaning |
|---|---|---|---|---|
| `scale` | 0.67 | 1 | 1 | internal resolution (G-buffer, denoiser) relative to the output |
| `lightScale` | 0.5 | 0.5 | 1 | resolution of the lighting passes relative to the internal one (1 or 0.5) |
| `steps` / `shadowSteps` | 128 / 24 | 200 / 32 | 400 / 64 | march caps (min with the model's) |
| `shadowMinContribution` | 0.004 | 0.002 | 0 | skip shadow rays of samples contributing less (0 = off) |
| `aoTaps` | 3 | 3 | 5 | AO taps of the ambient term (3 or 5, compile-time) |
| `candidates` | 4 | 8 | 16 | initial light candidates per pixel |
| `resolveTaps` | 1 | 4 | 4 | reservoirs re-shaded per pixel by the resolve pass (`lightScale` 0.5 only) |
| `initVis` | 0 | 1 | 1 | shadow ray for the initial sample |
| `mCap` | 5 | 5 | 10 | temporal history cap, in units of `candidates` |
| `spatialSamples` / `spatialPasses` | 3 / 1 | 4 / 1 | 5 / 2 | neighbours merged, iterations |
| `bias` / `shadows` | biased / cone | biased / cone | unbiased / area | see above |
| `atrous` / `atrousRadius` | 4 / 1 | 4 / 1 | 5 / 2 | filter iterations, taps (3x3 / 5x5) |
| `maxHistory` | 24 | 32 | 48 | temporal accumulation length |
| `plainSamples` | 1 | 2 | 4 | rays per lighting pixel of mode `plain` |
| `bloom` / `bloomThreshold` / `bloomRadius` | 0 / 1.5 / 14 | 0 / 1.5 / 14 | 0 / 1.5 / 14 | glow strength (0 = off), luminance threshold, blur sigma (px at 1080p) |

Every field can be overridden per scene (`scene.restir`), per renderer (`opts`) or at run time (`rr.set()`); later
wins. Switching `lightScale` or the mode at run time resizes the lighting targets and drops the histories.

High traces two shadow rays per lighting pixel (initial + final), which is why plain sampling's `plainSamples` is 2
there: the toggle compares at an equal ray budget, and both modes light at the same resolution.

### Frame budget of High

The first version's High preset (full-resolution lighting, `shadowSteps` 40, `aoTaps` 5, `atrous` 5) was measured
on an RTX PRO 4000 Blackwell GPU at 1920x1080 with 1034 lights: 17.47 ms GPU per frame (p95 44.7) in mode `restir`, 12.71 ms in mode
`plain`. The target is 13 ms or less. The current High defaults are the response to that measurement:

- `lightScale` 1 -> 0.5 and `shadowMinContribution` 0.002: the lighting passes trace a quarter of the rays, and
  none for negligible samples. `initVis` stays 1: at half resolution the ray costs a quarter, and it keeps
  occluded candidates out of the temporal and spatial reuse.
- `shadowSteps` 40 -> 32, `aoTaps` 5 -> 3, `atrous` 5 -> 4 (draft too).

**The new High defaults have not been measured on a GPU yet.** The expected frame time is about 11.5-12 ms (the demo's
bloom adds roughly 0.3 ms of that), an estimate
reasoned from the cost structure of the measured frame: G-buffer ~5.3, RIS ~0.9, spatial ~1.0, resolve ~1.2,
temporal 0.5, a-trous 4 x 0.4, compose + TAA + display 1.2 (ms). Run `bench.mjs` on the target machine before
relying on it. If it is still over budget, the remaining levers are `atrous: 3`, `initVis: 0`
(one march less per lighting pixel), then `scale` (cost is linear in pixels; this one also lowers the G-buffer
cost, the largest single pass). `candidates` and `spatialSamples` are cheap at half resolution and buy little.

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

- Estimators (`test/gpu.test.mjs`, 96 averaged frames, 24 mixed lights, full-resolution lighting): plain sampling
  0.998 x the reference mean; unbiased ReSTIR 1.000 (spatial only, and temporal + 2 spatial passes), 0.979 with
  temporal reuse only (the temporal approximation above); biased ReSTIR 0.967 with area shadows, 0.975 with cone
  shadows.
- Half-resolution lighting (same test, High defaults otherwise): biased ReSTIR with cone shadows 0.989 x the
  full-resolution row and 0.965 x the reference; with area shadows 0.974 and 0.942; plain sampling 1.007 and 1.002.
  The test also switches `lightScale`, quality, mode and size on one live renderer and checks for GL errors.
- Relative pass cost on the software renderer, normalised to the temporal pass (only the ratio between the two
  versions means something): lighting (RIS + spatial + resolve) 23.7 -> 7.3 units, G-buffer ~24 -> ~22.
- Quality on the demo (`tools/compare.mjs`, 320x180, High, 1034 lights, 24 warm-up frames, FLIP against the
  reference, lower is better), measured with the first version (full-resolution lighting, `atrous` 5, before the
  demo scene was reworked) and not repeated since: close view ReSTIR 0.130, plain sampling 0.195 at the same
  2 rays per pixel and 0.146 at 4; hall view 0.195, 0.260 and 0.206. Without denoiser and TAA: ReSTIR 0.213 / 0.269
  against 0.304 / 0.326 for plain sampling with 4 rays.
- GPU frame time: only the first version's High preset has been measured (17.47 ms `restir`, 12.71 ms `plain`,
  RTX PRO 4000 Blackwell, 1920x1080, 1034 lights); see "Frame budget of High" for the unmeasured estimate of the current defaults.
- Not checked: noise and ghosting of half-resolution lighting under camera and light motion (the 4-frame offset
  cycle, the stochastic resolve pick). That needs a real GPU at full resolution.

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
- Half-resolution lighting shares light selection and visibility inside a 2x2 block: shadow edges and contact
  shadows finer than two pixels are reconstructed by the resolve tests, the rotating offset and the denoiser, not
  traced per pixel, and a given pixel is its block's representative only once in four frames. Its behaviour under
  motion has not been evaluated yet. `lightScale` takes only 1 or 0.5.
- `shadowMinContribution` removes the shadows of samples below the threshold; many dim lights that are each under
  it but add up are shaded unshadowed. Set it to 0 (ultra) where that matters.
- Bloom is a single-scale screen-space blur of the TAA output: no lens model, nothing from outside the frame, and
  its threshold applies to exposed values, so it moves with exposure and fog.

## References

- B. Bitterli, C. Wyman, M. Pharr, P. Shirley, A. Lefohn, W. Jarosz: Spatiotemporal reservoir resampling for
  real-time ray tracing with dynamic direct lighting. ACM TOG 39(4), 2020.
- C. Schied et al.: Spatiotemporal variance-guided filtering: real-time reconstruction for path-traced global
  illumination. HPG 2017.
- H. Dammertz, D. Sewtz, J. Hanika, H. Lensch: Edge-avoiding a-trous wavelet transform for fast global
  illumination filtering. HPG 2010.
- P. Andersson et al.: FLIP: a difference evaluator for alternating images. HPG 2020 (metric in `tools/metrics.mjs`).
- I. Quilez: soft shadows in raymarched SDFs (the engine's shadow march used for the cone penumbra).
