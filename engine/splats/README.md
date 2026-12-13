# engine/splats

Gaussian-splat backdrop for the SDF raymarcher. A scene supplies a cloud and a transform. The module loads it, sorts it, and depth-composites it over the raymarch. It does not know about any particular scene.

Splats are screen-space quads (two triangles per gaussian), the usual 3D Gaussian Splatting raster. That is not a mesh of the scene. The SDF field is still sphere-traced; nothing here triangulates it. With no compositor constructed, the module costs nothing.

## Load

```js
import { parseGaussian, loadGaussian, writeSplat, decimate, fitCount } from './format.js';
```

| File | Layout |
|---|---|
| `.ply` | Binary little-endian, big-endian, or ASCII. Properties by name: `x y z`, `scale_0..2` (natural log), `rot_0..3` (w, x, y, z), `opacity` (logit), `f_dc_0..2`, optional `f_rest_*`. Degree follows the rest count: 0 / 9 / 24 / 45. `f_rest` is channel-major (all R, then G, then B). |
| `.splat` | 32 bytes, little-endian: float32 xyz, float32 linear scale xyz, uint8 rgba, uint8 quaternion wxyz packed as `round(q * 128 + 128)`. RGB is the degree-0 colour `0.5 + 0.282095 * f_dc`. Higher bands are dropped. |

Quaternions are stored internally as `[x, y, z, w]`, the same convention as `engine/scene/quat.js`. A non-3DGS ply (no `f_dc`) is read as linear scale, 0..1 or 0..255 opacity, and `red/green/blue`.

```bash
node engine/splats/ply-to-splat.mjs in.ply out.splat [--crop minx,miny,minz,maxx,maxy,maxz] [--stride K] [--voxel S] [--max N]
```

Crop, then stride over the survivors, then one splat per voxel (highest opacity), then a hard cap by opacity.

`syntheticRoom(count, seed)` builds a deterministic room so the repo does not carry a capture: plank floor and rug with the props' baked shadows, wainscot walls, a window, a skylight, pictures, a sideboard, a lamp, a bench, a column and two plants. Gaussian size follows the count (sigma = 0.62 · sqrt(area / n)), so surfaces stay closed from a few thousand splats to a million.

## Place

```js
import { makeTransform, fitGround, transformPoint } from './transform.js';

const tr = makeTransform({ scale: 1, rotation: [0, 0, 0, 1], translation: [0, 0, 0], frame: 'y-up' });
// frame: 'y-down' is 180° about X, so a COLMAP / 3DGS Y-down capture stands up in this engine.
const { groundY, translation } = fitGround(cloud, tr, { percentile: 0.02, targetY: 0 });
```

The transform is a uniform. The cloud is not rewritten when the camera or the alignment changes.

## Draw

```js
import { createSplatCompositor, splatPreset } from './index.js';

const comp = createSplatCompositor(THREE, renderer, { preset: 'high' });
comp.setCloud(fitCount(cloud, comp.preset.maxSplats));
comp.setTransform(tr);
comp.setSort('worker'); // 'worker' (default) | 'sync' | 'gpu'
```

The scene renderer must be created with `{ depthExport: true }`. After `sr.render()` (or `sr.renderShot`) returns:

```js
comp.composite(sr.depthExport(), camera, { exposure, vignette, grainSeed });
```

`depthExport()` is null unless that option is set, and the option adds no passes of its own. See the hook commit listed in `REPORT.md`.

Shaders are GLSL ES 3.00 and do not include a `#version` line. `RawShaderMaterial` with `glslVersion: GLSL3` prepends `#version 300 es` itself.

Each gaussian is projected with the EWA Jacobian (`project.js`, the same math as `splat.glsl.js`): view-space covariance, a 0.3px low-pass on the diagonal, and a quad along the covariance's eigenvectors that reaches the radius where alpha is 1/255 (at most `sigma` standard deviations). A footprint over `maxRadius` has its eigenvalues clamped, so the quad edge never cuts a gaussian. Splats nearer than 0.2 m are culled and fade in up to 0.6 m. The fragment is kept when its ray distance is in front of the SDF hit (`tSplat <= tSdf * (1 + slope) + bias`), or when the ray missed (`tSdf` above ~2.9e4). Survivors blend front-to-back, premultiplied, into a half-float target when `EXT_float_blend` is present (full float if the half-float target is incomplete). Without that extension the accumulation target is 8-bit and values above 1 clip. The combine pass is `splat + sdf * (1 - a)`, then the engine's ACES or PBR Neutral curve, gamma 2.2, the SDF grain (in the colour target's alpha), and the same dither as the display pass. Vignette is applied only to the splat term; the raymarch has already vignetted the SDF colour. Exposure is multiplied onto the splat only.

Sort is a 16-bit view-depth radix (0.05..200 m, about 3 mm) in a worker, one sort in flight, camera updates coalesced. The first frame and `sortSync()` (shots) sort on the caller. `?sort=gpu` runs the same bitonic compare as `bitonicSort()` in fragment passes. It needs `EXT_color_buffer_float`. At a million splats that is about 210 passes, so it is not the frame-rate path.

## Presets

| | draft | high | ultra |
|---|---|---|---|
| splats | 100k | 1M | 1M |
| SH degree | 0 | 1 | 3 |
| max radius (fraction of frame height, at most 1024 px) | 0.25 | 0.5 | 1 |
| sigma | 2.4 | 3.33 | 3.33 |
| sort hold | 120 ms | 0 | 0 |
| depth bias / slope | 4 mm / 0.002 | 2 mm / 0.001 | 1.5 mm / 0.0008 |
| SDF scale while moving | 0.75 | 1 | 1 |

High is the knob for a 16.6 ms frame at 1920×1080. Splats always raster at the canvas size. `sdfScale` is only the raymarch's moving internal resolution (`sr.pinScale`).

SH above degree 0 is evaluated per gaussian (the vertex), not per pixel. View direction is `normalize(worldPos - camera)`.

## Run

```bash
node tools/serve.mjs
# http://127.0.0.1:5178/examples/splats/preview.html
#   ?quality=draft|high|ultra  ?count=  ?sort=worker|gpu|sync
#   ?splat=path.ply  (or drop a .ply / .splat on the page)
#   ?splats=0  ?frame=y-down  ?scale=  ?yaw= ?pitch= ?roll=  ?tx= ?ty= ?tz=
#   ?bench=1   writes window.__bench = { frames, gpuMsMean, gpuMsP95, fps }
#   ?shot=room&t=0.4&spp=8&w=1920&h=1080

node engine/splats/test/splats.test.mjs
node engine/splats/bench.mjs          # W H PRESETS COUNT RUNS HEADED CHROME ANGLE
node engine/splats/render.mjs         # OUT W H SECONDS FPS SPP COUNT QUALITY VIEWS NAME
#   SPLAT=<path or url> FRAME SCALE YAW PITCH ROLL TX TY TZ GROUND CAM=px,py,pz,tx,ty,tz[,fov]
```

The bench page orbits with the preset's `pinScale`, one 1/60 s step per frame. A sample is a frame that drew. GPU time is the sum of the raymarch timer, the TAA timer, and the splat timer (`EXT_disjoint_timer_query_webgl2`) when a new query result has landed. Otherwise that frame is timed submit-to-done (`sr.sync()`). `bench.mjs` prints one JSON line per preset: the runs, and the minimum of the means.

`render.mjs` loads the page once, writes `splats-room.png`, `splats-close.png`, `splats-wide.png`, and an orbit `splats-orbit.mp4` (ffmpeg, 30 fps, 8 s unless overridden). With `SPLAT=` it renders a `.splat` / `.ply` capture instead (files are named `capture-*`). Each still prints a `CHECK` line from `compositor.selfCheck(camera)`: index mismatches, position error, visible fraction and mean radius on the GPU against the CPU, and the splat coverage. The script exits 5 when a check fails. See `docs/SPLATS.md` (Precision and the self-check).

## Limits

Splats do not cast or receive SDF shadows, and they are not in the field. `.splat` drops SH above degree 0. The sort key is 16-bit on the CPU path. The GPU bitonic path is optional. A software GL (SwiftShader) checks correctness only; it does not predict the NVIDIA RTX PRO 4000 Blackwell Laptop GPU frame time.
