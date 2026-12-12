# Performance

Every number here was measured on an **NVIDIA RTX PRO 4000 Blackwell Laptop GPU** (16 GB) in Chrome with
`--use-angle=vulkan`, at a 1920x1080 viewport, with `engine/tools/gpu-probe.mjs` running 8 s per phase.

**Phases**
- **still:** the camera is parked and samples accumulate.
- **orbit:** a simulated camera drag.
- **orbit+anim:** a drag while the animation plays.

**Columns**
- **fps:** frames drawn per second.
- **GPU ms:** mean GPU time per frame (`EXT_disjoint_timer_query`).
- **res:** the internal resolution at the end of the phase (adaptive scale).

"Before" is the straight port and renderer; "after" adds the performance layer (bounds and early-outs, per-ray culling,
footprint LOD, shadow and AO proxies, baked static parts, accumulation and adaptive resolution).

## Sandworm example, turntable view

| preset | phase | before fps | before GPU ms | after fps | after GPU ms | after res |
|---|---|---|---|---|---|---|
| Draft | still | 35.8 | — | 40.2 | 34.9 | 1920x1080 |
| Draft | orbit | 205 | 6.9 | 170 | 9.9 | 1440x810 |
| Draft | orbit+anim | 196 | — | 160 | 10.4 | 1920x1080 |
| High | still | 72.6 | 89.7 | 50.4 | **9.1** | 1920x1080 |
| High | orbit | 219 | 5.9 (at x0.69) | 122 | 15.3 | 1248x702 |
| High | orbit+anim | 133 | 9.7 | **159** | 10.9 | 1632x918 |
| Ultra (path traced) | still | **0.1** (8.3 s frame) | — | **87.5** | 13.4 | 1920x1080 |
| Ultra | orbit+anim | 14 | — | **28** | 43.2 | 1248x702 |

- Time to first frame on High went from about 12 s to 3.2 s. Shader compile on Vulkan is 0.1–0.2 s per preset.
- High reaches a converged 64-sample still in 0.03 s, down from about 1 s.
- In the "before" run the probe counted animation ticks rather than drawn frames, so those fps values read high.
  GPU ms is the reliable comparison.

## Sandworm example, maw close-up (the heaviest view)

| preset | phase | before GPU ms | after GPU ms |
|---|---|---|---|
| High | orbit | 168 | 42 at full res (13.3 at adaptive 960x540, 161 fps) |
| High | still | 11.3 (turntable) | 5.5 (turntable), 15.3 (maw) |
| Ultra | still | — | 47 fps, 17.1 ms |

## World layer (world bench: dunes, terrain stamps, moving worm, running target, detailed sculpture)

"Off" means `?wperf=0&wlod=0&wshadow=0&lod=0`. "On" means the per-ray terrain march, per-ray object culling,
footprint LOD and shadow proxies.

| view | preset | phase | off fps | off GPU ms | on fps | on GPU ms |
|---|---|---|---|---|---|---|
| sculpture close-up | High | orbit+anim | 14 | 33.7 | **74.7** | 18.8 |
| sculpture close-up | High | orbit | 74.8 | 26.2 | 100.8 | 15.8 |
| sculpture close-up | Draft | still | 13.1 | 73.6 | 45.3 | 17.8 |
| chase follow camera | High | orbit | 153 | 12.5 | 140 | **10.0** (at full 1920x1080) |
| chase follow camera | Draft | orbit+anim | 89 | 14.5 | 114 | 13.3 |
| wide camera | High | orbit | 64 | 12.7 (at 1344x756) | **115** | 11.0 (at full 1920x1080) |
| wide camera | High | orbit+anim | 93 | 11.0 | **138** | 11.4 |

The "on" rows render at a higher internal resolution in the same or less GPU time.

### GPU ms per full-resolution frame (gpuMs / scale², lower is better)

| view / phase | before | world systems only | after | change |
|---|---|---|---|---|
| sculpture close-up, Draft orbit | 76.8 ms (scale 0.40) | 53.3 (0.47) | **42.7** (0.55) | **-44%** |
| sculpture close-up, High orbit | 104.7 ms (0.50) | 84.8 (0.50) | **52.2** (0.55) | **-50%** |
| sculpture close-up, High orbit+anim | 134.7 ms (0.50), **14 fps** | 115 (0.50), 58 fps | **75.2** (0.50), **75 fps** | **-44%** |
| follow (low, grazing), Draft orbit | 11.3 ms (0.84) | – | **9.7** (0.71) | -14% |
| follow, High orbit | 17.6 ms (0.84) | – | **12.1** (0.91) | -31% |
| follow, High orbit+anim | 13.4 ms (0.95) | – | **12.4** (0.99) | -7% |
| wide, Draft orbit | 10.1 ms (1.0) | – | **8.8** (1.0) | -12% |
| wide, High orbit | 14.3 ms (0.94) | – | **11.0** (1.0) | -23% |
| wide, High orbit+anim | 11.7 ms (0.97) | – | **11.4** (1.0) | -2% |

- Terrain plus a few moving objects already costs only about 9–12 ms per full 1080p frame (80–110 fps while moving);
  the per-ray terrain march and the proxies add 7–31%.
- The heavy case is a detailed creature filling the frame: world-layer culling and proxies take 23–31% off and the
  creature's own LOD the rest, -44 to -50% in total. In the worst phase (High, orbit plus animation) the drawn frame rate
  goes from 14 to 75 fps.
- Still-phase GPU ms is unreliable in these probes: High splits each accumulation sample into strips.

## Where each technique lives

| technique | module |
|---|---|
| over-relaxed sphere tracing with safe fallback, presets as data, shader variants per preset, program cache, parallel compile | `engine/render` (`shaders/march.glsl.js`, `presets.js`, `shader.js`) |
| accumulation, TAA, adaptive internal resolution, strip-split still samples, dirty-checked uniforms | `engine/render/renderer.js` |
| dirty-row / dirty-column texture uploads (terrain stamps, data textures) | `engine/render/textures.js`, `engine/terrain` |
| per-object bounds, per-ray culling, shadow / AO proxies | `engine/scene` (world layer) |
| bounds tree (BVH) for many objects or parts | `engine/scene/bvh*.js`, `engine/stepsdf` |
| per-ray terrain march, footprint LOD (`worldFade`) | `engine/render/worldperf.glsl.js` |
| domain repetition with LOD, Lipschitz-tracked ops | `engine/core` (`repeat.glsl.js`, `lipschitz.glsl.js`) |
| baked static distance fields (R16F 3D) | `engine/scene/bake` |
| sim off the main thread (Web Worker, exact snapshots) | `engine/motion/simhost.js` |
| sandworm-specific LOD, needle culling, baked base | `engine/examples/sandworm` (`perf.js`, `bake.js`) |

Per-pass GPU ms: `gpu-probe.mjs` loads pages with `?passms=1` and prints a second table from `window.__labPassMs`
(`accum`, `taa`, `copy`, `display`). Image parity between two engine trees: `node tools/gate.mjs --base <other engine dir>`.

## Reproduce

```sh
cd engine && npm install
ANGLE=vulkan HEADED=1 node tools/gpu-probe.mjs /examples/sandworm/preview.html 8      # Windows laptop: discrete GPU
VIEW=follow node tools/gpu-probe.mjs /examples/worldbench/preview.html 8
```
On hybrid laptops make sure the browser runs on the discrete GPU (ANGLE GL tends to pick the integrated one).
