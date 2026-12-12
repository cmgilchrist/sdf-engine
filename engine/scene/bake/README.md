# engine/scene/bake: baked distance textures

Bakes any static GLSL distance function `float f(vec3 p)` into an R16F 3D grid of signed distances, plus the GLSL that
samples it (hardware trilinear) as a conservative stand-in for the exact field. Still an SDF, still raymarched; no meshes.
Near the surface the caller refines with the exact function.

## API

Browser-safe (`index.js`):

- `toHalf(v)`, `fromHalf(h)`, `packHalf(f32, band)` (clamp to +-band, then halves), `unpackHalf(u16)`. IEEE half, round to nearest even.
- `bakedFieldGLSL({ meta, fn, tex, ready, consts, title, topAxis })` emits:
  - `float <fn>Pure(vec3 p)`: texture only (shadows, AO, anything lower precision);
  - `float <fn>(vec3 p, out bool exact)`: the same value; `exact` is true when `|d| < <consts>_REFINE`.
  - Needs `uniform sampler3D <tex>; uniform float <ready>;` under `#define ENGINE_TEX3D` (the scene shader declares both for
    `scene.textures3d`). Without it, or with `meta == null` (no bake on disk), it compiles to a `1e5` stub and `exact = true`.
  - `title`: the header comment, either a string or `(meta) => string`. `topAxis`: `'z'` by default (falls back to `meta.topAxis`), or `'x'`, `'y'`, `null`. See the outside rule below.
- `bakedTextureEntry({ meta, tex, file })` returns `{ [tex]: { file, size, format: 'r16f', filter: 'linear', wrap: 'clamp' } }`, the `scene.textures3d` entry (`{}` when `meta` is null).
- `sampleBakedJS(meta, halves, { err, topAxis })` returns `(x, y, z) => d`. It is a JS mirror of `<fn>Pure`, for CPU tests and collision queries. It subtracts `meta.err` unless you pass `{ err: 0 }`.

Node (`bake.node.mjs`, not in the barrel):

```js
import { bakeField } from './engine/scene/bake/bake.node.mjs';
await bakeField({ glsl, fnName, prelude, init, uniforms, coarse: { origin, voxel, size }, crop: { lo, hi },
                  res, band, refine, margin, samples, topAxis, outDir, name });
```

The baker runs in headless Chrome (SwiftShader WebGL2). It does a coarse pass to find where the field is below band,
then a fine pass at `res`, clamped to ±band and stored as halves. It then measures the shipped sampler against the
exact field at random points. It writes `<name>.r16f.bin`, `<name>.json` (grid + stats) and `<name>.meta.js`
(`export const BAKE_META`). CLI: `flock /tmp/sdf-chrome.lock node engine/scene/bake/bake.node.mjs --spec spec.mjs`. The
spec module default-exports the options.

## Format

- Voxel `(i,j,k)` has its centre at `origin + voxel*(i,j,k)`.
- The index is `i + nx*(j + ny*k)`: x fastest, then y, then z.
- Values are little-endian IEEE half floats: signed distances clamped to ±band.
- The meta holds `{ origin, voxel, size, format: 'r16f', band, refine, margin, err [, topAxis] }`.

## Conservativeness contract

- **ERR:** `err` is the largest measured overestimate (baked minus clamped exact) where `|baked| >= refine`. The
  sampler subtracts it, so off the surface the baked value never exceeds the exact distance (measured at random
  samples, not proven).
- **Refine band:** within `refine` of the surface, trilinear interpolation of halves is not exact. The caller must
  evaluate the exact function where `exact` is set.
- **Outside the grid:** the sampler returns the distance to the grid box plus `margin`. `margin` is the smallest gap
  between a grid face and the piece. With `topAxis` set, points past that axis' top face return at least `band`,
  because the grid holds every point where the field is below band in that direction. `topAxis: null` drops that
  rule.
- **Lipschitz:** the bake stats report the Lipschitz bound of the trilinear field (`stats.lipschitz`), which is at most
  about sqrt(3) in the worst case.
