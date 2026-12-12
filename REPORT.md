# Gaussian splat compositing

SDF sculptures are raymarched. A 3D Gaussian Splatting capture is drawn as screen-space quads (one quad per gaussian, EWA footprint, alpha blend) and depth-composited against the raymarch hit distance. Splats in front of an SDF hit occlude it. SDF hits occlude splats behind them. Misses show the capture. The quads are the standard 3DGS raster, not a mesh of the scene. The field is never triangulated.

A scene that does not construct a compositor pays nothing. The only change to an existing file is the hook below, and it is off unless `opts.depthExport` is set.

## Hook

`5e24fd9` — `hook: expose SDF linear depth when opts.depthExport is set`

`engine/render/renderer.js` gains `depthExport()`. It returns the on-screen linear colour and the primary hit distance (metres along the ray; a miss is about 3e4 or more), plus view size, canvas size, tonemap id, and exposure. No extra targets or passes. Re-apply this commit if a parallel tree replaces `renderer.js`.

## API

Import from `engine/splats/index.js`.

- `parsePly`, `parseSplat`, `parseGaussian`, `loadGaussian`, `writeSplat`, `decimate`, `fitCount` — 3DGS `.ply` (binary or ASCII, property names, log scale, quat wxyz, opacity logit, SH DC and optional higher bands, channel-major `f_rest`) and the 32-byte `.splat` record (xyz, linear scale, rgba, quat wxyz packed as `round(q * 128 + 128)`). `.splat` stores degree-0 colour and drops higher SH.
- `syntheticRoom(n, seed)`, `ROOM` — deterministic room of degree-0 gaussians. No capture is committed.
- `makeTransform({ scale, rotation, translation, frame })`, `transformPoint`, `fitGround` — scale, quaternion (xyzw), translation. `frame: 'y-down'` is 180° about X so a COLMAP-style capture sits in this engine's Y-up metres. `fitGround` shifts translation so a low percentile of Y lands on a target height.
- `createSplatCompositor(THREE, renderer, opts)` — `setCloud`, `setTransform`, `setPreset`, `setSort('worker'|'gpu'|'sync')`, `composite(depthExport, camera, { exposure, vignette, grainSeed })`, `sortSync`, `dispose`. Stats include count, drawn, sort mode, sort ms, float-blend, SH degree.
- `SPLAT_PRESETS` / `splatPreset(name, overrides)` — `draft` (100k, SH 0, radius 28, sigma 2.2, sort hold 120 ms, SDF moving scale 0.75), `high` (1M, SH 1, radius 48, sigma 2.6, hold 0, scale 1), `ultra` (1M, SH 3, radius 96, sigma 3). High is the knob for a 16.6 ms frame after an RTX measurement.
- `createSorter` (16-bit view-depth radix, worker by default), `createGpuSorter` (optional bitonic fragment passes, `?sort=gpu`), `projectSplat` (same EWA math as the shader).

Sort is front-to-back. Fragments behind the SDF hit are discarded (`tSplat <= tSdf * (1 + slope) + bias`, or the ray missed). Survivors accumulate premultiplied into a half-float target when `EXT_float_blend` is present. Without that extension the target is 8-bit and values above 1 clip. The combine pass is `splat + sdf * (1 - a)`, then the engine ACES or PBR Neutral curve, gamma 2.2, the SDF grain, and the display dither. Vignette applies only to the splat term. Exposure multiplies the splat only. The SDF colour is already exposed and vignetted by the raymarch.

## Demo

`engine/examples/splats/preview.html` — own page, not the raylab host. SDF props are a pedestal, a bobbing sphere, a round box, a torus, and a capsule, all primitives. The room is `syntheticRoom`.

```bash
cd engine && node tools/serve.mjs
# http://127.0.0.1:5178/examples/splats/preview.html
```

URL: `quality` or `q` (`draft|high|ultra`), `count`, `sort` (`worker|gpu|sync`), `splat` (path to a `.ply` or `.splat`), `splats=0` (SDF only), `frame=y-up|y-down`, `scale`, `yaw`, `pitch`, `roll` (degrees), `tx`, `ty`, `tz`, `ground=1`, `bench=1`, `shot`, `view` (`room|close|wide|orbit`), `t`, `w`, `h`, `spp`, `moving=1`, `taa`, `dpr`, `bob`, `clean=1`. A `.ply` or `.splat` file can be dropped on the page.

`?bench=1` orbits and sets `window.__bench = { frames, gpuMsMean, gpuMsP95, fps }`. A sample is a frame that drew. The value is the sum of the raymarch, TAA, and splat disjoint-timer queries when a new result has landed, otherwise that frame is timed submit-to-done.

## Tools

```bash
node engine/splats/ply-to-splat.mjs in.ply out.splat [--crop minx,miny,minz,maxx,maxy,maxz] [--max N] [--stride K] [--voxel S]
node engine/splats/test/splats.test.mjs
node engine/splats/test/occlusion.mjs          # ANGLE=swiftshader by default
node engine/splats/bench.mjs                   # W H PRESETS COUNT RUNS FRAMES HEADED CHROME ANGLE OUT
node engine/splats/render.mjs                  # OUT W H SECONDS FPS SPP COUNT QUALITY HEADED CHROME ANGLE
```

`bench.mjs` prints one JSON line per preset at the requested size (default 1920×1080, preset `high`, `RUNS` 3). `gpuMsMean` is the minimum of the run means. Launch flags match `tools/gpu-probe.mjs`, plus `--enable-unsafe-webgpu` and `--enable-features=Vulkan`. `ANGLE` defaults to `vulkan` on Windows and `gl` elsewhere. `HEADED=1` and `CHROME` are honoured.

`render.mjs` loads the page once and writes `splats-room.png`, `splats-close.png`, `splats-wide.png`, and `splats-orbit.mp4` (H.264, yuv420p, crf 20, +faststart). Defaults are 1920×1080, 8 s, 30 fps, 8 spp, quality high.

## Files

- `engine/splats/` — formats, pack, EWA, sort, worker, GPU bitonic, compositor, shaders, presets, synthetic room, CLI, bench, render, tests, README
- `engine/examples/splats/` — scene, views, preview page
- `docs/SPLATS.md` — raster, depth composite, formats, presets, limits
- `engine/render/renderer.js` — hook only (commit `5e24fd9`)

## Tests on this machine

SwiftShader only. These times do not predict an RTX.

- `node engine/splats/test/splats.test.mjs` — exit 0.
- Occlusion smoke, 160×90, 4000 splats, room at t=0.4: page clean, mean luminance 150.4 with the room and 23.3 SDF-only, sphere-centre mean channel difference 0, backdrop mean channel difference 157.
- Bench smoke, 160×90, high, 2000 splats, one run: `gpuMsMean` 545 ms, `gpuMsP95` 1577 ms, 2.7 fps.
- Render script at 1920×1080, high, 2000 splats, spp 1, 0.2 s at 10 fps (two frames): `splats-room.png`, `splats-close.png`, and `splats-wide.png` are 1920×1080 (mean luminance about 125, 121, and 148). `splats-orbit.mp4` is H.264 1920×1080, 0.2 s, 10 fps. The default 8 s / 30 fps / spp 8 / preset splat count path is the same script. It was not run here at a million splats. A million-splat 1080p pass on SwiftShader would not finish in a useful time and would not predict the RTX.

The 1920×1080 room still shows the pedestal, sphere, torus, rod, and box inside the gaussian room, with the window and foliage in the capture.

## Pixel gate

`node tools/gate.mjs --base <main at 55c1222> --no-time`, 480×270, spp 2, every scene in `tools/gate-scenes.json`. Pixel limit is mean |d| ≤ 0.5 and px>16 ≤ 0.05%. Timing was not collected (`--no-time`). The hook adds no GPU work when `depthExport` is off.

| scene | mean \|d\| | px>16 | result |
|---|---:|---:|---|
| sandworm-turntable, maw, breathing, swallow | 0 | 0 | N/A |
| chase-follow-6, 12, 14 | 0 | 0 | PASS |
| chase-wide-3, 15 | 0 | 0 | PASS |
| chase-director-9, 13, 15 | 0 | 0 | PASS |
| creature-follow, creature-wide | 0 | 0 | PASS |
| primitives-library | 0 | 0 | PASS |
| worldbench-follow, wide, sculpt | 0 | 0 | N/A |

Sandworm N/A: both trees ship the same 133-byte `examples/sandworm/baked/base.r16f.bin`. The byte length is odd, so `Uint16Array` rejects it and the loader logs that error on both sides. The images match. This module does not touch that file.

Worldbench N/A: those scenes load the same sandworm volume (`swBaseTex`). Both trees log the same error. Mean |d| is 0 and px>16 is 0.

## Limits

- Splats do not cast or receive SDF shadows, and they are not in the field.
- `.splat` drops SH above degree 0. Higher bands from `.ply` are evaluated per gaussian (the vertex), capped by the preset.
- CPU sort keys are 16-bit over 0.05–200 m (about 3 mm). The GPU bitonic path uses full float view-z, so order can differ inside one bin. At a million splats the bitonic net is about 210 fragment passes, so it is not the frame-rate path. The worker radix sort is the default.
- No captured scan is in the repo. Load one with `?splat=` or by dropping a file. `ply-to-splat.mjs` crops and decimates.
- 60 fps at 1920×1080 High with about a million splats is the RTX target. It was not measured here.

## Left out

Inria's rasterizer is not vendored (its licence is not MIT). The EWA Jacobian, SH basis, and `.splat` layout are implemented here and cited in `docs/SPLATS.md`. A back-to-front 8-bit path is the automatic fallback when float blending is missing. It is not a second renderer.

DONE
