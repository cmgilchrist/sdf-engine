# engine/matlayer — material layer

Opt-in material layer for SDF surfaces: triplanar PBR texture sets, node-style procedural materials compiled to GLSL,
wear masks driven by the distance field (curvature, AO, gravity), box-projected decals and bounded micro-displacement.
`layer.apply(model)` returns a new scene model; the wrapped model and the engine are not edited, and scenes that do not
use the layer get no layer code. Everything runs in `material()` at the final hit (once per pixel); only
micro-displacement touches `map()`, inside its shell. WebGL2 / GLSL ES 3.00.

| file | what |
|---|---|
| `index.js` | barrel: the node API (`export * from nodes.js`), `createMaterialLayer`, `QUALITY_KNOBS`, `decalRows`, `rigidInverseRows`, `displace` namespace, `DECAL_DESIGNS`, `makeDecalImage`, `createPainter`, `decalSdf`, `SETS`, the GLSL chunks. |
| `layer.js` | `createMaterialLayer(opts)`: `assign / displace / decal / frame / setFrame`, `compile()` (generated GLSL, uniforms, used sets, bounds), `wrapGlsl()`, `apply(model)` -> wrapped model, `load({ THREE })`, `attach(sr)`, `onFrame(ctx)`. Quality knobs per engine preset. |
| `nodes.js` | node graph and compiler: inputs (`P`, `Nrm`, `up`, `curvature`, `ao`, `param()`, `base()` ...), math, noise (`noise / fbm / ridged / worley / warp`), wear masks (`edgeWear / cavity / streaks / settle`), materials (`surface / pbr / blend / get`), `glsl()` escape hatch, `compileMaterial`. |
| `noise.glsl.js` | `ML_NOISE_GLSL`: PCG3D hashing, value / gradient / simplex noise, band-limited fBm and ridged, Worley (F1, F2, cell id, border distance). `ML_VALUE_LIP`. |
| `surface.glsl.js` | `ML_STRUCTS_GLSL` (`MlCtx`, `MlS`, ray-differential footprint), `ML_TRIPLANAR_GLSL` (texture arrays, whiteout normals, `textureGrad`), `ML_WEAR_GLSL` (5-tap curvature), `ML_DECAL_GLSL`, `ML_DISPLACE_GLSL` (pattern functions). |
| `displace.js` | displacement patterns with range and Lipschitz constant (`cast`, `knurl`, `weld`, `grooves`, `custom`), `displacementBound()`, JS mirrors (`evalDisplacement`, `valueNoise`). |
| `decals.js` | procedural decal images: 2D SDF painter (`createPainter`, `sd`), stroke font, `DECAL_DESIGNS` (`warning`, `emblem`, `scale`, `stencil`, `plate`). Runs in node and in the browser. |
| `textures.js` | browser loader: PBR sets -> `mlTexA` / `mlTexB` texture arrays, decal images -> `mlTexD` (mip-mapped, anisotropic). |
| `assets/` | six CC0 PBR sets (Poly Haven, 1k), `manifest.json`, `sets.js` (`SETS`: tile size and default metalness). See `assets/README.md` and the repository NOTICE. |
| `bench.mjs` | GPU benchmark of the showcase (one JSON line per demo / preset). |
| `render.mjs` | stills, before / after pairs and a video per demo. |
| `test/` | `matlayer.test.mjs` (CPU), `gpu.test.mjs` (shader compile in headless Chrome). |

## Quick start

```js
import * as THREE from 'three';
import { createRayLab } from '../../host/index.js';
import * as M from '../../matlayer/index.js';
import base from './my.model.js';

const layer = M.createMaterialLayer({ curvatureRadius: 0.004 });
const paint = M.surface({ albedo: '#b23a1c', roughness: 0.36 });
layer.assign({ id: 4 }, M.blend(paint, M.pbr('cast_iron', { tile: 0.5 }), M.edgeWear({ amount: 0.55 })));
const model = layer.apply(base);                 // new object; `base` is untouched
await layer.load({ THREE });                     // texture arrays, before the renderer is created
createRayLab({ model, onFrame: model.onFrame });
```

`model.onFrame` binds the texture arrays on the first frame and uploads frame uniforms; always pass it to the host.

## Run

Paths are from the repository root; the scripts need `playwright-core` and Chrome, `render.mjs` also ffmpeg.

| what | command / URL |
|---|---|
| demo | `node engine/tools/serve.mjs`, then `http://localhost:5178/examples/materials-showcase/preview.html?demo=gallery` (`sandworm`, `primitives`; `&before=1` without the layer; `&quality=draft\|high\|ultra`; `&tex=512`) |
| CPU tests | `node engine/matlayer/test/matlayer.test.mjs`: opt-in, compiler output, Lipschitz bounds, displaced-field bound, decal rows and painter |
| GPU test | `node engine/matlayer/test/gpu.test.mjs`: compiles the three demos in headless Chrome and checks for shader errors |
| bench | `node engine/matlayer/bench.mjs` (`DEMOS`, `PRESETS`, `RUNS`, `FRAMES`, `BEFORE=1`, `W`, `H`, `ANGLE`, `OUT` ...): GPU ms per frame, min of the runs' means |
| render | `node engine/matlayer/render.mjs` (`OUT`, `SPP`, `VSPP`, `SECONDS`, `FPS`, `STILLS=0`, `VIDEO=0`, `GPU=1` ...): `<demo>-<view>.png`, `-before.png`, `-before-after.png`, `<demo>.mp4` |

Full guide, node reference, the displacement bound, quality knobs and limits: [docs/MATERIALS.md](../../docs/MATERIALS.md).
