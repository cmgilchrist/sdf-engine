# Gaussian splats

The splat module (`engine/splats`) draws a 3D Gaussian Splatting capture behind, and in front of, an SDF scene. The field stays a field. Splats are the standard screen-space gaussian raster: one quad per gaussian, EWA footprint, alpha blend. They are not a triangle mesh of the capture, and the SDF scene is never triangulated. A scene that does not construct a compositor does not pay for any of this.

The raymarch writes linear colour and the hit distance along the ray (metres; a miss is about 3e4). Splats are depth-sorted and projected. A fragment whose gaussian is behind that hit is discarded, so an SDF object sits inside the capture and a gaussian in front of it occludes it. The two images are then combined in linear light and tonemapped with the same curve as the engine's display pass.

## Formats

**PLY** (Inria 3DGS). Binary little-endian, binary big-endian, or ASCII. Fields are matched by property name, not by column order.

| Property | Meaning |
|---|---|
| `x y z` | Mean, in the capture's frame |
| `scale_0 scale_1 scale_2` | Natural log of the axis scales |
| `rot_0 rot_1 rot_2 rot_3` | Quaternion, **w x y z** |
| `opacity` | Logit. The renderer uses the sigmoid |
| `f_dc_0..2` | Degree-0 spherical harmonic |
| `f_rest_*` | Higher bands, channel-major: all of R, then G, then B |

Degree is 0, 1, 2, or 3 when the rest count is 0, 9, 24, or 45. The stored quaternion is `[x, y, z, w]`, matching `engine/scene/quat.js`. Degree-0 colour is `0.5 + 0.28209479177387814 * f_dc`.

**SPLAT** (32 bytes, little-endian). The compact interchange used by a number of viewers:

| Offset | Type | Contents |
|---|---|---|
| 0 | 3×f32 | Position |
| 12 | 3×f32 | Linear scale (already exponentiated) |
| 24 | 4×u8 | RGB and opacity, 0..255. RGB is the degree-0 colour above |
| 28 | 4×u8 | Quaternion **w x y z**, `round(q / \|q\| * 128 + 128)` |

Decode the quaternion with `(byte - 128) / 128` and renormalize. Bands above degree 0 do not fit, so a `.splat` write drops them.

```bash
node engine/splats/ply-to-splat.mjs capture.ply capture.splat --crop -2,-1,-2,2,2,2 --voxel 0.02 --max 200000
```

The tool crops to the box, strides the survivors, keeps the highest opacity in each voxel, then caps the count by opacity. There is no capture in the repository. `syntheticRoom` builds a small room for the demo and the tests. A page loads a user's file with `?splat=` or by dropping a `.ply` / `.splat` on the canvas.

## Projection

The camera is the engine's: Y up, looking down −Z. View depth is the distance in front of the camera, `z = -dot(position - camera, back)`.

The covariance in view space is the outer product of the rotated, scaled axes. The Jacobian of the projection is the usual EWA one (Zwicker, as used by Kerbl et al.):

```
J = | fx/z    0   -fx x / z² |
    | 0    fy/z   -fy y / z² |
```

with `fx = fy = height / (2 tan(fov/2))`. The 2D covariance is `J Σ Jᵀ` plus a 0.3px low-pass on the diagonal so a tiny gaussian does not alias to a point. Opacity is `opacity * exp(-½ dᵀ Σ⁻¹ d)`, and fragments under 1/255 are discarded.

The quad never cuts the gaussian. It is laid along the two eigenvectors of the 2D covariance and reaches `k` standard deviations on each, with `k = min(sigma, sqrt(2 ln(255 opacity)))`: the radius where alpha falls to 1/255 (3.33 for an opaque splat, less for a faint one). The fragment gets its offset in standard deviations, so the falloff is `exp(-½ d²)` exactly. Draft's `sigma` of 2.4 stops short of that radius; there the falloff is ramped to reach zero at the quad edge.

A footprint larger than `maxRadius` (a fraction of the frame height on the preset, at most 1024 px) has its eigenvalues clamped, so it is drawn as a smaller gaussian and not as a cropped one. Cropping the quad of a large gaussian leaves a flat square, which is what the first NVIDIA RTX PRO 4000 Blackwell Laptop GPU render of the Train capture showed in the foreground under the old 48 px limit.

Close to the lens the linearisation is wrong, so three guards from the reference rasterisers apply: splats nearer than 0.2 m are culled, opacity fades in from 0.2 m to 0.6 m (`near`, `nearFade` on the preset), and the Jacobian is evaluated no further than 1.3 times the frustum half-angle.

The reference implementation is `projectSplat` in `engine/splats/project.js`. The vertex shader in `splat.glsl.js` is the same arithmetic.

Colour above degree 0 is the real spherical-harmonic basis, evaluated once per gaussian toward `normalize(position - camera)`. High caps the degree at 1, ultra at 3, draft at 0 (the degree-0 colour only).

## Depth composite

Front-to-back, premultiplied, into a cleared half-float target (`EXT_float_blend`; 8-bit, with highlights clipped at 1, when that extension is missing):

```
dst.rgb = src.rgb * (1 - dst.a) + dst.rgb
dst.a   = src.a   * (1 - dst.a) + dst.a
```

`src` is `vec4(colour * opacity * exposure, opacity)`. A fragment is dropped when the SDF ray hit is closer:

```
tSplat = zView / max(dot(ray, forward), 1e-4)
keep   = tSdf >= 2.9e4  ||  tSplat <= tSdf * (1 + slope) + bias
```

Bias is a few millimetres plus a slope term, so a gaussian that straddles a surface does not flicker. The combine is

```
linear = splat.rgb + sdf.rgb * (1 - splat.a)
```

then ACES (or Khronos PBR Neutral when the renderer is in that mode), gamma 2.2, the raymarch's grain, and the display dither. The SDF colour is already exposed and vignetted. Exposure and vignette are applied to the splat term only, so an SDF pixel with no splat in front of it matches the engine's own display up to the dither (about 1 LSB).

The hit distance is available only when the scene renderer is constructed with `depthExport: true`. That flag is off by default and adds no targets and no passes. The one-line hook, and how to re-apply it, is in `REPORT.md`.

## Sort

The default sort is a 16-bit radix on view depth (near 0.05 m, far 200 m, about 3 mm per bin), front to back, on a worker. One sort is in flight; a newer camera replaces the queued one. Draft waits `sortHoldMs` (120 ms) before spending another sort on a small move. Shots and the first frame call `sortSync()` on the caller so the still is not a frame behind.

`?sort=gpu` runs a bitonic network of fragment passes (`EXT_color_buffer_float`). The compare is the one `bitonicSort` tests on the CPU. Pads carry an infinite key and sort last; the draw issues exactly `count` instances. A million splats is on the order of 210 passes, so this is not the path aimed at 60 fps.

Splats outside the frustum (with a margin of a few scales) are omitted by the worker. The GPU path keeps them and lets the vertex shader reject them.

## Alignment

`makeTransform({ scale, rotation, translation, frame })`. `frame: 'y-down'` applies 180° about X first, which is the usual fix for a COLMAP world, then the user's quaternion. Scale is per axis and is a uniform: the buffers stay in capture space.

`fitGround(cloud, transform, { percentile: 0.02, targetY: 0 })` samples up to about 20k points and returns the translation that puts that Y percentile on the target plane. The demo's "Fit ground" button does this.

## Presets and the frame budget

| Preset | Splats | SH | Radius | Sigma | SDF moving scale |
|---|---|---|---|---|---|
| draft | 100,000 | 0 | 28 px | 2.2 | 0.75 |
| high | 1,000,000 | 1 | 48 px | 2.6 | 1 |
| ultra | 1,000,000 | 3 | 96 px | 3 | 1 |

High is what a 1920×1080 frame is tuned against. The target on an RTX PRO 4000 Blackwell-class GPU is at most 16.6 ms. This repository's software GL does not measure that. `engine/splats/bench.mjs` opens the live demo at `?bench=1` (playwright-core, the same Chrome flags as `tools/gpu-probe.mjs`, plus `--enable-unsafe-webgpu --enable-features=Vulkan`, `HEADED=1` and `CHROME` honoured) and prints one JSON line per preset: per-run mean and p95, and the minimum of the means. The page publishes `window.__bench = { frames, gpuMsMean, gpuMsP95, fps }` from frames that actually drew. The sample is the disjoint-timer sum when a new query has landed, and a submit-to-done readback when the query does not advance.

## Precision and the self-check

GLSL ES gives `sampler2D` a default precision of `lowp`; `precision highp float` does not change it. SwiftShader ignores the qualifier. An RTX PRO 4000 Blackwell GPU through ANGLE Vulkan honoured it: float texels came back at 16 bits, so a sorted index above 2048 snapped to a neighbour and one above 65504 became infinite. A million-splat room drew as a strip of dotted rows (the first 65k floor splats, many times over). Two things prevent it:

- every shader with a sampler declares `precision highp sampler2D`;
- the sorted order is a `Uint32` instanced attribute (`splatIndex`), so no index passes through a float texel. Only `?sort=gpu` reads its order from a texture.

`compositor.selfCheck(camera)` verifies the GPU path with numbers. It draws a sample of the sorted order (up to 4096 splats) through the same vertex shader into a float target, one pixel per splat, and reads back the index, the stored position (x+y+z), and the footprint radius (major axis, after the clamp; 0 when culled). The same sample goes through `projectSplat` on the CPU.

| field | meaning |
|---|---|
| `indexMismatch` | sampled splats whose index did not survive the trip (must be 0) |
| `posMaxErr` | largest error of the position checksum (0 with float32 texels, about 1e-3 at half precision) |
| `visibleFrac`, `visibleFracCpu` | fraction of all splats that pass the frustum and the vertex-stage cull |
| `meanRadiusPx`, `meanRadiusPxCpu` | mean footprint radius of those splats, in pixels |
| `radiusMaxRelErr`, `visMismatch` | worst radius disagreement, and splats culled on one side only |
| `coverage`, `meanAlpha` | pixels of the accumulation target with alpha above 0.5, and its mean alpha |
| `ok` | `indexMismatch == 0`, `posMaxErr < 1e-5`, `radiusMaxRelErr < 1%`, `visMismatch` under 0.5% |

The page publishes it as `window.__splatCheck` after a shot and in `__labInfo.check`. `render.mjs` prints one `CHECK` line per still and exits 5 if any fails. `bench.mjs` stores it in each row. `coverage` is not part of `ok` (it depends on the scene), but a closed room reads about 0.9 and the broken RTX PRO 4000 Blackwell frame would have read about 0.02.

## Rendering a capture

`SPLAT=<path or url>` makes `render.mjs` load a `.splat` or `.ply` instead of the synthetic room. A local path is handed to the page by the script (nothing is copied into the tree). Placement comes from `FRAME`, `SCALE`, `YAW`, `PITCH`, `ROLL`, `TX`, `TY`, `TZ`, `GROUND=1`; `CAM=px,py,pz,tx,ty,tz[,fov]` sets one custom camera, `VIEWS` picks the stills, `NAME` the file prefix (default `capture`). The Tanks and Temples train from the antimatter15 demo set, beside the props:

```bash
curl -L -o /tmp/train.splat https://huggingface.co/cakewalk/splat-data/resolve/main/train.splat
SPLAT=/tmp/train.splat FRAME=y-down SCALE=2.3 YAW=149.84 PITCH=5.66 ROLL=-1.29 TX=-5.87 TY=1.7 TZ=-5.89 \
  VIEWS=room,wide OUT=out node engine/splats/render.mjs
```

`engine/splats/render.mjs` writes 1920×1080 stills (`splats-room.png`, `splats-close.png`, `splats-wide.png`) and an 8 s, 30 fps orbit mp4. `OUT` is the output directory. `W`, `H`, `SECONDS` (0 skips the clip), `FPS`, `SPP`, `COUNT`, `QUALITY` override the defaults. Stills use several samples. The clip uses one moving sample per frame so it matches the live picture.

## Demo

`engine/examples/splats/preview.html` raymarches five primitives (pedestal, sphere, box, torus, rod) with a tight bound, so rays that miss the sculptures fall through to the room. The room is `syntheticRoom`. SDF objects bob slightly. The camera views are `room`, `close`, `wide`, and `orbit` (12°/s).

```bash
node tools/serve.mjs
# http://127.0.0.1:5178/examples/splats/preview.html?quality=high
```

`?splats=0` is the SDF image alone, for an A/B. `?clean=1` hides the alignment strip.

## What this does not do

- Splats do not cast shadows onto the SDF, and the SDF does not shadow the splats. Occlusion is the depth test above.
- A `.splat` file has no higher spherical harmonics.
- SH is per gaussian, not per pixel.
- The CPU sort quantizes depth to 16 bits. Order inside one bin is whatever the radix left there.
- The GPU sort is a correctness option, not the 60 fps option.
- No captured scene is shipped. A large public sample, if you download one to try the loader, stays out of git.

Tests: `node engine/splats/test/splats.test.mjs` (formats, EWA, sort, the synthetic room) and `node engine/splats/test/occlusion.mjs` (a small shot: the room lifts the luminance, the backdrop pixel changes, the sphere centre does not).
