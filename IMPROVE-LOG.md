# Improvement log

Closed loop: measure every scene on the NVIDIA RTX PRO 4000 Blackwell Laptop GPU (frame time per pass, fps) and score image quality against a high-sample path-traced reference (FLIP, SSIM); find the top bottleneck and the worst quality gap; fix in parallel; keep a change only if it is faster with no quality loss, or better quality with no fps drop. Stop after two rounds in a row gain under 3 % fps and under 1 % quality, or after 8 rounds.

## Round 0: refactor (parity move)
- Module split (core, scene, render, materials, terrain, motion, kinematics, stepsdf, host, tools, examples). Pixel gate: 14/14 scenes bit-identical to the pre-refactor tree.
- RTX PRO 4000 Blackwell (Chrome on Vulkan): all 14 scenes x 3 presets pixel-identical to the pre-refactor tree at 1920x1080, 16 spp. STEP viewer (two machine-tool models, 3 views): pixel-identical, 10-15 % less time per sample, library load 2.6 s -> 0.6 s.
- Throughput metric used in every round: samples per second of a fixed 1920x1080 offline shot (16 spp, seed 1, alternating A/B in one browser, median of 3-5), so adaptive resolution and idle frames cannot skew it. Differences under about 10 % are inside the noise of a shared GPU.

| scene | preset | before (samples/s) | after (samples/s) | change |
|---|---|---|---|---|
| sandworm-turntable | draft | 10.4 | 10.3 | -1% |
| sandworm-turntable | high | 8.7 | 8.5 | -2% |
| sandworm-turntable | ultra | 5.5 | 5.5 | -0% |
| sandworm-maw | draft | 8.6 | 8.6 | +0% |
| sandworm-maw | high | 7.5 | 7.3 | -2% |
| sandworm-maw | ultra | 5.4 | 5.4 | +1% |
| sandworm-breathing | draft | 17.4 | 17.7 | +2% |
| sandworm-breathing | high | 13.1 | 8.4 | -36% |
| sandworm-breathing | ultra | 5.3 | 5.3 | -0% |
| sandworm-swallow | draft | 10.1 | 12.4 | +22% |
| sandworm-swallow | high | 8.7 | 9.7 | +11% |
| sandworm-swallow | ultra | 6.7 | 5.7 | -16% |
| chase-follow-6 | draft | 17.9 | 17.9 | +0% |
| chase-follow-6 | high | 10.2 | 9.4 | -9% |
| chase-follow-6 | ultra | 7.3 | 7.4 | +1% |
| chase-follow-12 | draft | 17.0 | 16.9 | -1% |
| chase-follow-12 | high | 10.1 | 9.6 | -5% |
| chase-follow-12 | ultra | 7.4 | 7.4 | -0% |
| chase-wide-3 | draft | 49.7 | 48.2 | -3% |
| chase-wide-3 | high | 39.8 | 39.6 | -1% |
| chase-wide-3 | ultra | 31.5 | 31.3 | -1% |
| chase-wide-15 | draft | 17.1 | 17.0 | -1% |
| chase-wide-15 | high | 9.3 | 9.1 | -3% |
| chase-wide-15 | ultra | 6.9 | 6.9 | -0% |
| creature-follow | draft | 6.9 | 7.0 | +2% |
| creature-follow | high | 4.4 | 4.7 | +7% |
| creature-follow | ultra | 3.0 | 3.0 | -2% |
| creature-wide | draft | 16.0 | 15.6 | -2% |
| creature-wide | high | 12.7 | 14.6 | +14% |
| creature-wide | ultra | 10.8 | 10.2 | -5% |
| primitives-library | draft | 22.0 | 21.7 | -1% |
| primitives-library | high | 8.5 | 16.5 | +94% |
| primitives-library | ultra | 6.9 | 7.3 | +5% |
| worldbench-follow | draft | 4.1 | 9.4 | +128% |
| worldbench-follow | high | 9.3 | 9.2 | -1% |
| worldbench-follow | ultra | 7.4 | 7.9 | +6% |
| worldbench-wide | draft | 20.4 | 20.1 | -1% |
| worldbench-wide | high | 10.2 | 10.1 | -1% |
| worldbench-wide | ultra | 11.4 | 11.6 | +1% |
| worldbench-sculpt | draft | 14.9 | 14.0 | -6% |
| worldbench-sculpt | high | 10.4 | 8.7 | -16% |
| worldbench-sculpt | ultra | 3.0 | 3.6 | +18% |- Commit: a9fcf06 (refactor).

## Round 1
Measured on the RTX PRO 4000 Blackwell per change (A/B in one browser, 1920x1080, 16 spp, min of 5-7 reps) and scored against a 256-sample path-traced reference (FLIP, SSIM).

Kept:
- High/draft shading: the fill light now gets the same GGX specular lobe the path tracer gives it. Only scenes with a fill light change (primitives). Primitives vs the path-traced reference, RTX PRO 4000 Blackwell: High FLIP 0.180 -> 0.074 (-59 %), SSIM 0.824 -> 0.891; Draft FLIP 0.188 -> 0.089; moving frames FLIP 0.184 -> 0.084. Every other scene is pixel-identical. Speed unchanged.
- Debug map()-evaluation counter (off by default, no shader change when off).
- Code/comment audit (24 items): chase aggression default (`+p.aggression ?? 0.8` gave NaN, so the default never applied; now a finite check with default 0.8), mesh-pipeline atlas loop stops after its last rebuild round instead of rescaling with nothing left to rebuild, unreachable camera nudge and a stub evaluator removed, adaptive-resolution, crater, worm-offset, terrain-curvature, lattice and kinematics comments corrected to match the code.
- New tool engine/tools/ab-bench.mjs (the A/B throughput and quality-capture tool used here).

Measured and rejected (the software renderer's evaluation counters predicted gains that the RTX PRO 4000 Blackwell did not show):
- Sandworm per-pixel hoisting, rim-chunk skip, Voronoi seed reuse, needle table: 0 % to 30 % slower on the RTX PRO 4000 Blackwell (register pressure from new global arrays).
- Spline coefficients in uniform arrays: chase 3-4x slower (dynamically indexed uniform arrays on ANGLE Vulkan).
- Material evaluation inside the march loop: chase High 30 % slower.
- Lit-side shadow-ray exit: 72 % fewer shadow evaluations in the software renderer, no RTX PRO 4000 Blackwell gain on High, draft slower.
- Removing the unused terrain-clearance branch: draft world scenes 30-50 % slower at identical pixels (kept, with a comment).
- Hit refinement and over-relaxation-aware steps: changed the image without being better on every scene.

Result: fps unchanged (within 2 %); quality score up on primitives (FLIP -59 %), unchanged elsewhere.

## Round 2
Tried: shell-level hit refinement (+ relaxed steps), half-vector Fresnel variants for the hybrid shading, regional slope bounds for the terrain march, exact maw skip for the sandworm body. None passed: either the image changed on some scene without being better everywhere, or the RTX PRO 4000 Blackwell showed no gain (maw skip: within 1 % on turntable, maw and swallow at every preset). Gain under 3 % fps and under 1 % quality: first round below the stop threshold.


## Round 3: final chase adopted, worm speed
- Chase: the final chase (worm kit, new dunes with curved ripples, follow rig with look point, quintic strike, sim-driven gape) now lives in engine/examples/chase and engine/examples/wormkit. Generic parts went to the engine as options with old defaults: dunes `ripples: 'curved'`, strike `profile: 'quintic'`, follow tracker `look`. Box gate vs the live lab: 8/8 chase scenes 0.000 / 0.000; all other scenes 0.000 / 0.000 vs round 2. Sim determinism test passes.
- Env.fillSpec: per-model weight of the round-1 fill specular (default 1). On the chase, whose fill light stands in for sky bounce, the lobe scored slightly worse against the path tracer (FLIP +3-5 % on all 8 chase views), so the chase sets 0 and keeps the live look; primitives keep the round-1 gain.
- Kept: worm material lookup bounded by the head radius instead of searching every segment (pixel-identical); ray-to-segment-sphere reject before the exact ray/capsule mask test (pixel-identical).
- Rejected on the RTX PRO 4000 Blackwell: best-first segment build (0-12 % slower), point-query segment mask (1-3 % slower), Newton reuse, lazy angle and packed maw uniforms (within 1 %).

RTX PRO 4000 Blackwell, High, 1920x1080 native, no adaptive scaling (ms per sample of a 16-spp still, min of 5; lower is better):

| chase view | before | after | change |
|---|---|---|---|
| follow t12 | 32.2 | 31.0 | -4 % |
| follow t14 | 35.6 | 34.0 | -5 % |
| wide t3 | 19.2 | 19.4 | +1 % (noise) |
| wide t15 | 57.6 | 54.5 | -5 % |
| director t9 | 30.4 | 29.0 | -5 % |
| director t13 (open maw) | 97.4 | 85.6 | -12 % |
| director t15 | 31.5 | 30.1 | -5 % |

Live follow rig through breach, chase and strike (t 8-20), accumulation pass GPU ms at native 1080p, two runs each: before 15.0-19.1 ms (mean 16.2, 52-67 fps GPU ceiling); after 13.9-17.7 ms (mean 14.9, 57-72 fps). Mean frame now fits the 16.6 ms budget; the worst strike frames still peak just above it.


## Round 4: High recovered, worm segment builds
- A full before/after pass (pre-refactor tree vs round 3, every scene, 7 reps) showed High 3-8 % slower on the non-chase scenes, already from the refactor: setting up the ambient ray inside the inner loop (so a pixel could start it without waiting for its neighbours' shadow rays) is slower on the RTX PRO 4000 Blackwell. Moved back to the inner loop's exit, pixel-identical: High +4 to +8 % (sandworm turntable +5 %, maw +6 %, primitives +4 %, worldbench wide +7 %, sculpt +8 %), draft within 2 %.
- Worm: Catmull-Rom tangents uploaded per segment (no sqrt/divide in the cubic build), Newton steps reuse the cubic value. Pixel-identical. Chase High still shots 1-5 % faster (director t13 -5 %, wide t15 -5 %, follow t12 -3 %).
- Rejected: lazy angle, packed chord length (within 1 %).
- New tool engine/tools/frame-sweep.mjs: moving-frame GPU time per animation time, min of N passes. It shows what phase-averaged probes hid: in the follow view the breach (t 4-7) and the dive (t 19.5-21.5) cost 25-38 ms at native 1080p, the strike 16-19 ms, the rest 13-15 ms.


## Round 5 (in progress): spray grains
- Checkpoint 00:35: committed f74f425 (round 4). Breach/dive cost traced to the spray (66-72 grains under one bound sphere that fills the view: ~1000-1350 grain tests per pixel). Candidate r5/03 (grains in 6 bound groups + spray starts from the world's current distance, exact): RTX PRO 4000 Blackwell follow view, breach t 3.5-7.5 mean 29.8 -> 21.2 ms (worst 41.4 -> 30.5), dive t 19-22 mean 22.2 -> 14.0 ms (worst 29.4 -> 18.0). Box gate running. Round 6 session (finer grain groups, strike shadow/worm skips) running.
- Checkpoint 00:55: r5/03 full-chase RTX PRO 4000 Blackwell sweep (native 1080p High, moving frames, min of 3): follow mean 16.1 -> 13.9 ms (62 -> 72 fps), worst 38.1 -> 28.6 ms (breach t 6); wide mean 18.6 -> 16.1 ms; director mean 19.6 -> 17.0 ms. Catalog refresh finished (214 sections, 307 pages, unexplained 24 -> 13; all 24 earlier items confirmed fixed).

## Round 5: spray grains (breach and dive)
- Cause of the breach (t 4-7) and dive (t 19.5-22) peaks: 66-72 spray grains under one bound sphere that fills the view, ~1000-1350 grain tests per pixel. Kept, both exact (the spray field is a minimum over grains; a skipped group cannot lower it): grains grouped by JS each frame into a two-level bound hierarchy (4 x 3 groups of 6), and the spray starts from the distance the world already holds at the point (new optional world-object flag `cut: true`; objects without it generate the same GLSL). RTX PRO 4000 Blackwell gate (Chrome/Vulkan, all 18 scenes + chase t 5.5 and t 20): 0.000 / 0.000.
- Rejected: dropping the spray per ray range (changes the primary step sequence, gate fail), worm empty-zone mask (strike 20 % slower), worm tap mask (no gain).

RTX PRO 4000 Blackwell, native 1920x1080, High, moving frames, TAA off, min of 3 sweeps (ms per frame; fps in brackets):

| chase, follow view | round 4 | round 5 |
|---|---|---|
| whole run, mean | 16.1 (62) | 13.6 (73) |
| breach t 3.5-7.5, mean / worst | 29.8 / 41.4 | 19.3 / 24.3 |
| dive t 19-22, mean / worst | 22.2 / 29.4 | 13.7 / 19.8 |
| strike t 12-16, mean / worst | 16.6 / 19.0 | 16.4 / 19.1 (unchanged; no spray there) |

- Commit: 2747d20 (round 5). Next: strike frames (follow t 12.75-15.25, 16-19 ms) and the rest of the breach (worst 24 ms).
- Checkpoint 01:25: r5f full follow sweep (RTX PRO 4000 Blackwell): mean 13.58 ms (74 fps), worst 25.3 ms at breach t 5.25. Round 7 session (shadow ceiling, spray nearest-first) running.
- Checkpoint 01:30: r5f sweeps: wide mean 16.05 ms (worst 28.1 at strike t 14.25), director mean 16.8 ms (worst 58.2 at maw close-up t 13).
- Checkpoint 01:55: r7/01 shadow-ray end (model hook sceneShadowEnd, world option shadowEnd): RTX PRO 4000 Blackwell gate PASS on 10 chase + 10 other scenes; follow strike t 12-16 mean 17.2 -> 15.1 ms, worst 21.6 -> 17.2 ms; breach unchanged. r7/02 nearest-first spray: slower (breach worst 24.9 -> 30.6), rejected.

## Round 6: shadow rays end early (strike)
- Shadow rays used to walk to the top of the scene box at the capped step (16.5 map() calls per pixel at the strike). New optional model hook `sceneShadowEnd(ang)` (world option `shadowEnd: true`, the chase opts in): a shadow ray ends once it is past every object's range and high enough above the terrain's max height that no later sample can fall below the clearance angle that still changes the result. Models without the hook compile to the same program text as before (pins unchanged). RTX PRO 4000 Blackwell gate: 0.000 / 0.000 on all 20 scenes.
- Rejected: nearest-first spray groups (breach worst 24.9 -> 30.6 ms), finer spray groups (no gain over 4 x 3).
- Follow view, RTX PRO 4000 Blackwell native 1080p High, moving frames, min of 3: strike t 12-16 mean 17.2 -> 15.1 ms, worst 21.6 -> 17.2 ms; breach unchanged.

- Commit: 404ba3c (round 6). Final measurement job (full sweeps, base vs final all scenes with quality) started 01:45.
- Checkpoint 01:55: final job running on the RTX PRO 4000 Blackwell; round 8 session running.
- Checkpoint 02:05: r6f full sweeps (RTX PRO 4000 Blackwell, native 1080p High, min of 3): follow mean 12.9 ms (77 fps), t 7.5-19 mean 14.1 / max 17.6, breach max 26.6, dive max 17.3, 16/97 frames over 16.6 ms (r4f: 35/97); wide mean 14.8 (r4f 18.6); director mean 17.3 (r4f 19.5), maw close-up still 59 ms. Testing r8/02 worm segment groups.
- Checkpoint 02:15: final job27 at worldbench quality captures; job28 (r8/02 gate + strike sweeps) queued behind it.
- Checkpoint 02:30: final job27 non-chase part done, chase part running.
- Checkpoint 02:42: final quality (RTX PRO 4000 Blackwell, FLIP/SSIM vs 256-spp path-traced reference): chase all 8 views identical to the live lab's renderer; primitives High FLIP 0.180 -> 0.074, Draft 0.188 -> 0.089; every other scene identical. Chase stills (16 spp 1080p) vs live renderer: 5-37 % faster. r8/02 RTX PRO 4000 Blackwell gate PASS; strike sweeps running.

## Round 7 (not merged) and stop
- Worm segment groups (4 bound spheres of 6 segments, exact, world cut): RTX PRO 4000 Blackwell gate 0.000 on the chase set, but the RTX PRO 4000 Blackwell became shared with other Chrome GPU work during its timing (the same scene read 26-57 ms between passes), so no keep decision could be made. Left out of main. Loop stopped here: the GPU can no longer be measured to the 3 % the stop rule needs.

## Final state (main at the round-6 commit)
Chase, native 1920x1080, High, moving frames, no adaptive scaling, RTX PRO 4000 Blackwell laptop GPU (Chrome, ANGLE Vulkan), min of 3 sweeps over t 0-24 in 0.25 s steps:

| view | round 3 (chase adopted) | final | frames over 16.6 ms |
|---|---|---|---|
| follow, mean | 16.4 ms (61 fps) | 12.9 ms (77 fps) | 35/97 -> 16/97 |
| follow, run t 7.5-19 mean / worst | 15.1 / 19.0 | 14.1 / 17.6 | |
| follow, strike t 12.75-15.25 worst | 19.2 | 17.2-17.6 | |
| follow, breach t 3.5-7.5 worst | 38.8 | 24-26.6 | |
| follow, dive t 19-22 worst | 36.3 | 17.3 | |
| wide, mean | 18.7 | 14.8 | 53/97 -> 39/97 |
| director, mean | 20.6 | 17.3 | worst: maw close-up t 13, 59 ms |

Image quality vs a 256-sample path-traced reference (FLIP lower is better): chase identical to the live renderer on all 8 views; primitives High 0.180 -> 0.074, Draft 0.188 -> 0.089 (SSIM 0.82 -> 0.89); all other scenes identical. Every kept change passed the pixel gate at 0.000 / 0.000.

