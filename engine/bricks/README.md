# engine/bricks

Sparse brick-map storage for a Lipschitz signed-distance field. Occupied bricks (8³ voxels plus a 1-voxel apron) hold a quantized narrow-band distance. Empty space returns a conservative distance, so a sphere tracer can skip it. The map is a scene primitive: trilinear samples inside a brick, the same codes across a shared face, two or three LOD levels chosen by the ray-cone footprint, and an LRU residency cap when the scene is larger than the texture budget.

The proof of the bound, the byte counts, and the presets are in [docs/BRICKS.md](../../docs/BRICKS.md).

```js
import { bakeBrickMap, sampleBrick, brickSampleGLSL, brickTextures, applyBudget } from './index.js';

const map = bakeBrickMap((x, y, z) => Math.hypot(x, y, z) - 1, {
  bounds: { min: [-2, -2, -2], max: [2, 2, 2] },
  voxel: 0.1, brick: 8, apron: 1, bits: 16, levels: 3, lip: 1,
});
sampleBrick(map, 0.2, 0.4, 0);                 // <= the true distance outside the solid
const src = brickSampleGLSL(map);              // float brkSample(vec3 p, float footprint)
const tex = brickTextures(map);                // scene.textures2d / scene.textures3d
applyBudget(map, 2 * 1024 * 1024, [0, 0, 2], frame);
```

`bakeBrickMap` accepts `(x, y, z) => d` or `{ many(xyzFloat32) => distances }`. Distances must be Lipschitz with constant `lip` (a true SDF has `lip = 1`). `bakeBrickMapGPU(gl, { glsl, fn, ...opts })` evaluates that GLSL field on the GPU (`float fn(vec3 p)`) and quantizes with the same round-down. It throws if the context cannot render to `RGBA32F`; the caller bakes on the CPU.

`brickSampleGLSL` reads four textures declared by `brickTextures`:

| texture | format | meaning |
|---|---|---|
| `brkAtlas` | rgba8 2D | packed codes, 4 voxels per texel at 8-bit, 2 at 16-bit |
| `brkIndir` | r32f 3D | 0 empty, −1 interior, −2 evicted, >0 atlas slot + 1 |
| `brkFeat` | r32f 3D | packed coordinate of the nearest occupied brick |
| `brkAnch` | r32f 3D | empty cell: the field at the cell centre. Otherwise the anchor of the nearest occupied brick |

LOD levels are stacked on Z. The atlas layout is frozen on the first `applyBudget` (the bake calls it), so later eviction changes which slots are live and does not change the GLSL constants. A grid axis above 255 is rejected: the packed coordinate has to stay exact in float32.

The sampler returns a lower bound outside the solid. Deep inside a saturated brick it may be greater than the true (large negative) distance; it stays negative, and the marcher treats any value below its epsilon as a hit. Set `scene.relax = 1`. Over-relaxation is not covered by the bound.

`brkSampleTight(p, footprint)` is the same field with the surface on the interpolant's zero set (no `E` fattening). Draw with it; keep `brkSample` where the proven bound matters. An empty cell returns `f(centre) − L·|p − centre|`, which is positive on the whole cell, so open air never reads as a hit. Outside the brick grid the sampler has no data and its bound goes negative: clip rays to the baked bounds (`sceneBounds`).

## Self-check

`probeBrickMap(map, { glsl, fn, camera, bounds, tight })` (browser) sphere-traces the brick sampler and the exact GLSL field on a small frame in its own WebGL2 context, with the map's real textures, and returns numbers: `hitBrick`, `hitExact`, `maskDiff`, `surfErrMean`, `surfErrMax` (exact distance at the brick hit points), `overMax` (conservative sample at exact hit points, must be ≤ 0), and `ok` / `why`. `bakeBrickMapGPU` takes `verify: (x, y, z) => d` and throws when the GPU evaluator differs from that CPU reference, so the caller falls back to the CPU bake. `compareMaps(a, b)` compares two bakes brick by brick.

The demo page fills `window.__brickCheck` before `__brickReady` and shows it in the HUD. `window.__brickProbe()` adds an engine render of brick against a reference mode on a 192×108 frame (`image.meanAbs`, 0..255). `render.mjs` and `bench.mjs` print it as a `CHECK` line and exit 2 when it fails. `?bake=auto|gpu|cpu|both` picks the bake path; `both` adds the CPU-vs-GPU comparison to the check.

```
flock /tmp/sdf-chrome.lock node engine/bricks/test/gpubake.mjs   # GPU evaluator and bake against the CPU bake
```

## Tests

```
node engine/bricks/test/bricks.test.mjs
node engine/examples/bricks/field.test.mjs
flock /tmp/sdf-chrome.lock node engine/bricks/test/parity.mjs
```

The first two are pure node. The third needs headless Chrome (SwiftShader is enough) and checks that the GLSL sample matches the CPU sample, that a GPU bake stays conservative, and that the sculpture-field hash matches. On SwiftShader the sample agreed to 2.1e-7 and the field to 8.2e-8.

## Demo, bench, render

The sculpture plaza (32 × 32 = 1024 procedural composite sculptures on a 92 m slab, every instance derived from a cell hash) lives at `engine/examples/bricks/preview.html`.

```
node engine/tools/serve.mjs
# http://127.0.0.1:5178/examples/bricks/preview.html
```

`?bq=draft|high|ultra` is the bake. `?quality=` is the marcher preset. `?eval=0|1|2` is brick, analytic, or hybrid. `?mb=` is the residency budget in megabytes (0 keeps every brick). `?lodScale=` multiplies the ray-cone footprint so coarser bricks engage earlier. `scene.maxSteps` in the example model caps every preset (240). `?bench=1` pins full resolution, turns TAA off, and sets `window.__bench = { frames, gpuMsMean, gpuMsP95, fps }`. The GPU figure is the renderer's timer-query accumulation time when `EXT_disjoint_timer_query_webgl2` is present, otherwise a `gl.readPixels` stall (`source` says which).

```
node engine/bricks/bench.mjs          # JSON lines, 1920×1080, RUNS (default 3), min of means
OUT=/tmp/bricks-render node engine/bricks/render.mjs   # PNG stills and an 8 s mp4 per demo
```

`bench.mjs` uses the same Chrome launch as `tools/gpu-probe.mjs` (Vulkan on Windows, `HEADED=1`, `CHROME`). `render.mjs` bakes once per demo and draws frames through `window.__brickFrame`.
