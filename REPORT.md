# REPORT: fluid + shared water shading (branch feat/fluid)

## What was built

| module | content |
|---|---|
| `engine/water/` | Generic liquid shading (no coolant or particle code): exact dielectric Fresnel (+ Schlick), reflection, sun-shadow and refraction rays marched against the scene SDF (exact, not screen space), Beer-Lambert absorption, single-scatter in-scattering with a milky / emulsion mode as parameters, foam / aeration mask input, GGX glint. `Water` struct + `waterShade()`; cost knobs per quality preset. |
| `engine/fluid/` | GPU particle fluid: MLS-MPM / APIC (default) and PBF (the SPH baseline), both WebGL2 GPGPU in the renderer's GL context; collision against the scene SDF (same GLSL the renderer marches: distance, gradient normal, friction, restitution, velocity of moving links); particles -> density volume -> raymarched iso-surface; shallow-water heightfield (virtual pipes) with drains and particle <-> pool conversion; thin film along the SDF tangent plane rendered as a wet layer; liquid shadows; coolant preset; bench, render and test scripts. |
| `engine/examples/coolant/` | Generic benchtop mill from SDF primitives only (enclosure with window, chip trough + drain, T-slot table, vise, workpiece, head on X / Z links, fluted end mill, two nozzles), kinematic chain, 20 s M-code script, live page. |
| `docs/FLUID.md` | Solver choice, comparison, parameters, presets, API, limits. |

No existing file was modified (`git diff --name-status 55c1222 HEAD` lists additions only). No hook commit was needed:
the liquid enters the renderer through hooks that already exist (`atmosphere()`, `material()`, `mapShadow()`, and
`sr.uniforms` for the simulation's textures).

## How it fits together

- The scene's distance field is one self-contained GLSL chunk. The scene model uses it for `map()`, and `createFluid`
  compiles the same text into the particle, film and terrain shaders (`opts.collider`). Kinematic poses reach both as
  uniforms, so the moving head pushes liquid and the tool's surface velocity enters the friction.
- Particles carry jets and splashes; liquid that calms down on the terrain joins the heightfield (pools, run-off,
  drain); liquid that ends on steep surfaces joins the film (sheets and rivulets on walls, window, vise faces); film
  reaching the floor runs into the heightfield; strong impacts throw pool liquid back up as particles.
- Rendering: the engine shades the opaque scene (film wetness applied in `material()`), then `atmosphere()` marches the
  liquid (density iso-surface with an occupancy skip structure, plus the pool surface) and `engine/water` shades it.
  Shadow and AO rays see the particle liquid through `mapShadow()`.

## Decisions to know about

1. **Simulation backend: WebGL2 GPGPU, not WebGPU compute.** I tested the handoff the task suggests (WebGPU canvas ->
   `texImage2D` into the WebGL2 raymarcher) in headless Chrome 157 on this box: an `rgba16float` canvas arrived as
   zeros, and the render-pass variant lost the GPU process. It could not be validated here and cannot be measured before
   the RTX run. Also, particles collide with the scene's field, which scenes supply as GLSL; a compute backend needs it
   in WGSL. So the simulation runs in the renderer's own context (zero copies, no latency). MLS-MPM needs only
   scatter-add, a grid pass and gather, which WebGL2 does natively. `fluidSupport(gl)` feature-detects; without float
   render targets the demo shows the dry machine with a notice. The passes map one to one onto compute passes once the
   engine's WebGPU renderer lands. **There is no WebGPU path in this delivery.**
2. **Default solver: MLS-MPM.** Both solvers run the same scene. PBF holds the liquid as a rounded clump at the impact
   point and sheds drops; MLS-MPM spreads it into a sheet that runs off the part, with fewer passes and a cost that does
   not grow with crowding. On SwiftShader the two cost the same order per frame (inside the noise of a loaded box), so
   the equal-fps comparison is not settled here: `SOLVERS=mpm,pbf node engine/fluid/bench.mjs` gives it on the RTX.
   PBF's neighbour grid is lossy by construction in WebGL2 (4 index slots per cell, MAX blending); see docs.
3. **Speeds are scaled.** Explicit stepping caps particle speed near `dx/dt` (about 2.3 m/s with the presets). The
   coolant preset computes the physical exit speed from pressure (0.6 bar -> 9.9 m/s) and applies `velocityScale` 0.22
   plus the CFL clamp; the stream is widened so the flow (L/min) stays right.
4. **Cutter spray is injected.** The cutter's 5 m/s surface is beyond what the grid resolves, so the demo adds a fan
   emitter at the tool (20 % of the flow while the spindle turns) for the spray that reaches the walls. Liquid touching
   moving solids can also be entrained by contact (`drag`, off by default): in tests that threw one thick rope of liquid
   instead of spray and emptied the part, so the fan emitter is used instead.

## API (short)

```js
import { createFluid, attachFluid, createCoolant, fluidSupport, FLUID_RENDER_GLSL, FLUID_FILM_DECL, FLUID_PRESETS, COOLANT_FLUIDS } from './engine/fluid/index.js';
import { WATER_GLSL, waterDefines, WATER_PRESETS } from './engine/water/index.js';

const fluid = createFluid(gl, { bounds, solver: 'mpm' | 'pbf', quality: 'draft' | 'high' | 'ultra',
  collider: { glsl, uniforms, sdf, sdfStatic, velocity }, heightfield: {...} | false, film: {...} | false });
fluid.setEmitters([{ pos, dir, speed, radius, rate, spread, carrier, fan }]); fluid.setDrains([{ pos, radius, rate }]);
fluid.setColliderUniforms({...}); fluid.step(1 / 60); fluid.reset(); fluid.textures; fluid.info; fluid.readStats();
const link = attachFluid(THREE, renderer, sr, fluid, { water, film });   // before the first sr.render(); link.update() per frame

const coolant = createCoolant({ chain, nozzles: [{ id, link, pos, aim: 'auto' | [x, y, z], pressureBar, flowLpm }],
  toolTip: { link, pos, axis }, tsc: { pressureBar, flowLpm }, fluid: 'emulsion' | 'oil', velocityScale, maxSpeed, particleVolume });
coolant.mcode('M08' | 'M09' | 'M88' | 'M89'); coolant.update(dt); coolant.emitters(); coolant.fluid.water / .film
```

Scene GLSL contract: `engine/examples/coolant/model.js` (30 lines). Details: `docs/FLUID.md`.

## Files

```
engine/water/water.glsl.js, index.js
engine/fluid/fluid.js          solver driver (presets, passes, emitters, drains, stats)
engine/fluid/sim.glsl.js       all simulation shaders
engine/fluid/glutil.js         raw WebGL2 GPGPU helpers
engine/fluid/render.glsl.js    liquid march, pool surface, film material, liquid shadows
engine/fluid/attach.js         simulation textures -> scene renderer uniforms
engine/fluid/coolant.js        coolant preset
engine/fluid/bench.mjs, render.mjs
engine/fluid/fluid.test.mjs, test/sim.html, test/sim.page.js, test/coolant.test.mjs, test/parity.mjs
engine/examples/coolant/       machine.glsl.js, machine.js, machine.test.mjs, model.js, preview.html/.js, views.js, dry.*, README.md, shots/, media/
docs/FLUID.md
```

## How to run

```sh
cd engine
node tools/serve.mjs --open        # then /examples/coolant/preview.html
#   ?view=hero|tool|wall|top  ?quality=draft|high|ultra  ?fluid=draft|high|ultra  ?solver=mpm|pbf  ?coolant=emulsion|oil

# bench (RTX): one JSON line per view / solver / preset; whole-frame GPU ms (simulation + raymarch + TAA + display)
HEADED=1 node fluid/bench.mjs                              # 1920x1080, High, RUNS=3, min of means
PRESETS=draft,high,ultra SOLVERS=mpm,pbf node fluid/bench.mjs
#   page contract: /examples/coolant/preview.html?bench=1 -> window.__bench = { frames, gpuMsMean, gpuMsP95, fps, timer }

# renders: 1920x1080 stills + 8 s 30 fps mp4 per view into $OUT (GPU=1 on the RTX; SwiftShader without it)
GPU=1 HEADED=1 OUT=out node fluid/render.mjs
#   VIEWS=hero,tool  STILLS=4,9,14  T0=1.5 SECONDS=8  SPP=4  QUALITY=high  FLUID=high  SOLVER=mpm  COOLANT=emulsion

# tests
node fluid/test/coolant.test.mjs           # 74 checks (node)
node examples/coolant/machine.test.mjs     # 21 checks (node)
node fluid/fluid.test.mjs                  # solver smoke test, both solvers + high preset (headless Chrome)
node fluid/test/parity.mjs <main engine>   # existing scenes: byte-identical programs (node)
```

Bench notes: the bench page owns the timer-query extension (one `TIME_ELAPSED` query per context), brackets every
frame from simulation to display, and pins the internal scale to 1 (native 1080p, no adaptive scaling). Without the
extension it reports frame intervals (`timer: 'interval'`). Checked functionally on SwiftShader (320x180: `timer:
'query'`, JSON line printed). Live (non-bench) mode keeps the engine's adaptive resolution, so it holds its frame rate
by scaling.

## Results on this box (SwiftShader: correctness only)

### Zero cost for scenes that do not use the module

1. No existing file changed: `git diff --name-status 55c1222 HEAD` shows only added files.
2. Program parity (`node engine/fluid/test/parity.mjs <main checkout>/engine`, main at 55c1222): for the 5 models
   behind all 18 gate scenes, the draft / high / ultra accumulation programs, the TAA and display programs and the
   vertex shader are byte-identical to main: `PARITY PASS (5 models, 18 gate scenes: identical programs)`. Identical
   program text means identical pixels and identical speed.
3. Pixel gate (`node tools/gate.mjs --base <main checkout>/engine --no-time --w 240 --h 135 --spp 1`; reduced size
   because the shared box ran at a load average of 50-90 and the default 480x270 references timed out):

| scenes | mean abs diff | px > 16 | gate result |
|---|---|---|---|
| chase-follow-6 / -12 / -14, chase-wide-3 / -15, chase-director-9 / -13 / -15 | 0.000 | 0.000 % | PASS |
| creature-follow, creature-wide | 0.000 | 0.000 % | PASS |
| primitives-library | 0.000 | 0.000 % | PASS |
| sandworm-turntable / -maw / -breathing / -swallow | 0.000 | 0.000 % | pixels identical; flagged "errors" |
| worldbench-follow / -wide / -sculpt | 0.000 | 0.000 % | pixels identical; flagged "errors" |

   All 18 scenes are pixel-identical (0.000 / 0.000). The gate prints FAIL for the 7 sandworm / worldbench scenes
   because of a console error that is not from this branch: `examples/sandworm/baked/base.r16f.bin` is a 133-byte
   Git-LFS pointer in this box's checkouts (main included), so the bake fails to load in both trees and the model
   falls back to its exact field. Frame times were not gated (`--no-time`): software timings under that load mean nothing.

### Tests (final code)

| test | result |
|---|---|
| `node engine/fluid/test/coolant.test.mjs` | 74 checks pass (Bernoulli / continuity, nozzles ride the link, auto-aim, M08 / M09 / M88 / M89, ramps, rate and speed mapping, fluid switch) |
| `node engine/examples/coolant/machine.test.mjs` | 21 checks pass (script determinism and continuity, M-code order, tool never below the part, joint limits, FK = pose) |
| `node engine/fluid/fluid.test.mjs` | 30 checks pass: MLS-MPM and PBF, box and machine colliders (no GL error, no NaN, emission, CFL speed clamp, particles stay out of the floor, conversion into the pool, volume bounded by what was emitted), plus the High preset's grid (101x76x76, atlas 808x760, 32 k particles) |
| `node engine/fluid/test/parity.mjs <main>` | PASS, see above |

Solver cost on SwiftShader in that smoke test (16 k particle budget, ms per simulated frame, shared box under load):
MLS-MPM 602 - 970, PBF 1109 - 1196; High-preset MLS-MPM 1845. These do not predict the RTX.

### Renders from this box

Produced by `engine/fluid/render.mjs` on SwiftShader with the draft simulation and High rendering, at reduced size and
frame rate, because a full 1920x1080, 30 fps, 8 s run takes hours in software on this shared box. They prove the
script and show the behaviour; the 1080p stills and the 30 fps clip have to come from the RTX
(`GPU=1 HEADED=1 OUT=out node engine/fluid/render.mjs`, defaults are 1920x1080, 30 fps, 8 s, stills at 4 / 9 / 14 s).

| file (engine/examples/coolant/) | what it shows |
|---|---|
| `shots/tool-flood-t3.2.png` (384x216) | M08: two jets on the cutter, sheet over the part, tendrils and droplets, pool on the table, wet vise faces |
| `shots/hero-flood-t4.5.png` (640x360) | whole enclosure during the first pass: pooling on the table and in the trough |
| `shots/wall-sheeting-t9.png` (640x360) | spray on the back wall and window running down as film streaks |
| `shots/hero-tsc-t13.5.png` (640x360) | M88 through-spindle segment after M09: liquid leaves at the tool tip |
| `shots/tool-oil-t3.2.png` (640x360) | `?coolant=oil`: amber, transmissive, wet darkening on the wall |
| `media/coolant-tool.mp4` (384x216, 15 fps, 7 s, script time 1.5 - 8.5 s) | M08 on, first pass, retract, second approach |

Also rendered and looked at, not kept: PBF at the same frame (clump at the impact point, single drops), draft and
ultra render presets at 240x135 (both compile and show the liquid; ultra is path-traced noise at 2 spp).

## Cost knobs for tuning High to 16.6 ms on the RTX

Not measured here. In order of visual cost, cheapest first:

1. Simulation: `FLUID_PRESETS.high.substeps` (6), `particles` (32 k), `hfIterations`; then `cell` (6.4 mm).
2. Liquid shading: `waterDefines({ highSteps })` (40 steps per reflection / shadow / refraction ray), `WATER_SHADOW`,
   `FLUID_STEPS` (96).
3. `mapShadow()` in the demo model (liquid shadows: one occupancy fetch per shadow / AO step).
4. `?fluid=draft` under `?quality=high` runs the draft simulation with High rendering.

## Known limits

- No WebGPU compute path (decision 1). Speeds capped near 2.3 m/s (decision 3). Cutter spray is injected (decision 4).
- The High and Ultra simulation presets were only smoke-tested here (6 frames); every picture in this report uses the
  draft simulation (10 mm cells), which is why the liquid looks blobby. High is 6.4 mm.
- Frame rate at 1920x1080 High is unmeasured (no real GPU here).
- Checked only lightly: the pool -> particle splash path (it runs in every test and render but was never isolated),
  the oil look (one still), the draft and ultra render presets (one small still each), the liquid's shadows (they
  compile and run; in the stills they are hard to tell apart from the liquid's own shading).
- Weakly compressible particles; one-layer heightfield on the static scene only; film at grid resolution with
  procedural rivulet detail; no surface tension; foam is a shading mask.
- Pools and film cast no shadows; the liquid is absent from the opaque scene's reflections and from ultra's bounce
  rays; reflections seen in the liquid show the scene without liquid. Refraction uses a slab approximation.
- TAA reprojects liquid pixels with the depth of the surface behind them (the liquid is composited in `atmosphere()`),
  so fast liquid relies on the engine's lowered feedback while things change.
- Volume is conserved approximately (deposits exact; film run-off and splash births rate matched).
- The workpiece is not cut. `engine/index.html` (lab index) is not linked to the new page, because existing files
  were off limits.

## Left out, and why

- **WebGPU compute backend**: see decision 1.
- **FLIP / APIC grid-pressure solver** as a third candidate: MLS-MPM already is the APIC family; a pressure-projection
  FLIP needs a Poisson solve (tens of Jacobi passes per substep), which did not fit the frame budget or the time box.
- **Equal-fps solver comparison on a real GPU**: needs the RTX.

DONE
