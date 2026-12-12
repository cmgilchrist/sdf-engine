# Module report: material layer (`engine/matlayer`, demo `engine/examples/materials-showcase`)

Branch `feat/materials` off main 55c1222. No hook commits: no existing engine file was edited. The only existing file
touched is `NOTICE` (a section appended for the Poly Haven textures; everything above it is unchanged).

## What was built

A generic, opt-in material layer that wraps any scene model without editing it. `layer.apply(model)` returns a new
model whose GLSL contains the original source under renamed entry points plus generated code; scenes that do not call
it get the same program text as before.

| # | requirement | status | where |
|---|---|---|---|
| 1 | Triplanar PBR, no UVs: base colour, roughness, normal, height, AO; texture arrays; mip / anisotropy-aware LOD; sharpness | done | `surface.glsl.js` (`ml_triplanar`, `ml_footprint`), `textures.js`, `M.pbr()` |
| 1 | Six CC0 sets from Poly Haven at 1k, NOTICE section, assets README | done, 3.1 MB | `engine/matlayer/assets/` |
| 2 | Procedural: 3D value / gradient / simplex noise, fBm, Worley (F1, F2-F1, edges); node API compiled to GLSL | done | `noise.glsl.js`, `nodes.js` |
| 3 | Wear from the SDF: curvature, engine AO, edge chips, cavity grime, gravity streaks; masks blend layered materials | done | `ml_curvature`, `M.edgeWear / cavity / streaks / settle`, `M.blend` |
| 4 | Box-projected decals in world or link space, procedural decal images, normal-angle fade | done | `ml_decal`, `layer.decal / frame / setFrame`, `decals.js` |
| 5 | Micro-displacement with a known Lipschitz bound, step scaling, bounding shell, documented | done | `displace.js`, `layer.displace`, docs/MATERIALS.md |
| 6a | Gallery: PBR sets, procedural, wear, decals, micro-displacement | done | `gallery.model.js` |
| 6b | Existing examples re-skinned without editing their files: sandworm + primitives; before / after stills | done | `reskin-sandworm.js`, `reskin-primitives.js`, `shots/` |
| - | Materials only at the final hit; zero cost when not used | done | see "How it plugs in" and "Gate" |
| - | Bench page + `bench.mjs`, `render.mjs`, quality knobs, tests, docs | done | below |

### How it plugs in (no engine edits)

- The wrapped GLSL sits between `#define map mlBaseMap` / `#define material mlBaseMaterial` and their `#undef`s. A new
  `map()` adds the optional displacement; a new `material()` runs the original, then the compiled graphs and decals.
- The engine already calls `material()` once per pixel after the march (hybrid state 6; the path tracer's primary
  hit), so the layer inherits "evaluate at the final hit". Nothing of the layer runs in the march loop except the
  displacement, and that only inside its shell.
- Shading normal: the engine's `material(id, p, n, m)` takes `n` by value and `Mat` has no normal. The wrapper ends
  with `#define material(ID, P, N, M) mlMaterialN(ID, P, N, M)`, so the pipeline's two call sites pass their local `n`
  to an `inout` parameter. This relies on those call sites passing an lvalue; `normalHook: false` turns it off. If the
  engine refactor changes the call, the clean replacement is a normal field in `Mat` (noted in docs/MATERIALS.md).
- Texture arrays are added to `sr.uniforms` on the first `onFrame()` (before the first draw); link frames go through
  `scene.uniforms`.

### Techniques

- Triplanar: two RGBA8 arrays (sRGB colour + height; normal xy + roughness + AO), one layer per set, hardware REPEAT,
  full mip chains, 8x anisotropy. LOD comes from analytic ray differentials on the tangent plane fed to
  `textureGrad`, because screen derivatives are meaningless inside the ray state machine. Whiteout normal blending.
  Planes under a weight threshold are skipped.
- Procedural noise uses an integer PCG hash (same pattern on every GPU). Every fractal is band-limited by the pixel
  footprint, the analytic counterpart of mip mapping.
- Curvature = Laplacian / |gradient| of the wrapped field from 4 tetrahedral taps and the centre, times the tap
  radius. Dividing by the gradient makes it independent of the field's local scale, which matters for the sandworm's
  under-estimating field. One call site for all materials.
- Displacement `f = d - A g`, `L = Ld + A Lip(g)`, step `f / L` inside the shell, `d - A gMax` outside it (pattern
  not evaluated). Each pattern states its range and a proven Lipschitz constant; the tests measure both.

## API (short; full reference in docs/MATERIALS.md)

```js
import * as M from '../../matlayer/index.js';
const layer = M.createMaterialLayer({ curvatureRadius: 0.004 });
const paint = M.surface({ albedo: '#b23a1c', roughness: 0.36, bump: { height: M.fbm({ scale: 420 }), amount: 1.2e-5 } });
layer.assign({ id: 4 }, M.blend(paint, M.pbr('cast_iron', { tile: 0.35 }), M.edgeWear({ amount: 0.55 })));
layer.displace({ id: 5 }, M.displace.knurl({ count: 44, lead: 0.0045, rMin: 0.02 }), { amplitude: 4.5e-4 });
layer.decal({ image: 'warning', center: [0, 0.07, 0.07], normal: [0, 0, 1], size: [0.09, 0.045, 0.05] });
const model = layer.apply(baseModel);          // baseModel is untouched
await layer.load({ THREE });                   // texture arrays
createRayLab({ model, onFrame: model.onFrame, views });
```

- Nodes: inputs `P, Nrm, up, upVec, curvature, ao, dist, footprint, baseId, time, param(name), base()`; math; noise
  `noise, fbm, ridged, worley, warp`; wear masks `edgeWear, cavity, streaks, settle`; materials `surface, pbr, blend,
  get`; `glsl()` escape hatch.
- Layer: `assign, displace, decal, frame, setFrame, updateFrames, compile, wrapGlsl, apply, load, attach, onFrame`.
- Displacement patterns: `cast, knurl, weld, grooves, custom` (+ `displacementBound`, JS mirrors).
- Decal images: `warning, emblem, scale, stencil, plate`, or your own through `createPainter`.
- Quality knobs per preset (`QUALITY_KNOBS`, override in `createMaterialLayer({ quality })`): `triMinWeight, lodBias,
  octaveDrop, curvature, bump, displace, displaceShadows, decals`.

## Files

```
engine/matlayer/
  index.js  layer.js  nodes.js  noise.glsl.js  surface.glsl.js  displace.js  decals.js  textures.js  README.md
  assets/   six sets x {color,normal,arm,height}.jpg, manifest.json, sets.js, README.md
  test/     matlayer.test.mjs (CPU), gpu.test.mjs (headless Chrome)
  bench.mjs render.mjs
engine/examples/materials-showcase/
  index.html preview.html preview.js bench.js gallery.model.js reskin-sandworm.js reskin-primitives.js
  shots/    before / after stills        media/   videos
docs/MATERIALS.md
NOTICE      (section appended)
```

## How to run

```sh
cd engine
node tools/serve.mjs            # http://localhost:5178/examples/materials-showcase/preview.html?demo=gallery
                                #   demo=gallery | sandworm | primitives, &before=1 (no layer), &quality=draft|high|ultra, &tex=512
node matlayer/test/matlayer.test.mjs      # CPU tests
node matlayer/test/gpu.test.mjs           # compiles and renders every demo / preset in headless Chrome
```

Bench (RTX): `cd engine && HEADED=1 BEFORE=1 node matlayer/bench.mjs`. Prints one JSON line per demo / preset:
`gpuMsMean` (min of the means of `RUNS`=3 runs), `gpuMsP95`, `fps`, at 1920x1080 High. `BEFORE=1` adds a line per demo
without the layer, so the layer's cost is the difference. Env: `W H DEMOS PRESETS RUNS FRAMES WARM VIEW TIMEOUT OUT
ANGLE CHROME PORT ML TEX`. The page is `preview.html?demo=<d>&bench=1`: every frame is a moving frame (animation + slow
orbit), internal scale pinned to 1, TAA on; one timer query wraps the whole `sr.render()`;
`window.__bench = { done, frames, gpuMsMean, gpuMsP95, gpuMsMin, fps, submitFps, method, quality, w, h, scale, gpu }`.

Render (RTX): `cd engine && GPU=1 OUT=<dir> node matlayer/render.mjs` writes 1920x1080 stills
(`<demo>-<view>.png`, `-before.png`, `-before-after.png`) and an 8 s, 30 fps `<demo>.mp4` per demo. Env:
`W H SPP VSPP SECONDS FPS DEMOS STILLS VIDEO BEFORE QUALITY JOBS CHROME HEADED`. Without `GPU=1` it uses SwiftShader.

Tuning High to 16.6 ms after measurement: `createMaterialLayer({ quality: { high: { ... } } })`. In rising order of
visual impact: `triMinWeight` up (fewer fetches), `displaceShadows: 0`, `lodBias` up, `octaveDrop: 1`, `bump: 0`,
`curvature: 0`. `&tex=512` halves the texture arrays. The same knobs can be tried without code edits: page `&ml=curvature:0,bump:0`,
bench `ML=curvature:0,bump:0`.

## Gate results (existing scenes vs main 55c1222)

`node tools/gate.mjs --base <main checkout>/engine --overlay <dir with node_modules>` on this box (SwiftShader, 480x270,
2 spp). All 18 scenes are pixel-identical to main: mean|d| 0.000 and 0.000 % of pixels off by more than 16, every scene.
This is by construction: `git diff 55c1222 -- <existing files>` shows only the 23 lines appended to `NOTICE`.

The gate's own verdict is `GATE FAIL (7/18)`, and all seven are the `errors` criterion, not pixels: the four sandworm
and three worldbench scenes log one console error each, `scene.textures3d.swBaseTex: loading .../baked/base.r16f.bin
failed`. That file is a git-lfs pointer (133 bytes) on this box, in main as well, so the same error occurs without my
branch. On a machine with the LFS object the gate should pass outright; that run is still to do.

| scene | mean abs diff | px > 16 (%) | this tree ms | main ms | ratio | gate |
|---|---|---|---|---|---|---|
| sandworm-turntable | 0.000 | 0.000 | 3536 | 3595 | 0.98 | errors (LFS texture) |
| sandworm-maw | 0.000 | 0.000 | 5622 | 7770 | 0.72 | errors (LFS texture) |
| sandworm-breathing | 0.000 | 0.000 | 7357 | 6506 | 1.13 | errors (LFS texture) |
| sandworm-swallow | 0.000 | 0.000 | 9081 | 9681 | 0.94 | errors (LFS texture) |
| chase-follow-6 | 0.000 | 0.000 | 6823 | 8881 | 0.77 | PASS |
| chase-follow-12 | 0.000 | 0.000 | 3640 | 3820 | 0.95 | PASS |
| chase-follow-14 | 0.000 | 0.000 | 5359 | 4085 | 1.31 | PASS |
| chase-wide-3 | 0.000 | 0.000 | 2427 | 2344 | 1.04 | PASS |
| chase-wide-15 | 0.000 | 0.000 | 5046 | 4932 | 1.02 | PASS |
| chase-director-9 | 0.000 | 0.000 | 3620 | 3618 | 1.00 | PASS |
| chase-director-13 | 0.000 | 0.000 | 6527 | 5567 | 1.17 | PASS |
| chase-director-15 | 0.000 | 0.000 | 4722 | 3576 | 1.32 | PASS |
| creature-follow | 0.000 | 0.000 | 10703 | 11837 | 0.90 | PASS |
| creature-wide | 0.000 | 0.000 | 6918 | 4517 | 1.53 | PASS |
| primitives-library | 0.000 | 0.000 | 1437 | 1806 | 0.80 | PASS |
| worldbench-follow | 0.000 | 0.000 | 36555 | 25448 | 1.44 | errors (LFS texture) |
| worldbench-wide | 0.000 | 0.000 | 91606 | 53736 | 1.70 | errors (LFS texture) |
| worldbench-sculpt | 0.000 | 0.000 | 114759 | - | - | errors (LFS texture) |

Speed: the ms columns are per-sample times on a software renderer shared with other jobs (load average 30 to 110
during the run). Ratios scatter from 0.72 to 1.70 for byte-identical programs, so they carry no information; the
evidence for "keeps its speed" is that the program text of every existing scene is unchanged
(`matlayer.test.mjs` also checks that a model built without the layer contains no layer code).

## Media in the repo

`engine/examples/materials-showcase/shots/` (JPEG copies of `render.mjs` output, rendered here on SwiftShader):

| file | what | size, spp |
|---|---|---|
| `gallery-gallery.jpg`, `-pbr`, `-procedural`, `-wear`, `-decals`, `-displace`, `-housing` | gallery views | 1920x1080, 6 spp |
| `gallery-gallery-before-after.jpg`, `gallery-wear-before-after.jpg` | bare scene (left) vs layer (right) | 2 x 1920x1080, 6 spp |
| `primitives-library-before-after.jpg`, `primitives-blends-before-after.jpg` | primitives example before / after | 2 x 1280x720, 4 spp |
| `sandworm-turntable-before-after.jpg`, `sandworm-maw-before-after.jpg` | sandworm example before / after | 2 x 960x540, 4 spp |

`media/`: `gallery.mp4`, `primitives.mp4` (480x270, 6 s, 30 fps, 1 spp per frame) and `sandworm.mp4` (384x216, same length). These are small because a
1080p sandworm still takes over 30 minutes on this shared software renderer; `render.mjs` produces the full 1920x1080
stills and 8 s videos on a real GPU (`GPU=1`), which is still to run.

## Cost notes from this box (not a prediction for the RTX)

Per shaded pixel the layer adds: 2 texture fetches per used triplanar plane and per `pbr()`; the noise the graph
asks for; 4 evaluations of each bump height graph; and, when a material reads `curvature`, 5 evaluations of the wrapped
`map()`. The last one is the item to watch on scenes with an expensive field. Sandworm turntable, 320x180, one sample,
programs compiled, SwiftShader under load:

| variant | draft ms | high ms |
|---|---|---|
| without the layer (`&before=1`) | 2067 to 2682 | 3061 |
| with the layer | 3841 | 4967 |
| with the layer, `&ml=curvature:0` | 2662 | not run |

So on this renderer nearly all of the re-skin's cost is the curvature taps, and it is large (+60 to +85 %). The
"without" number moved by 30 % between two runs, so treat these as rough. SwiftShader evaluates branches for whole
pixel groups, so it overstates this; on the RTX I expect the taps to cost about as much as the engine's 4 normal taps
plus AO taps do, but that is an estimate, not a measurement. If the sandworm re-skin misses 16.6 ms, measure with
`BEFORE=1 node matlayer/bench.mjs` and `ML=curvature:0 node matlayer/bench.mjs`; with curvature off, the wear masks fall
back to AO, noise and gravity. The gallery and the primitives re-skin use cheap fields, and the gallery floor (most of
its pixels) takes no curvature taps.

## Known limits

- Not measured on a real GPU. This box only has SwiftShader, so all fps numbers are still to come from `bench.mjs` on
  the RTX. The bench script was smoke-tested here at 320x180 only.
- WebGL2 only. The layer is GLSL ES 3.00 strings; it is not wired to the WebGPU path the other worker is building. The
  bench page uses `EXT_disjoint_timer_query_webgl2` (fallback: submit-to-done through `sr.sync()`).
- The shading-normal route is a preprocessor macro over the engine's `material()` call (see above). It works for the
  hybrid and the path-traced programs today; it depends on those two call sites.
- One metalness value per PBR set (the packed arrays keep roughness and AO, not the metal channel).
- The "brushed steel" slot is Poly Haven's Corrugated Iron 02 (slug `corrugated_steel`): the library has no flat
  brushed steel. The gallery's brushed plates are procedural instead.
- Displacement is selected by the nearest wrapped id. Along a seam with a different id the bound can be exceeded by at
  most the amplitude (documented in `displace.js`). Displacement fades out when the amplitude falls under a third of a
  pixel.
- Rotating parts need a frame or a local position node, or world-space noise swims through them. The primitives
  re-skin uses the wrapped model's own `sdl_local()`; its PBR floor and pedestals are static.
- AO-driven masks (`cavity`) show sample noise in low-spp stills, because the engine jitters its AO taps while
  accumulating; it converges with spp and is stable in moving frames.
- Decals are an unrolled list: every matching pixel tests every decal box. Fine for a handful.

## Left out

- Stochastic (hex-tile) texture de-tiling and height-weighted triplanar seams: not needed at gallery scale.
- A WGSL port of the layer.
- Per-texel metalness (would need a third array or a repack).

## Verification done here

- `node engine/matlayer/test/matlayer.test.mjs`: 43 checks pass (opt-in, compiler, pattern ranges and Lipschitz bounds,
  displaced field never exceeds the brute-force distance, decal rows and painter).
- `node engine/matlayer/test/gpu.test.mjs`: all cases pass on SwiftShader: gallery in draft / high / ultra, gallery
  decals, primitives and sandworm in high; each compiles, renders and differs from the un-skinned scene. Run per case, not
  as one invocation.
- Live moving frames (TAA, animation, drum decals riding the link) checked once at 640x360.
- `bench.mjs` smoke-tested at 320x180 with SwiftShader (it reports `timer-query`; fps is capped by the GPU rate).
- `render.mjs` produced the media above. Under load, 1080p and 720p sandworm stills hit its 30 minute per-shot timeout, so
  the sandworm pairs were rendered at 960x540 through `tools/gate-shot.mjs`.

Commits: 14fe7b0 (assets + NOTICE), 27ebac1 (module, showcase, tests, docs), 1be9b63, 45d8eaa, and the commit carrying
this report.

DONE
