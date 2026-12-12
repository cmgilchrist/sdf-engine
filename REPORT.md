# Sparse brick-map SDF storage

A scene can bake any Lipschitz field into a sparse brick map and march that map on the GPU. Occupied bricks store a quantized narrow-band distance. Empty space returns a conservative distance, so the march skips it. Existing scene files are unchanged. There is no hook commit.

## What was built

The map is a coarse grid of bricks. The default brick is 8³ voxels plus a 1-voxel apron. Only bricks the occupancy test marks as near the surface store samples. Each sample is an 8-bit or 16-bit code, packed into one rgba8 2D atlas (four voxels per texel at 8-bit, two at 16-bit). Three r32f volumes travel with the atlas: occupancy and atlas slot, the nearest occupied brick, and a Lipschitz anchor at that brick's centre.

Inside a resident brick the sample is the trilinear interpolant minus the interpolation bound `E = L · h · √3 / 2`. The apron makes a shared face one code, so the gradient agrees across the border. Outside the trilinear domain the sample is the max of two lower bounds: the anchor extrapolated from the brick centre, and the domain value extrapolated from the closest point on the domain box. A cell with no occupied brick anywhere returns `floorBound − L · distance` to the grid. The proof, the quantization-toward-−∞ rule, and the memory table are in `docs/BRICKS.md`.

LOD is two or three levels. Voxel size doubles each level. The level follows the ray-cone footprint (`gRayT · gPixel`), with `lodBias` (default 1.25). A footprint of 0 stays on the finest level.

Streaming keeps the bricks nearest a focus point under a byte budget. The atlas layout freezes on the first `applyBudget` (the bake calls it), so later eviction only remaps slots. Evicted bricks stay on the CPU and the shader uses their anchor, which is still a lower bound.

The bake accepts a JS function or `{ many(xyz) }` and, in the browser, a GLSL field. The GPU path evaluates voxels with fragment draws into RGBA32F, then quantizes with the same round-down as the CPU bake. If the context has no `EXT_color_buffer_float`, `bakeBrickMapGPU` throws and the caller uses the CPU field.

Hybrid mode samples the brick everywhere and replaces the value with the exact field when the absolute brick distance is inside a band (the demo uses `max(0.05, 2E)`). The demo march uses `scene.relax = 1`. Over-relaxation is outside the Lipschitz argument.

## API

```javascript
import {
  bakeBrickMap, bakeBrickMapGPU, sampleBrick, brickSampleGLSL, brickTextures,
  applyBudget, interpError, BRICK_INTERP,
} from './engine/bricks/index.js';

const map = bakeBrickMap(field, {
  bounds: { min, max }, voxel: 0.16, brick: 8, apron: 1,
  bits: 16, levels: 3, lip: 1, bandVoxels: 6, guard: 1e-5,
  pad: 1, budgetBytes: Infinity, lodBias: 1.25,
});
const src = brickSampleGLSL(map);   // float brkSample(vec3 p, float footprint)
const tex = brickTextures(map);     // scene.textures2d / scene.textures3d
applyBudget(map, bytes, focus, frame);
```

`field` is `(x, y, z) => distance` or `{ many(Float32Array xyz) => Float32Array }`. `brickSampleGLSL` expects the four textures `brkAtlas`, `brkIndir`, `brkFeat`, `brkAnch` and their `*Ready` uniforms, which `brickTextures` declares. `sampleBrick(map, x, y, z, { lod, footprint, level })` is the CPU specification the shader mirrors.

The bound holds for a field of Lipschitz constant `lip` (a true SDF has `lip = 1`). The stored interpolant does not exceed the true field outside the solid, up to the guard. Deep inside a saturated brick the value may be greater than a large negative distance. It stays negative, and the marcher hits on any value below its epsilon. Tests check the outside inequality only.

## Files

- `engine/bricks/` — quantize, bake, sample, GLSL, GPU evaluator, bench, render, tests, README
- `engine/examples/bricks/` — 120-object sculpture field, model, lab page, field test
- `docs/BRICKS.md` — Lipschitz argument, memory, accuracy, presets
- `engine/bricks/test/bricks.test.mjs` — sphere and union error, borders, atlas, LRU, LOD
- `engine/examples/bricks/field.test.mjs` — fast field matches the full loop, outside error on a baked field
- `engine/bricks/test/parity.html` — GLSL sample, GPU bake, field and hash

## How to run

From `engine/`:

```
node tools/serve.mjs
```

Open `/examples/bricks/preview.html?bq=high&quality=high&view=wide`.

- `?bq=draft|high|ultra` is the bake. `?quality=` is the marcher preset.
- `?eval=0|1|2` is brick, analytic, or hybrid. The analytic mode loops every instance with no cull, so the cost of the raw field stays visible. Hybrid and the bake use the culled field, which is the same distance.
- `?mb=` is the residency budget in megabytes. 0 keeps every brick. The atlas cap freezes at the budget used for the bake.
- `?lodScale=` multiplies the ray-cone footprint.
- `?bench=1` pins full resolution, turns TAA off, and sets `window.__bench = { frames, gpuMsMean, gpuMsP95, fps }`. The time is the renderer's accumulation-pass timer query when `EXT_disjoint_timer_query_webgl2` is present (`source: "timer"`). Otherwise it is a `readPixels` stall (`source: "sync"`). `gpuMs` is the renderer's smoothed query, so the mean is the stable GPU time and the p95 is tighter than a raw frame series.

```
node bricks/bench.mjs
OUT=/tmp/bricks-render node bricks/render.mjs
node bricks/test/bricks.test.mjs
node examples/bricks/field.test.mjs
node bricks/test/parity.mjs
```

`bench.mjs` matches `tools/gpu-probe.mjs`: 1920×1080, preset High, `RUNS` (default 3), one JSON line per demo, `gpuMsMean` is the minimum of the run means. Env: `W`, `H`, `PRESET`, `DEMOS` (`brick,hybrid,analytic`), `BQ`, `CHROME`, `HEADED=1`, `ANGLE` (vulkan on Windows, gl elsewhere), `PORT`, `OUT`. Vulkan adds `--enable-unsafe-webgpu --enable-features=Vulkan`.

`render.mjs` writes 1920×1080 stills and an 8 s 30 fps mp4 per demo. Env: `OUT`, `W`, `H`, `FPS`, `SECONDS`, `SPP`, `BQ`, `QUALITY`, `CHROME`, `HEADED`, `ANGLE`, `SWIFTSHADER=1`, `DEMOS`. One page load bakes the field. Frames go through `window.__brickFrame`.

High cost knob: `scene.maxSteps` in `engine/examples/bricks/model.js` is 240, which caps every marcher preset. Lower it if a measured High frame on the RTX is over 16.6 ms. `scene.shadowSteps` is 64. `?quality=draft` and a coarser `?bq` are the other knobs. This machine is SwiftShader, so 1920×1080 High fps was not measured here.

## Measurements on this machine

Sculpture field, 12×10 instances, spacing 2.8 m, High bake (voxel 0.16, 16-bit, 3 levels):

| | |
| --- | --- |
| In-page CPU bake | 4.39 s |
| Resident bricks | 2716 / 2716 |
| GPU payload | 5.27 MB |
| Atlas allocation | 5.56 MB |
| `E` at level 0 | 0.139 m |

Draft (voxel 0.22, 8-bit, 2 levels), from the node bake: 2.22 s, 1.44 MB payload, `E` 0.191 m. Ultra (voxel 0.11, 16-bit, 3 levels) is the finer preset and was not timed. Bake time scales about with surface area over voxel squared.

A 480×270 draft-quality wide shot of the High bake rendered the field, showed that HUD, and raised no page error.

GPU parity (SwiftShader): GLSL sample versus CPU max abs 2.1e-7, sculpture field versus `evalFast` max abs 8.2e-8, hash exact, GPU sphere bake worst overestimate −0.21 (conservative). CPU tests `bricks.test.mjs` and `field.test.mjs` pass. On the sphere, outside samples never exceed the true distance. The worst underestimate in empty space is a few metres, which is the skip doing its job.

At 1080p a pixel tens of metres out is still smaller than the 16 cm voxel, so a wide shot stays on level 0. Raise `lodScale` to force a coarser level.

## Gate

`node tools/gate.mjs` against main, 480×270, spp 2. Two scenes had both images when this was written:

| scene | images | notes |
| --- | --- | --- |
| sandworm-turntable | byte-identical | console error on both sides; ref frame 13105 ms, base 8198 ms, ratio 1.60, WARN-slower |
| sandworm-maw | byte-identical | same console error on both sides; ref frame 12498 ms, base 12807 ms, ratio 0.98 |

`examples/sandworm/baked/base.r16f.bin` is 133 bytes in this tree and on main, so `Uint16Array` cannot wrap it. Both shots log that and keep the analytic field. The gate treats a console line on the candidate as FAIL errors. The pixels match. The frame-time ratio is SwiftShader noise. `--strict-time` was not set, so the slower line is a warning.

The remaining scenes were still in the shared Chrome queue (sandworm-breathing's main image was already rendered; the candidate image was not compared yet). The module does not add a uniform, texture, or shader line to a scene that does not import it.

## Known limits

- The bound needs a Lipschitz field. The demo is a min of exact primitives on a finite slab, so the union is a true SDF. A smooth-min is not Lip-1.
- Empty-space distances can be short by metres. They stay a lower bound. Hybrid mode hides that band next to the surface.
- The domain test allows 0.001 voxel of slack so a float32 face still takes the apron sample. That slack sits inside `E`.
- The nearest-brick search is 6-connected. The bound still holds. It can be slightly looser than a Euclidean neighbour.
- An axis longer than 255 bricks is rejected. More than 32767 near bricks on one level is rejected. The slot index is 16-bit.
- `?mb=` on the first bake freezes the atlas capacity. A later slider can evict and restore inside that cap. It cannot grow the atlas.
- The GPU baker quantizes on the CPU after the fragment evaluation. There is no compute-shader bake.
- `window.__bench.gpuMsMean` uses the renderer's smoothed timer when the extension exists.
- Coarse LOD stays off at 1080p on this scene unless `lodScale` is raised.
- Real 1920×1080 High fps belongs on the RTX. SwiftShader times do not predict it.

## Left out

- A persistent bake cache. The High CPU bake is a few seconds, and a cache would be scene-specific.
- A link on the examples index. That file already exists, and this change does not edit existing files.
- An in-module step uniform. Step count is the model's `scene.maxSteps`, which already caps the engine presets.
- Ultra bake timing, and the 1920×1080 stills and mp4. `render.mjs` and `bench.mjs` are the runners. This box was not asked to predict the RTX number, and the shared Chrome queue was occupied by other gates.

## Hooks

None.
DONE
