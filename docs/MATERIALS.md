# Material layer (`engine/matlayer`)

A generic, opt-in material layer for SDF surfaces: triplanar PBR texture sets, a node-style procedural material API
compiled to GLSL, wear masks driven by the distance field itself, box-projected decals and bounded micro-displacement.
Module overview: [engine/matlayer/README.md](../engine/matlayer/README.md).

## Overview

- **Opt-in.** A scene uses the layer by calling `layer.apply(model)`, which returns a *new* scene model (new `glsl`,
  `scene`, `name`, `onFrame`). The wrapped model object is not modified and no engine file is edited. A scene that does
  not call `apply()` gets no layer code in its program (`test/matlayer.test.mjs` checks this).
- **Where it runs.** Everything except micro-displacement runs inside `material()`, which the engine calls once per
  pixel at the final hit, after the march. Material evaluation inside the march loop was measured and rejected earlier
  (IMPROVE-LOG: "chase High 30 % slower"), so the layer never adds work per march step. The one exception is
  micro-displacement, which has to change `map()`; it evaluates its pattern only inside a thin shell around the
  displaced surface (see "Micro-displacement").
- **No UVs.** Textures are triplanar, noise is 3D, decals are box projections. All are evaluated at the hit point `P`,
  in world space or in a declared moving frame.
- **WebGL2 / GLSL ES 3.00**, `ml_` prefix for GLSL functions, `ML_` for defines and chunk exports.

## How it plugs into the engine

`layer.wrapGlsl(baseGlsl)` builds the model GLSL as:

```glsl
#define map mlBaseMap
#define material mlBaseMaterial
... the wrapped model's GLSL, unchanged ...
#undef map
#undef material
... generated layer GLSL (layer.compile().glsl) ...
```

- **Renaming.** The two object-like macros give the wrapped `map()` / `material()` the names `mlBaseMap` /
  `mlBaseMaterial`; their bodies are untouched. Calls to `map()` *inside* the wrapped GLSL (for example from a
  model-provided `mapShadow()`) are renamed too, so they see the base field without displacement. If the model has no
  `material()`, `apply()` appends an empty one before wrapping.
- **New `map()`.** `vec2 map(vec3 p)` returns `mlBaseMap(p)`, plus the displacement if `layer.displace()` was used.
- **New `material()`.** `void mlMaterialN(float id, vec3 p, inout vec3 n, inout Mat m)` runs `mlBaseMaterial`, returns
  early if no assignment or decal selects `id`, builds the context (`MlCtx`: position, normal, footprint, AO, id),
  runs the first matching compiled graph, then every matching decal, and writes the result back to `m`
  (`albedo, roughness, metal, spec, emissive, sss, bump, bumpFreq`; `m.occ` is multiplied by the layer's `occ`;
  `m.sssColor` is left as the base material set it). A standard-signature
  `void material(float id, vec3 p, vec3 n, inout Mat m)` forwards to it with a copy of `n`.
- **Shading-normal hook.** The engine contract passes `n` by value, so a material cannot change the normal. The last
  line of the generated GLSL is a function-like macro:

  ```glsl
  #define material(ID, P, N, M) mlMaterialN(ID, P, N, M)
  ```

  The pipeline chunks are concatenated after the model GLSL, so their calls `material(hitId, p, n, m)` expand to
  `mlMaterialN(...)` and the local `n` binds to the `inout` parameter. The macro is emitted only when the layer has at
  least one assignment or decal. `createMaterialLayer({ normalHook: false })` omits it: the layer then changes
  albedo / roughness / metal / emissive / occ only and the geometric normal is kept.
- **Uniforms.** Frame uniforms (`mlF_<frame>0..2`, `vec4`) are declared through `scene.uniforms` of the wrapped model
  and set with `ctx.setUniform` in `onFrame()`. The sampler uniforms (`mlTexA`, `mlTexB`, `mlTexD`) are declared by the
  layer GLSL and their values are added to `sr.uniforms` by `layer.attach(sr)`, which `onFrame()` calls on every frame
  (idempotent). This must happen before the first draw, so call `await layer.load()` before creating the renderer.

Assumptions about the engine pipeline (what a renderer refactor has to keep, or replace):

| assumption | where | if it changes |
|---|---|---|
| Call sites are spelled `material(a, b, c, d)` and pass a local, writable `vec3` as the normal | `render/shaders/hybrid.glsl.js`, `pathtrace.glsl.js` | An rvalue normal fails to compile against `inout`. Use `normalHook: false`, or add a formal hook (for example a `normal` field in `Mat` that the engine reads after `material()`). |
| The engine keeps using that `n` afterwards as the shading normal | same | Today the changed `n` also feeds `engineBump()` and the shadow-ray origin offset `p + n * off`. |
| `material()` is called once per hit, after the march | same | The layer's cost model (below) is per call. |
| No pipeline chunk declares a prototype of `material` | all chunks | The macro would rewrite it into a conflicting `mlMaterialN` declaration. |
| `gRayT`, `gPixel`, `gPass`, `uCamPos`, `uCamRot`, `iTime`, `ENGINE_ZERO`, `ENGINE_QUALITY` exist with their current meaning; `gPass >= 2` means shadow / bounce / AO rays | `render/shaders/prelude.glsl.js` | Footprint, LOD and the shadow variant of displacement depend on them. |
| `sr.uniforms` is the uniform table shared by the accumulation programs, and `onFrame(ctx)` with `ctx.sr`, `ctx.setUniform` runs before the first draw | `render/renderer.js`, `host/raylab.js` | Textures would not be bound. A formal `scene.textures2dArray` entry would replace `attach()`. |

## Quick start

```js
import * as THREE from 'three';
import { createRayLab } from '../../host/index.js';
import * as M from '../../matlayer/index.js';
import base from './my.model.js';                          // any implicit.js/0.1.0 scene model

const layer = M.createMaterialLayer({ curvatureRadius: 0.004 });
const paint = M.surface({ albedo: '#b23a1c', roughness: 0.36 });
layer.assign({ id: 4 }, M.blend(paint, M.pbr('cast_iron', { tile: 0.5 }), M.edgeWear({ amount: 0.55 })));
layer.decal({ image: 'warning', center: [0, 0.1, 0.05], normal: [0, 0, 1], up: [0, 1, 0], size: [0.12, 0.06, 0.02] });
const model = layer.apply(base);                           // new object; `base` is untouched
await layer.load({ THREE });                               // texture arrays; before the renderer is created
createRayLab({ model, onFrame: model.onFrame, /* views, ... */ });
```

`createMaterialLayer(opts)`:

| option | default | meaning |
|---|---|---|
| `curvatureRadius` | `0.004` | tap radius of the curvature estimate in metres (the scale of wear features) |
| `curvaturePixels` | `1.5` | lower limit of that radius in pixel footprints |
| `baseLipschitz` | `1` | Lipschitz constant of the wrapped field (used by the displacement bound) |
| `normalHook` | `true` | emit the shading-normal macro |
| `decalSize` | `512` | texel size of each generated decal image |
| `quality` | none | per-preset overrides of `QUALITY_KNOBS`, e.g. `{ high: { triMinWeight: 0.08 } }` |

Layer methods:

| method | what |
|---|---|
| `assign(sel, material, { frame })` | material graph for the selected ids. In `material()` the first matching assignment wins. |
| `displace(sel, pattern, { amplitude = 2e-4, frame, shell = 1, lod = [1, 3] })` | bounded micro-displacement on the selected ids |
| `decal({ ... })` | box-projected decal |
| `frame(name)`, `setFrame(name, localToWorld)`, `updateFrames` | moving frames (see "Decals and frames") |
| `apply(model, overrides)` | the wrapped model. `overrides` is spread over the result; `overrides.scene` is merged into `scene` (e.g. `{ scene: { maxSteps: 260 } }`). Its `onFrame(ctx)` calls the base model's `onFrame`, then `layer.onFrame(ctx, result)`, and returns the base result: pass it to the host. |
| `load({ THREE, baseUrl, textureSize = 1024, anisotropy = 8 })` | loads the sets and decal images the layer uses at that moment: call it after all `assign` / `decal` calls (again if more are added). Without it `pbr()` and decals have no textures bound. |
| `compile()` | `{ glsl, uniforms, sets, uses, frames, decalImages, bounds }` (cached until the layer changes) |
| `wrapGlsl(glsl)`, `attach(sr)`, `onFrame(ctx, frameData)`, `dispose()`, `knobs`, `loaded` | lower-level pieces used by `apply()` |

Id selectors (`sel`): `'all'`, `{ id: 4 }`, `{ min: 4, max: 6 }` (inclusive, tested with a +-0.5 margin so blended ids
such as 5.3 match), or a GLSL predicate string of `id`, e.g. `'id > 3.5 && id < 9.5'`.

## Triplanar PBR

`M.pbr(set, opts)` samples one texture set by triplanar projection.

Texture arrays (one layer per set, in the order the sets are first used; built by `textures.js`):

| uniform | format | channels |
|---|---|---|
| `mlTexA` | sRGB8_ALPHA8, repeat | rgb = base colour, a = height |
| `mlTexB` | RGBA8, repeat | rg = tangent normal xy (OpenGL convention), b = roughness, a = ambient occlusion |
| `mlTexD` | sRGB8_ALPHA8, clamp | decal colour + coverage (one layer per distinct decal image) |

Arrays, not atlases: every layer tiles with hardware repeat and has its own mip chain. All three use trilinear
filtering with anisotropy (`load({ anisotropy })`, default 8). Rows are flipped on upload so v runs up.

- **Planes.** uv = `P / tile`: X plane `p.zy`, Y plane `p.xz`, Z plane `p.xy`. Weights are `|N|^blend`, normalised,
  then reduced by `ML_TRI_MINW` and renormalised. A plane whose weight ends at 0 is skipped (2 fetches saved), so
  axis-aligned faces cost one plane. The weights use the geometric normal `c.N`.
- **Result.** Albedo, height (alpha of `mlTexA`), roughness, `occ` (texture AO), constant metalness, `spec` 0.04.
- **Normals.** Whiteout blending: per plane the tangent normal's xy (times `normal` strength) is added to the two
  in-plane components of `N`, and its z multiplies the third; the weighted sum is normalised.
- **LOD.** `ml_footprint()` computes analytic ray differentials at the hit: `dPdx`, `dPdy` are the world-space steps
  of the hit point on the tangent plane for one pixel right / up (from `uCamRot`, `gPixel`, the camera distance and the
  normal; the grazing angle is clamped at `|cos| >= 0.08`). Each fetch is `textureGrad()` with these gradients projected
  into the plane and scaled by `1 / tile`, so the hardware picks the mip level and the anisotropy. Screen derivatives
  (`dFdx`, implicit-LOD `texture()`) are not usable: the hit is produced inside the engine's ray state machine, so
  neighbouring pixels are in different loop states and their differences are meaningless.

| option | default | meaning |
|---|---|---|
| `tile` | the set's `sizeMeters` | metres per texture repeat |
| `blend` | `6` | triplanar blend exponent (1 soft .. 16 hard) |
| `sharpness` | `0` | mip bias in octaves (+ sharper, - blurrier); gradients are scaled by `2^-sharpness` |
| `normal` | `1` | normal-map strength |
| `metal` | per set | metalness (a constant: the arrays do not store a metal channel) |
| `tint` | none | colour multiplier (node or constant) |
| `roughness` | `1` | roughness multiplier (number), clamped to [0, 1] after scaling |
| `p` | `M.P` | sample position node (pass a transformed position for per-part offsets or local frames) |

Shipped sets (`SETS`, files in `engine/matlayer/assets/<slug>/{color,normal,arm,height}.jpg`, 1024 x 1024):

| slug | source asset | tile (`sizeMeters`) | default metal |
|---|---|---|---|
| `cast_iron` | Metal Plate 02 | 2.0 m | 0.9 |
| `painted_metal` | Blue Metal Plate | 2.5 m | 0.0 |
| `corrugated_steel` | Corrugated Iron 02 | 2.7 m | 1.0 |
| `concrete` | Concrete Floor Worn 001 | 3.0 m | 0.0 |
| `sand` | Dense Sand | 1.8 m | 0.0 |
| `rubber` | Rubber Tiles | 2.0 m | 0.0 |

All six are re-encoded 1k derivatives of Poly Haven assets (CC0 1.0); authors and URLs are in
[assets/README.md](../engine/matlayer/assets/README.md), `assets/manifest.json` and the repository NOTICE. To add a
set, follow "Adding a set" in the assets README and also add the slug to `assets/sets.js` (the loader rejects slugs
that are not in `SETS`). `load({ textureSize: 512 })` downsamples on load for weak GPUs.

## Procedural nodes

A material is an expression graph built from function calls. Node types: `float`, `vec3`, `vec4` (internal Worley
result) and `mat` (a surface sample, GLSL struct `MlS`). Wherever a node is expected you can pass a number, a
`[r, g, b]` array (linear) or a `'#rrggbb'` string (sRGB, converted to linear).

**Inputs**

| node | type | value |
|---|---|---|
| `P` | vec3 | hit point (world space, or the assignment's frame) |
| `Nrm` | vec3 | geometric normal (same space) |
| `upVec` / `up` | vec3 / float | world up in the evaluation frame / `dot(N, up)` (1 facing up, -1 facing down) |
| `curvature` | float | signed curvature from the SDF (+ convex, - concave), see "Wear" |
| `ao` | float | `Mat.occ` after the wrapped material ran: the engine's AO at the hit (1 = open) times the base material's own scaling |
| `dist` | float | `gRayT` at the hit (camera distance, metres) |
| `footprint` | float | pixel footprint at the hit (metres) |
| `baseId` | float | material id returned by the wrapped `map()` |
| `time` | float | `iTime` |
| `param(name)` | float | a uniform by name, normally a `number` param of the wrapped model (live-tunable materials) |
| `base()` | mat | the wrapped model's own material at this point |

**Math.** `add sub mul div min max mix(a, b, k) clamp(x, lo = 0, hi = 1) saturate smoothstep(e0, e1, x) step(e, x)
pow abs sqrt sin cos fract floor oneMinus dot length normalize vec3(x, y, z) x(v) y(v) z(v) luminance
remap(v, a, b, c = 0, d = 1)`. Binary ops return `vec3` if any argument is `vec3`. `pow` and `sqrt` clamp their
argument at 0.

**Noise.** Common options: `scale` (features per metre, default 10; a number) and `p` (position node, default `P`).

| node | options (defaults) | output |
|---|---|---|
| `noise(o)` | `basis: 'gradient'` (`'value'`, `'gradient'`, `'simplex'`) | one octave, about [-1, 1] |
| `fbm(o)` | `octaves: 4, lacunarity: 2, gain: 0.5, basis: 'gradient', unit: false` | about [-1, 1]; `unit: true` remaps to [0, 1] |
| `ridged(o)` | `octaves: 4, lacunarity: 2, gain: 0.5` | [0, 1], 1 on the ridges (gradient basis) |
| `worley(o)` (alias `voronoi`) | `jitter: 1` | an object of float nodes `{ f1, f2, f2f1, edge, cell }`: F1, F2 and F2 - F1 in cell units, `edge` = distance to the border between the two nearest cells, `cell` = id in [0, 1) |
| `warp(o)` | `amount: 0.01` (metres), `octaves: 2, basis: 'gradient'` | vec3: `p + amount * (three decorrelated fbm channels)`; use as the `p` of another node |

Hashing is integer PCG3D (`ml_pcg3`), identical on every GPU. Band limit: every noise call gets the footprint in noise
units, `fw = footprint * scale`, and each octave is weighted by `ml_bandK(fw) = 1 - smoothstep(0.25, 0.7, fw)`, with
`fw` multiplied by the lacunarity per octave. Octaves whose period approaches the pixel size fade out and the loop
stops at the first octave that is fully faded. Sums are normalised by the full amplitude sum, so a faded octave moves
the result towards the mean instead of rescaling it. The Worley outputs fade to constants (`f1` 0.55, `f2` 1.0, `f2f1`
0.45, `edge` 0.25; `cell` is not faded).

**Materials**

| node | what |
|---|---|
| `surface({ ... })` | a procedural surface. Fields, all optional: `albedo` (default 0.8 grey), `roughness` (0.9), `metal` (0), `spec` (0.04, F0 of dielectrics), `emissive` (0), `occ` (1, multiplies the engine AO), `height` (0.5, for height blends), `sss` (0), `engineBump` / `engineBumpFreq` (the engine's own fbm bump, `Mat.bump` / `Mat.bumpFreq`). `from: mat` starts from another material instead of the defaults. `bump: { height, amount = 1e-4, eps = 2e-4 }` perturbs the shading normal (below). |
| `pbr(set, opts)` | triplanar texture set (previous section) |
| `blend(bottom, top, mask, { heightBlend = 0 })` | `top` over `bottom` where `mask` is 1 (all fields are mixed linearly, normals renormalised). `heightBlend` in 0..1 lets the bottom layer's `height` decide where the top appears first (it fills the pits). |
| `get(mat, field)` | one field of a material as a node (`albedo`, `roughness`, `metal`, `height`, `occ`, ..., or `'normal'`) |
| `base()` | the wrapped material; `surface({ from: base(), ... })` overrides a few fields of the original look |

`bump`: the `height` float subgraph is compiled into its own GLSL function of `P` and evaluated at 4 tetrahedral
offsets of size `max(eps, footprint)`. The gradient is projected onto the tangent plane and the normal becomes
`normalize(n - amount * gradient)`, so `amount` is the height in metres of one unit of the height node. Only `P`
varies between the taps. Compiled out when `ML_BUMP` is 0 (draft).

**Escape hatch.** `glsl(type, template, ...args)` inserts a GLSL expression with `$0, $1, ...` placeholders. It may
use the context `c` (`c.P, c.N, c.up, c.dPdx, c.dPdy, c.fw, c.curv, c.ao, c.t, c.id`) and any function of the
wrapped model's GLSL, which is how the re-skins reach the original scene's helpers:

```js
const local = M.glsl('vec3', 'sdl_local($0, sdl_cell($0.xz))', M.P);   // a specimen's own frame (primitives re-skin)
const chips = M.edgeWear({ p: local, amount: 0.5, scale: 110 });
```

**Compiler.** `compileMaterial(mat, name, state)` walks the graph once and emits
`void <name>(MlCtx c, MlS sBase, out MlS s)` with one statement (one temporary) per distinct op / material node;
constants and inputs are inlined. Nodes are memoised by object identity, so a subgraph referenced several times is
evaluated once: keep a node in a variable and reuse it. While walking, the compiler records what the graph uses.
`layer.compile()` then emits `ML_TRIPLANAR_GLSL` only if some graph has a `pbr()` node, `ML_WEAR_GLSL` and the
curvature taps only for assignments whose graph reads `curvature`, `ML_DECAL_GLSL` only with decals,
`ML_DISPLACE_GLSL` only with displacement, and loads only the sets that are referenced. Noise and the structs are
always emitted.

## Wear driven by the SDF

**Curvature.** `ml_fieldTaps(p, n, h, wantCurv, wantAo)` samples the *wrapped* field `f = mlBaseMap` (without displacement) at the hit and
at four tetrahedral offsets `e_i` of radius `h`, in one loop with a single `mlBaseMap` call:

```
s = sum_i f(p + h e_i)          g = sum_i e_i f(p + h e_i)          (g ~ (4/3) h grad f)
curvature = clamp(2 (s - 4 f(p)) / |g|, -4, 4)  ~  h * laplacian(f) / |grad f|
```

It is dimensionless: `2 h / r` on a sphere of radius `r`, about +-1 on a sharp 90 degree edge, 0 on flats. Positive is
convex (edges, bumps), negative is concave (creases, cavities). Dividing by `|grad f|` (estimated from the same four
taps) cancels the local scale of the field: a field that under-estimates distance by a factor `k` scales both the
numerator and `|g|` by `k`, so bound-style and scaled fields read the same as exact ones. The radius is
`h = max(curvatureRadius, curvaturePixels * footprint)`: `curvatureRadius` sets the size of the wear band,
`curvaturePixels` keeps the taps from going sub-pixel at distance. Cost: 5 field samples. The call is emitted once,
ahead of the material branches and guarded by the ids whose graph uses `curvature`, so the wrapped field gets exactly
one extra call site (compilers that inline every call do not duplicate the scene per material). `ML_CURV 0` makes it
return 0; `edgeWear` / `cavity` with `gain: 0` do not reference curvature at all.

**AO.** `M.ao` is the engine's ambient occlusion, which the engine pre-fills into `Mat.occ` before `material()`; it
marks occluded corners at the scale of `scene.aoRadius`. In moving frames (the live view) the engine's AO taps are fixed
and `M.ao` costs nothing extra. While accumulating (stills, offline video frames) the engine jitters its tap heights per
pixel and sample; that averages out in the shading, but a wear mask thresholds the value, and the jitter came out as
grain in stills and as shimmer in videos. So in accumulating frames, for the ids whose graph reads `ao`, the same loop
that takes the curvature taps re-evaluates the engine's tap AO without the jitter (3 taps in draft, 5 in high / ultra,
same heights, weights and resolve as `render/shaders/ao.glsl.js`, pass 3 like the engine's taps; the wrapped field
without micro-displacement). Stills then show the mask the live view shows. Knob `stableAo: 0` turns this off.

**Mask helpers** (floats in [0, 1]; `amount` may be a node, e.g. `M.param('wear')`; `scale` is a number):

| helper | parameters (defaults) | formula |
|---|---|---|
| `edgeWear` | `amount 0.5, scale 120, breakup 1, sharpness 6, gain 1, p` | `sat((curvature * gain + fbm * breakup + amount - 1) * sharpness + 0.5)`: chips on convex edges |
| `cavity` | `amount 0.5, scale 60, breakup 0.5, sharpness 3, aoWeight 1.5, gain 1.2, p` | `sat((-curvature * gain + (1 - ao) * aoWeight + fbm * breakup + amount - 1) * sharpness + 0.5)`: grime in creases and occluded corners |
| `streaks` | `amount 0.4, scale 60, stretch 14, sharpness 4, octaves 3, p` | fbm compressed along up by `1 / stretch`, plus a slow length variation, times a wall mask `1 - smoothstep(0.45, 0.9, abs(up))`: gravity run-off on walls only |
| `settle` | `amount 0.5, scale 40, breakup 0.35, sharpness 4, p` | `sat((up + fbm * breakup + 2 amount - 1.6) * sharpness + 0.5)`: dust / sand on up-facing surfaces |

Layering example (paint over metal, as cell 22 of the gallery):

```js
const iron  = M.pbr('cast_iron', { tile: 0.35 });
const paint = M.surface({ albedo: '#b23a1c', roughness: 0.36, bump: { height: M.fbm({ scale: 420, octaves: 2 }), amount: 1.2e-5 } });
const rust  = M.surface({ albedo: M.mix('#6a3214', '#3a1c0c', M.fbm({ scale: 200, unit: true })), roughness: 0.85 });
const wear  = M.param('wear');                                          // a model param: live slider
let m = M.blend(paint, rust, M.edgeWear({ amount: M.add(wear, 0.16), scale: 150, sharpness: 5 }));   // rust halo
m = M.blend(m, iron, M.edgeWear({ amount: wear, scale: 150, sharpness: 7 }));                        // bare metal chips
m = M.blend(m, M.surface({ albedo: '#17120d', roughness: 0.9 }), M.cavity({ amount: 0.5, scale: 70 }));
layer.assign({ id: 22 }, m);
```

## Decals and frames

`layer.decal(d)` projects an image through a box. `decalRows({ center, normal, up, size })` builds the three rows of
the affine map from world (or link) space to the unit box `[-0.5, 0.5]^3`:

```
z = normalize(normal)        x = normalize(up x z)  (falls back to [1,0,0] x z if up is parallel)        y = z x x
row_i = [ a_i / size_i,  -dot(a_i, center) / size_i ]        for a = (x, y, z), size = [width, height, depth]
q = (row_0 . (P,1), row_1 . (P,1), row_2 . (P,1))            image uv = q.xy + 0.5, projection axis = q.z
```

A point outside the box (`any(|q| > 0.5)`) gets nothing. Inside, coverage is the image alpha times two fades:
`smoothstep(fade[0], fade[1], dot(N, z))` (surfaces turning away from the projection axis, which also removes
back faces) and `1 - smoothstep(0.35, 0.5, |q.z|)` (the outer 30 % of the box depth). The image is sampled with
`textureGrad` from the same footprint. The decal then mixes albedo, roughness and metal by `coverage * opacity`,
scales emissive by `1 - k`, and pulls the shading normal back towards the geometric normal by `k * flatten`.
Decals are applied after the material graph, in declaration order (later decals cover earlier ones).

| option | default | meaning |
|---|---|---|
| `image` | none | a design name from `DECAL_DESIGNS`, or a function `(S) => ({ data: Uint8Array(S * S * 4), aspect })` |
| `center`, `normal`, `up` | `[0,0,0]`, `[0,0,1]`, `[0,1,0]` | box centre, facing direction (the decal faces `+normal`), image up |
| `size` | `[0.1, 0.1, 0.02]` | `[width, height, depth]` in metres |
| `fade` | `[0.15, 0.55]` | normal-angle fade `[cos0, cos1]` |
| `opacity` | `1` | coverage multiplier |
| `roughness`, `metal` | `0.45`, `0` | the decal's own surface |
| `flatten` | `0.6` | how much the decal hides the normal detail under it |
| `ids` | `'all'` | restrict to ids (same selectors as `assign`) |
| `frame` | none | a declared frame: `center / normal / up` are then in link space |

**Images.** `DECAL_DESIGNS` has `warning` (aspect 2), `emblem` (1), `scale` (4), `stencil` (3, `stencil(S, text)`: the cap height shrinks with the text length so the lettering stays between the chevrons) and
`plate` (1.6), all generated in JS with no third-party artwork. Images are square and stretched over the box, so pick
`size[0] / size[1]` equal to the design's aspect. Custom images use the painter: `createPainter(S, aspect)` gives
`fill(sdf, '#rrggbb', alpha)`, `erase(sdf)` and `toUint8(matte)`, in coordinates x in [-aspect/2, aspect/2], y in
[-0.5, 0.5], y up; `decalSdf` has the 2D distances `box, circle, segment, convex, ngon, union, subtract, intersect,
ring, text` (a stroke font: A-Z, 0-9, `- . ! / :`).

```js
const label = (S) => ({ aspect: 2, data: M.createPainter(S, 2).fill(M.decalSdf.box(0, 0, 0.95, 0.45, 0.05), '#f0c000')
  .fill(M.decalSdf.text('NO STEP', 0, 0, 0.3), '#101010').toUint8() });
layer.decal({ image: label, center: [0, 0.2, 0], normal: [0, 1, 0], up: [0, 0, -1], size: [0.12, 0.06, 0.02] });
```

**Frames.** A frame is a moving rigid link. `layer.frame(name)` declares it (three `vec4` uniforms holding the rows of
the world -> link transform); `layer.setFrame(name, localToWorld)` takes the link's rigid local -> world matrix
(column-major 16 numbers, as three.js and `engine/kinematics` use) and stores its inverse (`rigidInverseRows`).
`layer.updateFrames = (ctx, frameData) => { ... }` is called from `onFrame()` every frame before the upload; `ctx.params`
has the effective (animation-driven) params and `frameData` is whatever the base model's `onFrame` returned. The
gallery's drum (cell 23 of `gallery.model.js`) is the worked example: `layer.frame('drum')`, `assign` and `decal`
with `frame: drum`, and an `updateFrames` that builds the same rotation the model GLSL applies.

With `{ frame }`, an assignment's graph sees `P`, `Nrm`, `upVec` and the footprint vectors in link space (the result
normal is rotated back), a decal's box is fixed to the link, and a displacement pattern is evaluated at the link-space
position. The frame only moves the *material*; the geometry motion is the wrapped model's own GLSL, and both must use
the same transform. Curvature is always taken from the world-space field.

## Micro-displacement and its bound

`layer.displace(sel, pattern, { amplitude })` changes the geometry: `f(p) = d(p) - A g(p)`, with `d` the wrapped
field, `A` the amplitude in metres and `g` a pattern with a known range `[gMin, gMax]` and Lipschitz constant
`Lip(g)` per metre. The bound follows `engine/core/lipschitz.glsl.js` (`kit_LDisp`: a displacement adds `|A| Lg` to
the tracked constant; `kit_Ldist`: the safe step is `f / L`):

```
L    = Ld + A Lip(g)          Ld = baseLipschitz (1 for an exact or conservative SDF)
step = f / L                  since |f(p) - f(q)| <= L |p - q|, the surface f = 0 is at least f / L away
```

The displaced surface lies where `d = A g`, inside the band `A gMin <= d <= A gMax`. `map()` therefore works in three
zones (`fw = gRayT * gPixel` is the pixel footprint, `a` the LOD-faded amplitude, below):

| zone | condition | returned distance |
|---|---|---|
| far | `d >= max over entries of A (gMax + shell) + fw + 2.5e-4` | `d` unchanged, no id test |
| outside the shell | `d > a (gMax + shell) + 0.9 fw + 2.5e-4` | `d - a gMax` (a conservative lower bound of `f`; the pattern is not evaluated) |
| inside the shell | otherwise | `(d - a g(p)) / (L + 0.01)`; the 0.01 is a fixed safety margin on the constant |

- **Shell pad.** `shell` (default 1) is a static pad in amplitudes. The dynamic part `0.9 fw + 2.5e-4` covers the
  engine's normal taps (`engineNormalEps = max(2e-4, 0.75 t gPixel)`), so all four taps of a hit on the displaced
  surface see the displaced field and normals show the pattern.
- **LOD.** `a = A (1 - smoothstep(lod[0], lod[1], fw / A))`, default `lod = [1, 3]`: the amplitude fades out between
  1 and 3 pixel footprints per amplitude, so displacement far below a pixel costs nothing (with `a = 0` the field is
  `d` again). `L` always uses the full `A`, which stays conservative.
- **Shadow / AO rays.** With `ML_DISP_SHADOW 0` (the draft knob `displaceShadows: 0`), rays with `gPass >= 2` return
  `d - a gMin` inside the shell instead of evaluating `g`. That surface (`d = a gMin`) lies on or inside every point of
  the displaced surface, so the pattern casts no micro-shadows and cannot shadow itself. With `displaceShadows: 1`
  (high, ultra) shadow rays march the displaced field like primary rays.

Patterns (`M.displace.*`); each returns `{ kind, glsl(p), min, max, lip }`:

| pattern | options (defaults) | `g` | range | Lipschitz constant per metre |
|---|---|---|---|---|
| `cast` | `scale 400, octaves 2` | fbm of value noise, lacunarity 2, gain 0.5, no band limit | [-1, 1] | `scale * ML_VALUE_LIP * sum(gain^i lac^i) / sum(gain^i)`, with `ML_VALUE_LIP = 2 * 1.875 * sqrt(3)` (= 3464 at the defaults) |
| `knurl` | `origin, axis [0,1,0], count 40, lead 0.004, rMin 0.01, zRange null, fade 0.002` | `wr wz (1 - max(tri(a), tri(b)))`, `a, b = count theta / 2 pi +- z / lead`; `wr = smoothstep(rMin, 1.25 rMin, r)`, `wz` = smoothstep windows of length `fade` at both ends of `zRange` | [0, 1] | `2 sqrt((count / (2 pi rMin))^2 + (1 / lead)^2) + 6 / rMin + (zRange ? 1.5 / fade : 0)` |
| `weld` | `a, dir [1,0,0], pitch 0.004` | `abs(sin(pi s / pitch))`, `s` along `dir` | [0, 1] | `pi / pitch` |
| `grooves` | `dir [0,1,0], pitch 0.002` | `tri(s / pitch)`, triangular wave | [0, 1] | `2 / pitch` |
| `custom` | `glsl, min -1, max 1, lip` (required) | your GLSL expression of `p` (string, or `(p) => string`) | `[min, max]` | the bound you can prove |

The knurl bound holds where `r >= rMin` (`|grad theta| = 1 / r`); the radial window makes `g` zero inside `rMin` and
contributes the `6 / rMin` term. The window reaches 1 at `1.25 rMin`, so choose `rMin <= radius / 1.25`. `M.displace.evalDisplacement(d, x, y, z)`
is a JS mirror of the four built-in patterns (tests, CPU picking).

`M.displace.displacementBound(pattern, amplitude, baseLip = 1, shell = 1)` returns
`{ A, L, stepScale: 1 / L, outer: A gMax, inner: A gMin, shell: A gMax + shell A }`; `layer.compile().bounds` lists it
for every entry, and the generated `map()` carries the numbers in a comment. Gallery values: knurl (A = 0.45 mm)
L = 1.85, cast (0.35 mm) L = 2.15, weld (0.6 mm) L = 1.45.

`baseLipschitz`: set it when the wrapped field's gradient can exceed 1 (and the model does not already scale its
output); it replaces `Ld` in `L`. It only affects the shell zone.

`scene.maxSteps`: inside the shell each step shrinks by `1 / L` (about 0.5 to 0.7 in the gallery). The shell is a few
amplitudes thick, so a ray at normal incidence spends only a few extra steps there, but grazing rays along a displaced
surface stay in the shell for long and can run out of budget. If displaced silhouettes show holes or a smeared skin,
raise `scene.maxSteps` through `apply(model, { scene: { maxSteps } })` (the gallery goes from 200 to 260); the
effective budget is `min(preset, scene.maxSteps)`. Lower `L` by reducing the amplitude or the pattern frequency
(`A Lip(g)` is the product that matters), or by a larger `rMin` / `fade` for knurls.

## Quality presets and cost

`QUALITY_KNOBS` (frozen defaults; override per layer with `createMaterialLayer({ quality: { high: { ... } } })`):

| knob | draft | high | ultra | effect |
|---|---|---|---|---|
| `triMinWeight` | 0.15 | 0.04 | 0.01 | triplanar planes under this weight are skipped (2 fetches each) |
| `lodBias` | 0.5 | 0 | 0 | extra mip bias in octaves on every `pbr()` fetch (blurrier, cheaper) |
| `octaveDrop` | 1 | 0 | 0 | octaves removed from every `fbm` / `ridged` node (never below 1) |
| `curvature` | 1 | 1 | 1 | 0 removes the 5 curvature taps (wear masks then see curvature 0: AO, noise and gravity only) |
| `stableAo` | 1 | 1 | 1 | 0: `ao` keeps the engine's per-sample jitter while accumulating (grainy masks in stills); no effect on moving frames |
| `bump` | 0 | 1 | 1 | 0 removes procedural bump (4 evaluations of each height graph) |
| `displace` | 1 | 1 | 1 | 0 removes micro-displacement from `map()` |
| `displaceShadows` | 0 | 1 | 1 | 0: shadow / AO rays skip the pattern (no micro self-shadowing) |
| `decals` | 1 | 1 | 1 | 0 removes decals |

Per-pixel cost model (per `material()` call, for the assignment that matches the pixel's id):

| feature | cost |
|---|---|
| `pbr()` | 2 texture fetches per used plane: 2 on axis-aligned faces, up to 6 on diagonals |
| `curvature` (and `edgeWear`, `cavity`) | 5 evaluations of the wrapped `map()`: the dominant term on heavy scenes |
| `bump` | 4 evaluations of the height subgraph (a 4-octave fbm height is 16 noise evaluations) |
| `fbm` / `ridged` | one basis evaluation per octave (8 hashed corners for value / gradient, 4 for simplex); band-limited octaves stop the loop |
| `worley` | 27 cells |
| decals | one box test per declared decal whose `ids` match; 1 fetch inside the box |
| displacement | per march step inside the shell: one pattern evaluation and steps shortened by `1 / L` |

Tuning High towards 16.6 ms (measure with `bench.mjs`, `BEFORE=1` shows the cost of the layer itself):

- Give decals `ids`, and avoid `'all'` assignments: the early-out at the top of `material()` exists only when every
  selector is id-specific.
- Curvature costs 5 `map()` calls on a scene whose `map()` is already the bottleneck. Where edges do not matter, build
  masks that do not read `curvature` (`settle`, `streaks`, or `M.ao` directly: `cavity` and `edgeWear` always read it),
  or set `quality: { high: { curvature: 0 } }`.
- Raise `triMinWeight` (0.08 to 0.15) and `pbr({ blend })` (8 to 12): more pixels sample one or two planes.
- Keep nodes in variables and reuse them; identical subgraphs built twice are evaluated twice.
- Use 2 or 3 fbm octaves for fine detail, one `worley` per material, and `bump` on the top layer only with a cheap
  height graph (a `pbr()` set already brings a normal map).
- For displacement, keep `A Lip(g)` under about 1 and leave `lod` at its default so distant parts skip it.

## Demo, bench, render, tests

Serve the engine directory (`node engine/tools/serve.mjs`, port 5178) and open
`examples/materials-showcase/preview.html`:

| URL parameter | meaning |
|---|---|
| `?demo=gallery` (default), `sandworm`, `primitives` | the material gallery (12 specimens: six PBR balls, Worley tiles, warped fbm copper, SDF wear, decals on a turning drum, displacement, a combined housing); the sandworm example re-skinned; the SDF-library example re-skinned. The two re-skins import the original models unedited. |
| `&before=1` | the same scene without the layer |
| `&bench=1` | live benchmark (`&frames=300`, `&warm=60`, `&orbit=6` deg/s) |
| `&tex=512` | texture-array layer size (default 1024) |
| `&view=`, `&quality=draft\|high\|ultra`, `&<param>=` | the usual raylab options |
| `&ml=k:v,k:v` | override layer quality knobs for every preset, e.g. `&ml=curvature:0,bump:0` (bench: env `ML`) |
| `&aniso=4` | anisotropy of the texture arrays (default 8) |
| `&shot=<view>&t=&w=&h=&spp=` | deterministic shot mode |

**Bench page.** With `&bench=1` the camera orbits, the animation plays, the internal scale is pinned to 1 and TAA
stays on. One `EXT_disjoint_timer_query_webgl2` query wraps each whole `sr.render()` (the renderer's own queries are
disabled for the run); without the extension it falls back to submit-to-done timing through `sr.sync()`. Result:
`window.__bench = { done, frames, gpuMsMean, gpuMsP95, gpuMsMin, fps, submitFps, method ('timer-query' | 'sync'), quality, w, h,
scale, gpu, demo, before }`. `fps` is the drawn-frame rate capped by `1000 / gpuMsMean` (a page can submit frames faster
than a slow GPU finishes them); `submitFps` is the uncapped submit rate.

**`node engine/matlayer/bench.mjs`** opens that page in Chrome (playwright-core) for every demo x preset, each run on
a fresh page, and prints one JSON line per demo / preset to stdout:
`{ module, demo, preset, before, w, h, runs, gpuMsMean, gpuMsP95, fps, means, method, gpu, frames }`, where
`gpuMsMean` is the minimum of the runs' means, `gpuMsP95` and `fps` belong to that best run and `means` lists every
run; on failure `{ ..., error, framesSeen }` and exit code 1. Progress goes to stderr.

Env: `W`, `H` (1920 x 1080), `DEMOS` (`gallery,sandworm,primitives`), `PRESETS` (`high`; any of `draft,high,ultra`),
`RUNS` (3), `FRAMES` (300 measured), `WARM` (60 skipped first), `VIEW` (view name), `BEFORE=1` (also bench each demo
without the layer), `TIMEOUT` (600 s per run), `OUT` (directory for `bench.json` with all runs), `ANGLE` (`vulkan` on
Windows, `gl` elsewhere; also `d3d11`, `swiftshader` as a software smoke test), `HEADED=1`, `CHROME` (executable),
`PORT` (an already running server; otherwise the script starts its own).

**`node engine/matlayer/render.mjs`** renders media through shot mode: stills `<OUT>/<demo>-<view>.png`, for selected
views `<demo>-<view>-before.png` and the side-by-side `<demo>-<view>-before-after.png` (ffmpeg hstack, before on the
left), and one video `<OUT>/<demo>.mp4` per demo (frames in `<OUT>/frames/<demo>/`, resumable). Needs ffmpeg on PATH.

Env: `OUT` (default `engine/examples/materials-showcase/media-out`), `W`, `H` (1920 x 1080), `SPP` (stills, 16), `VSPP`
(video frames, 2), `SECONDS` (8), `FPS` (30), `DEMOS`, `STILLS=0` / `VIDEO=0` (skip either), `BEFORE=0` (skip the
before stills and pairs), `QUALITY` (`high`), `GPU=1` (real GPU through `ANGLE`; default is SwiftShader), `JOBS`
(parallel browsers, min(4, cpus / 2)), `CHROME`, `HEADED=1`, `PORT`.

**Tests.** `node engine/matlayer/test/matlayer.test.mjs` (plain node): opt-in (no layer code in an unwrapped scene's
program, `apply()` leaves the model untouched), compiler output (shared subgraphs once, unused features not emitted,
wrapper structure, frame uniforms), numerical checks of each pattern's range and Lipschitz constant, a brute-force
check that the displaced field never exceeds the true distance, decal rows and the painter.
`node engine/matlayer/test/gpu.test.mjs` compiles the three demos in headless Chrome and checks for shader errors.

## Limits and notes

- One metalness value per PBR set (`SETS[slug].metal` or `pbr({ metal })`): the packed arrays keep roughness and AO
  but not the source metal channel.
- `pbr()` plane weights and the whiteout base use the geometric normal, also under a `blend()` or a bump.
- Rotating or moving parts need a frame (`assign(..., { frame })`) or a local position node (`p:` from the wrapped
  model's own transform, as the primitives re-skin does); otherwise world-space noise and textures swim through the
  part. Displacement patterns need the same treatment (`displace(..., { frame })`).
- Decals are an unrolled list in the shader: every pixel whose id matches tests every declared decal's box. Keep the
  count modest (the gallery uses 6) and restrict them with `ids`.
- Ultra: the path tracer calls `material()` for the primary hit only and reuses that material at bounce vertices
  (engine behaviour), so the layer is not evaluated at bounce hits. The footprint is always that of a primary ray
  from the camera to the hit point.
- Displacement entries are tested in order against the id `mlBaseMap` returns at `p` (first match wins), so a
  pattern applies where its id is the nearest surface. Next to an undisplaced neighbour the
  field is not corrected for the displaced part's outward offset (at most `A gMax`), so keep amplitudes small against
  the hit epsilon at such joints.
- WebGL2 / GLSL ES 3.00 only today. All shader code is GLSL strings generated by `layer.js` and `nodes.js`; a WGSL port
  would need the same pieces (noise, triplanar with explicit gradients, curvature taps, the `map()` / `material()`
  wrapper and a replacement for the macro-based normal hook).
