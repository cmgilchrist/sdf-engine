# Sparse brick maps

A brick map stores a Lipschitz distance only near the surface and answers the rest of space with a cheaper lower bound. Sphere tracing is safe when every answer is ≤ the true field, so the step never crosses the zero set. This page is the bound, the byte count, and the knobs on the sculpture-field demo (`engine/examples/bricks`).

The field passed to the baker is the source of the bound. A true SDF (the minimum of exact primitives, Lipschitz constant 1) makes that bound a geometric distance. A field that is only Lipschitz-L is still safe: empty-space skips use L, and the error term scales with L. Smooth-min and CSG subtraction are not Lipschitz-1; the stored map then bounds the function you baked, which is not the distance to the resulting solid.

## Interpolation

Samples sit on a cubic lattice of spacing `h`. The trilinear interpolant is a convex combination of the eight corners, so

```
f(x) ≥ g(x) − L · Σ w_i ‖x − c_i‖
```

On one cell the weighted corner distance is at most `(√3 / 2) h`, and that value is achieved at the cell centre (every corner is that far away). The reconstruction used at runtime is

```
E = L · h · √3 / 2
d = g_stored − E
```

`BRICK_INTERP` in `engine/bricks/quant.js` is `√3 / 2`. Rounding each code toward −∞ keeps `g_stored ≤ g`, so the inequality survives quantization. A guard (default `1e-5`) is subtracted before the floor so float noise cannot step up into the next bin. There is no upward snap.

Codes live in `0 … 255` (8-bit) or `0 … 65535` (16-bit) across `[-band, band]`. The band is at least `max(bandVoxels · L · h, L · h · √3 + guard)`, so a sample that saturated on the inside of the solid does not sit on a corner that an outside query can see. Inside the solid the returned value may be greater than a large negative `f`. It stays ≤ 0 once the corners are saturated, and the marcher hits on any distance below its epsilon.

Both widths are packed into an `rgba8` atlas (four voxels per texel at 8-bit, two at 16-bit). `r16f` is float16, and integers above 2048 are not exact, so it is not used for codes. The UNORM round-trip `floor(c / 255 · 255 + 1/2)` recovers every byte in float32.

## Where the voxels are

A brick owns `brick³` voxels, default 8, and also stores `apron` voxels past each face, default 1. The apron is why a shared face has one code and why the gradient does not jump when the sample point crosses a brick boundary: both sides read the same corners.

A brick is kept only when the field at its centre does not prove the whole owned box is outside the band or deep inside it. The owned box fits in a sphere of radius `R = 0.5 · h · brick · √3` around the centre.

- `f(centre) > L · R` — the box is empty. Nothing is stored.
- `f(centre) < −(L · R + band)` — the box is interior. The sampler returns `−h`.
- otherwise the `(brick + 2·apron)³` samples are quantized.

Empty space does not use the distance to the brick's box. That distance is ~0 on the face of an occupied neighbour, and the marcher would stop on a false surface. The value outside a resident brick's trilinear domain (the owned box expanded by half a voxel) is

```
max( g(q) − E − L ‖p − q‖ ,  anchor − L ‖p − c‖ )
```

`q` is the closest point of the domain, `c` is the brick centre, and the anchor is the dequantized centre sample minus `L` times the distance from that sample to the centre. Both terms are lower bounds, and so is their max. The max is taken only outside the domain, so normals inside a brick stay on the smooth trilinear field. The domain test allows an extra `0.001` voxel so a float32 face test still takes the apron sample. That slack is far inside `E`.

**Empty cells (pass 2).** Both terms above extrapolate from a brick and fall below zero about one band away from it. They are still lower bounds, but a sphere tracer reads a negative sample as a hit, so in open air more than a brick from any surface the first version drew false surfaces. An empty cell now keeps its own centre value `f(c)` in `brkAnch` and returns

```
max( f(c) − guard − L ‖p − c‖ ,  0.02 h )
```

The bake only calls a cell empty when `f(c) > L · R`, with `R` the cell's circumradius, so the first term is positive on the whole cell. The `0.02 h` floor keeps a march moving at a cell corner and is far inside `E`. Large voids now skip by the true centre distance instead of creeping. The brick-extrapolated max is kept for evicted bricks only.

**Display variant.** `brkSampleTight` removes the `E` correction smoothly over the last `2E` (`d + E · (1 − smoothstep(0, 2E, d + E))`), so the drawn surface is the interpolant's zero set and is not fattened by `E`. It is monotone in the sample and never above the raw interpolant. Within `2E` of the surface it is not a proven bound: a feature thinner than a voxel can be overstepped by at most `E`.

An evicted brick keeps its anchor and drops its voxels. A cell with no resident brick of its own borrows the anchor of the nearest occupied brick (6-connected breadth-first search, so the step count is a Manhattan distance, which is a slightly loose Euclidean lower bound and still safe). Outside the whole grid the answer is `floorBound − L · distance`, where `floorBound` is the minimum of `f(centre) − L · R` over every cell.

## LOD and the hybrid band

Each coarser level doubles `h` and is baked the same way. `brkSample(p, footprint)` walks up while `footprint ≥ voxel · lodBias` (`lodBias` default 1.25). The footprint is `gPixel * gRayT` in metres per pixel. A footprint ≤ 0 forces the finest level.

At 1080p a pixel a few tens of metres out is still smaller than a centimetre-scale voxel, so a wide shot of this demo stays on level 0. That is the accurate choice: a coarser level would add more than a pixel of error. `lodScale` on the demo multiplies the footprint when a cheaper far field is worth the extra error. The level test itself is covered by `engine/bricks/test/bricks.test.mjs`.

The hybrid mode samples the brick everywhere and, when `|d| < hybrid`, replaces it with the exact field. A lower bound replaced by the true distance is still a lower bound. The switch is discontinuous, which is safe at `relax = 1` and not safe under over-relaxation. The default band is `max(0.05, 2E)` so the hit and the normal taps (about 0.75 px on the High preset) stay in the exact field. Primary hits and normals always use `map`. Brick and hybrid shadows use the brick sample; the analytic comparison mode does not, so its shadows pay for the full field.

## Residency

`applyBudget(map, bytes, focus, frame)` keeps the bricks closest to `focus`, oldest first when distances tie, until the byte budget is full. Evicted slots are marked −2. The atlas dimensions are chosen on the first call and then left alone, so a running page can stream without rebuilding the shader. The indirect, feature, and anchor volumes stay resident; only the atlas payload is trimmed. The default budget is unlimited.

Bytes per resident brick are `N³` at 8-bit and `2 N³` at 16-bit, with `N = brick + 2·apron` (1000 or 2000 for the defaults). The GPU total reported by the demo is that payload plus the three header volumes. The atlas allocation can be a little larger than the payload because slots are packed on a frozen grid.

## Sculpture field

`engine/examples/bricks` bakes 120 exact primitives (spheres, boxes, tori, capsules, cylinders, round boxes) on a finite slab about 35 m across. The analytic mode loops every instance with no cull, which is the cost the brick map removes. The baker and the hybrid near-band use a bounding-sphere cull that returns the same distance. On this machine the CPU bake of the High preset is about 3.1 s (SwiftShader is not used for the bake; a real GPU is used when the context is not a software renderer).

| preset | voxel | bits | levels | E (L = 1) | High bake, 120 objects |
|---|---|---|---|---|---|
| draft | 0.22 m | 8 | 2 | 0.191 m | 2.2 s, 1.4 MB resident, 1471 bricks |
| high | 0.16 m | 16 | 3 | 0.139 m | 3.1 s, 5.3 MB resident, 2716 bricks |
| ultra | 0.11 m | 16 | 3 | 0.095 m | finer than High; bake time scales about as `1 / voxel²` |

`E` is the extra thickness of the reconstructed surface. The zero set of `g − E` lies outside the true surface by up to `E`, plus one quantization bin (`2·band / levels`) and the guard. Hybrid mode hides that band behind the exact field. Brick mode shows it. Raising the voxel, dropping to 8-bit, or lowering `lodScale`'s inverse (raising `lodScale`) trades that error for fewer bytes and a cheaper march.

The marcher preset (`?quality=draft|high|ultra`) is independent of the bake. High is the one aimed at 16.6 ms on an NVIDIA RTX PRO 4000 Blackwell Laptop GPU at 1920×1080. The model's `scene.maxSteps` (240) and `scene.shadowSteps` (64) cap every preset, so High moving stays on the engine's 240-step budget and a still cannot run away to 400. If a later measurement is over 16.6 ms, lower `maxSteps` in `engine/examples/bricks/model.js`. The other knobs that do not change the bound's proof are `?quality=draft`, a larger `?bq` voxel, and `?lodScale` above 1. `scene.relax` stays 1.

Empty space can underestimate by metres. That is the Lipschitz skip doing its job: the step is long, and it is still a lower bound. The validation test (`field.test.mjs`, and the sphere cases in `bricks.test.mjs`) checks the outside inequality `sample ≤ exact + 1e-3` and does not require the skip to be tight.
