# engine/render

GPU SDF raymarching renderer (WebGL2 through three.js fullscreen passes). No triangulation: every frame is sphere traced.
The scene renderer and shader builder started as an extension of the vendored implicit.js (earthtojake, MIT; see
`../vendor/implicitjs/LICENSE` and the repository NOTICE) and moved here; the implicit.js GLSL helper library, parameter
and animation code stay in `../vendor/implicitjs`.

| file | role |
|---|---|
| `index.js` | public API (re-exports) |
| `renderer.js` | `createSceneRenderer(THREE, webglRenderer, model, opts)`: progressive accumulation, adaptive internal scale while moving, TAA, display, `renderShot()` |
| `shader.js` | scene-model normalisation, feature detection, shader variant builder (one program per quality preset, `#define`s) |
| `presets.js` | quality presets as data (draft / high / ultra) |
| `shaders/prelude.glsl.js` | vertex shader, engine uniforms, hashes / noise, per-ray globals |
| `shaders/march.glsl.js` | pipeline header (outputs, PCG RNG), clip, over-relaxed sphere tracing with safe fallback, normals |
| `shaders/ao.glsl.js` | N-tap AO (moving / draft), stochastic AO ray (accumulating) |
| `shaders/shadow.glsl.js` | soft shadows (shadow-proxy aware) |
| `shaders/shading.glsl.js` | bump, sampling helpers, primary-hit state |
| `shaders/hybrid.glsl.js` | draft / high shading state machine |
| `shaders/pathtrace.glsl.js` | ultra path tracer |
| `shaders/main.glsl.js` | accumulation entry point |
| `shaders/taa.glsl.js` | TAAU resolve of moving frames |
| `shaders/display.glsl.js` | upscale + tonemap (from `engine/materials`) + grain + dither |
| `textures.js` | baked 3D distance textures, 2D textures with dirty-row uploads |
| `gpu.js` | GPU info, timer queries; per-pass timing (`opts.passTimers` -> `sr.passMs`, host `?passms=1` -> `window.__labPassMs`) |
| `worldperf.glsl.js` | world-layer per-ray terrain march helpers |

Materials (Mat / Env structs, default environment, BRDF, fog, tone mapping, palettes) live in `engine/materials`.
The assembled program text is kept byte-identical to the pre-refactor renderer (the parity gate relies on it).

## Scene model format extension

A scene model is a normal `implicit.js/0.1.0` module (`params`, `animations`, `bounds`, `glsl`), plus a `scene` block:

```js
export default { schema: 'implicit.js/0.1.0', name, units: 'm', params, animations,
  bounds: [[minx, miny, minz], [maxx, maxy, maxz]],      // explicit; used as the ray clip box when there is no sceneBounds()
  scene: { maxDist, maxSteps, shadowSteps, exposure, background: [r, g, b], aoRadius, shadowBias, clipToBounds, floatLiterals,
           quality, tonemap: 'aces'|'neutral', uniforms },
  glsl: `...` };
```

Each `number` param becomes `uniform float <id>;`. The model GLSL is GLSL ES 3.00 and is used as written.
Set `scene.floatLiterals: true` if you want upstream's int-to-float literal rewriting applied to it.

The GLSL contract:

- Required: `vec2 map(vec3 p)`, which returns (distance in metres, material id).
- Required: `void material(float id, vec3 p, vec3 n, inout Mat m)`. Albedo is linear.
- Optional, detected by regex and enabled through `HAS_SKY` / `HAS_ENV` / `HAS_BOUNDS`:
  - `vec3 sky(vec3 rd)`: linear radiance.
  - `void environment(inout Env e)`.
  - `bool sceneBounds(vec3 ro, vec3 rd, out float tmin, out float tmax)`: clips both primary and shadow rays.
  - `vec4 atmosphere(vec3 ro, vec3 rd, float tHit, Env e)`: participating media (dust, plumes). Returns premultiplied colour and opacity composited over the shaded surface or sky; `tHit` is the primary hit distance (1e9 on a miss).
  - `float mapShadow(vec3 p)` (`HAS_MAP_SHADOW`): a cheaper, conservative distance (<= `map(p).x`) used by soft-shadow
    rays, AO taps and AO rays. Primary hits, normals and materials always use `map()`.
  - `float sceneShadowEnd(float ang)` (draft / high): called once per shadow ray, after `sceneRay()`; returns a t along the ray
    past which no sample has a clearance angle below `ang` (1e20: unknown). The shadow ray ends there instead of walking to
    the scene box. Models without it keep their program text. The world layer provides `worldShadowEnd(ang)`.
  - `void sceneRay(vec3 ro, vec3 rd, float tmin, float tmax, int kind)` (`HAS_SCENE_RAY`): called once at the start of every
    marched ray (kind 0 primary, 1 bounce, 2 shadow, 3 AO ray), before its first `map()`. Use it for per-ray part culling:
    ray/box-test each part once, store the ranges in globals, and skip parts in `map()` when `gRayS` is outside their range.
    Normals and AO taps run with the primary ray's state still set.
- Textures: `scene.textures3d = { name: { file | url | data, size: [nx, ny, nz], format: 'r16f'|'r32f', filter, wrap } }`
  declares `uniform highp sampler3D name; uniform float nameReady;` (`ENGINE_TEX3D` defined). Files are fetched once,
  asynchronously (relative to `opts.baseUrl`, else the page); `nameReady` is 0 until the upload finishes, so the model can
  fall back to its exact field meanwhile. `sr.setTexture(name, data[, size])` replaces the data and restarts accumulation.
- 2D textures: `scene.textures2d = { name: { file | url | data, size: [nx, nz], format: 'r16f'|'r32f'|'rgba8', filter: 'linear'|'nearest', wrap: 'clamp'|'repeat' } }` declares `uniform highp sampler2D name; uniform float nameReady;` (`ENGINE_TEX2D` defined), same loading rules as textures3d.
  `sr.setTexture(name, fullArray, { rows: [y0, y1] | [[y0, y1], ...] })` re-uploads only those rows (half-open; whole image past 1/4 of the rows) for dynamic data such as heightfields (src/terrain.js).
- `struct Mat { albedo, roughness, metal, spec, sss, sssColor, emissive, bump, bumpFreq, occ }`.
  `occ` is pre-filled with the computed AO, and the model may scale it.
- `struct Env { sunDir, sunColor, skyColor, bounceColor, fogColor, fogDensity, fogHeight, fogFalloff, sunScatter, exposure,
  shadowSoftness, grain, vignette, rim, sunAngle, fillDir, fillColor }`. Setting `fogDensity` to 0 disables fog.
  `sunAngle` is the sun disc's angular radius in radians (<= 0: `0.5 / shadowSoftness`); it sets the area-light penumbra
  of the accumulating modes. `fillColor` (default 0 = off) adds a second light along `fillDir`.
- `engineBoxClip(ro, rd, bmin, bmax, out t0, out t1)` is declared before the model GLSL (for `sceneBounds()`).
- Extra uniforms: `scene.uniforms = { name: { type: 'float'|'int'|'vec2'|'vec3'|'vec4', count?: N } }` are declared
  (`uniform vec4 name[N];`) after the param uniforms and before the model GLSL. They start at zero. Set them with
  `sr.setUniform(name, value)`: a number for float/int, a flat array/typed array (or an array of tuples) for vectors and
  arrays. A change restarts accumulation.
- Engine globals:
  - Uniforms `iTime` and `uCamPos`.
  - `gPixel`: footprint per metre.
  - `gRayT`.
  - `gPass`: 0 primary, 1 normal/material, 2 shadow and ultra bounce rays, 3 AO, 4 atmosphere.
  - `gRayS`: distance along the current ray from its origin (for culling ranges set in `sceneRay()`).
  - `ENGINE_ZERO`: a loop start the compiler cannot prove is 0 (`for (int i = ENGINE_ZERO; i < 14; i++)`), so ANGLE/D3D11
    (FXC) and other compilers do not unroll large loop bodies. Use it for every loop with a heavy body.
  - Hashes: `hash11/12/13/22/33`.
  - Noise:
    - `noise3`: value noise in [-1, 1].
    - `noised3`: value plus analytic gradient.
    - `fbm3(p, oct)`: in about [-1, 1].
    - `ridged3(p, oct)`: in about [0, 1].
    - `voronoi3`: returns (F1, F2).
  - Smooth blends: `smin` and `smax`, both polynomial.

## Renderer (engine/render)

- `shader.js` builds the accumulation fragment shader (chunks in `shaders/` and `../materials`).
  - One `map()` call site per program: primary march, tetrahedral normal taps, AO taps, the soft-shadow ray and the AO
    ray all run through one loop that evaluates the scene once per iteration (a small state machine), and no engine loop
    has a constant bound. Big SDF scenes therefore compile in seconds instead of minutes, especially through ANGLE/D3D11.
  - Marching: over-relaxed sphere tracing (scene.relax = omega, clamped to [1, 2]) with footprint epsilon, clipped by bounds.
  - Normals: tetrahedral, footprint-scaled.
  - Shadows and AO: improved soft shadows (Quilez 2018) and 5-tap AO.
  - Shading: sun, sky dome, bounce, GGX/Schlick specular, rim, SSS wrap, and an fbm bump.
  - Fog: height fog with sun in-scatter.
  - It also builds the display shader (ACES fitted tonemap, gamma 2.2, film grain and dithering) and the TAA resolve
    shader `SCENE_TAA_FRAGMENT`. Accumulation programs write the primary hit distance to a second colour attachment
    (`layout(location = 1)`); location 0 is the colour.
- `renderer.js`: `createSceneRenderer(THREE, renderer, model, opts)`.
  - Progressive Halton-jittered accumulation into half-float ping-pong targets.
  - Adaptive internal scale (per preset, 0.4/0.5 to 1) while things change, resolved by temporal accumulation (below).
  - `renderShot()` renders full-resolution tiles and yields between strips, for SwiftShader or headless capture.

## Quality presets (`engine/render/presets.js`)

`createSceneRenderer(..., { quality })`, `sr.setQuality('draft'|'high'|'ultra')`, `sr.quality`. `'low'` is an alias of draft.
Shots (`renderShot({ spp, quality })`) use the current or given quality at full step caps, with every sample stochastic.
Each quality is its own program (`ENGINE_QUALITY` define). A program other than the first compiles in the background
through `renderer.compileAsync` (`KHR_parallel_shader_compile`), one program at a time; the page keeps running and keeps
showing the last ready program meanwhile (`sr.compiling = { quality, seconds, queued }`, `sr.compileMs[quality]`).
Presets give explicit budgets; the model's `scene.maxSteps` / `scene.shadowSteps` cap them (effective = min(preset, model)):

| | steps still / moving | shadow steps still / moving | AO taps | hit eps (px) still / moving | moving scale | bump | max spp |
| --- | --- | --- | --- | --- | --- | --- | --- |
| draft | 160 / 128 | 32 / 24 | 3 | 1.5 / 2.0 | 0.4 - 1 | off | 64 |
| high (default) | 400 / 240 | 64 / 40 | 5 (still: + 1 cosine AO ray per sample) | 0.75 / 1.25 | 0.5 - 1 | on | 256 |
| ultra | 400 / 240 (moving frames use high) | 64 / 40 | from the paths | 0.75 / 1.25 | 0.5 - 1 | primary hit | 1024 |

Ultra adds 2 bounces, 160 steps per bounce ray and a per-path clamp of 16. `sr.presetInfo` reports the values in effect
(`{ quality, moving, steps, shadowSteps, aoTaps, eps, scale, resScale, minScale, maxScale, internal, spp, maxSamples, strips, taa, feedback }`).

- **high**: while accumulating, each sample jitters the sun direction inside its disc (`Env.sunAngle`). The analytic
  softness is sharpened by 4x, so the average converges to an area-light penumbra. Ambient light is one cosine ray per
  sample: `engineEnvRadiance(d)` times short-range visibility over 2 x `aoRadius`. Its cosine average equals the analytic
  sky + bounce ambient used while moving. While moving, the renderer uses analytic Quilez soft shadows and tap AO.
- **ultra**: a path tracer. Primary hit, then `uBounces` (2) bounces, each picking a GGX or cosine-Lambert lobe by
  weight. Rough dielectrics (roughness > 0.6) skip the specular bounce. Russian roulette starts at the second bounce.
  Every vertex gets next-event estimation toward the jittered sun disc (and the fill light) with a near-hard shadow ray.
  Escaped bounce rays see `engineEnvRadiance`. Each path is clamped to 16. Bounce rays march the coarse pass (`gPass`
  2) with `0.4 x maxSteps`. Specular follows the GSL viewer's convention, `pi x D x Vis x F` relative to the
  `albedo x E` diffuse, and high uses the same convention.
- **Still phase**: every still phase starts at full resolution with one deterministic (non-stochastic) frame used as a
  prior (weight 2 in high, 4 in ultra); the last moving frame stays on screen until it is complete. Shots never use the prior.
- **Moving**: one deterministic sample per internal pixel (no per-frame noise) at an adaptive internal scale. With timer
  queries the scale is predicted from the GPU cost per full-resolution frame to fit 85% of `1000 / targetFps` (about 14 ms
  at 60 fps). It drops at once above 115% of that budget and climbs in steps of up to 0.1 while the predicted cost of the
  next step fits, up to 1 (full device pixel ratio). The measured cost is capped by 0.9 x the median of the last moving frame intervals at the
  current scale / area, so a timer that reads more than the whole frame interval (seen with a saturated queue) cannot
  push the scale down. Without timer queries it uses the frame interval. The hit epsilon
  scales with the internal scale so silhouettes do not change while it adapts.
- **Temporal accumulation (TAA / TAAU)** of moving frames, on by default (`opts.taa`, `sr.taa = false` turns it off and
  restores plain upscaled single samples). Each moving frame jitters its sample by a Halton (2, 3) sub-pixel offset (a
  16-frame cycle) and writes the hit distance next to the colour. A resolve pass at full output resolution then:
  - reconstructs the current frame from the 3x3 nearest samples, Gaussian-weighted by distance and by depth similarity,
    so background misses do not darken silhouettes;
  - reprojects the history through the hit distance into the previous camera (misses by direction) and samples it with
    5-tap Catmull-Rom;
  - clips the history to the neighbourhood's variance and min/max box in YCoCg, then blends.

  The current frame's weight is `1 - feedback` (`opts.taaFeedback` 0.9 for camera motion; `opts.taaFeedbackAnim` 0.75
  for 3 frames after a time, param, uniform, texture or quality change), scaled by how close the nearest sample is to the
  pixel. The weight goes to 1 when the reprojection leaves the screen or the history's surface is gone, and rises at
  silhouettes and with large motion. With camera-only motion the clip box widens with the upscale factor where the
  history's depth matches. The display shows the history. When motion starts, the still image on screen seeds the
  history, so starting an orbit does not flash. A history that converged on the final view (3 static frames) becomes the
  prior of the next still phase; otherwise the history stays on screen until the first still sample is complete.
  Resizing resets the history; a camera cut (more than ~25° or a 20% fov change) restarts it from the current frame.
  `sr.presetInfo.taa` / `.feedback` report the state, and `sr.taaMs` is the resolve pass's GPU time. Shots never use TAA.
- **Splitting still samples**: a still sample whose measured cost is over `stillBudgetMs` (45) is drawn in horizontal
  strips over several frames. This keeps the UI responsive and avoids GPU watchdog resets on weak GPUs.
- **Readouts**: `sr.gpuInfo = { renderer, vendor, slow, warning }` comes from `WEBGL_debug_renderer_info`. `slow` is true
  for integrated and software renderers (Intel, Radeon Graphics, Microsoft Basic Render, SwiftShader, llvmpipe, ...). `warning`
  reads "Running on <GPU>: set Chrome to the NVIDIA GPU in Windows Graphics settings". `sr.gpuMs` is the smoothed accumulation-pass time from
  `EXT_disjoint_timer_query_webgl2`, or null without the extension. `sr.frameMs` is the smoothed CPU frame interval.
  `sr.sampleMs` is the estimated cost of one full-resolution still sample. `sr.strips` is the current strip count.
- **Benchmark / debug knobs** (none of them change shots or the default live image):
  - `sr.pinScale = 0.75` fixes the internal scale of moving frames (adaptive scaling off); `null` restores it.
  - `sr.sync()` waits until the GPU finished all queued work (one-pixel read of the canvas).
  - `sr.debug.epsExp` (default 1) is the exponent of the internal scale applied to the moving hit epsilon.
  - `sr.debugReadAccum()` returns the last accumulation target's internal viewport as floats `{ w, h, data }` (RGBA, rows
    bottom-up; with `ENGINE_COUNT` the counts of `map()` calls).
  - `opts.defines` (or `?engdefs=NAME,NAME` in the page URL when `opts.defines` is not given) adds GLSL defines to every
    quality's program. `?engdefs=ENGINE_COUNT` is equivalent to `globalThis.__ENGINE_COUNT = true`.
    `?relax=` overrides `scene.relax` when `opts.relax` is not given.
  - `engine/tools/gpu-probe.mjs` runs a bench phase on renderers with `sr.pinScale` (scales 1 / 0.75 / 0.5, TAA on and
    off; `NOBENCH=1` skips it).
- **Tone mapping**: `sr.setTonemap('aces'|'neutral')`. The default is ACES fitted. `neutral` is Khronos PBR Neutral,
  which the GSL viewer uses.
