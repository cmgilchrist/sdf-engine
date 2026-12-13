# Fluid and water (engine/fluid, engine/water)

A GPU particle liquid for SDF scenes, rendered by raymarching like everything else in the engine: no meshes, no
screen-space tricks. Three coupled representations carry the liquid, each where it is cheap and looks right:

| representation | what it carries | where |
|---|---|---|
| particles (MLS-MPM, or PBF as the SPH baseline) | jets, splashes, fast sheets over parts | `engine/fluid/fluid.js`, `sim.glsl.js` |
| shallow-water heightfield (virtual pipes) | pools on horizontal surfaces, run-off into a trough, drains | same |
| thin film (surface band volume) | sheeting and streaks on walls and windows, the wet look | same |

`engine/water` shades every liquid surface (generic: nothing in it knows about coolant or particles).
The demo is `engine/examples/coolant/` (a generic benchtop mill built from SDF primitives).

It is physically based and tuned to look convincing in real time. It is not a CFD solver: see Limits.

## Pipeline per 60 Hz frame

```
machine pose (engine/kinematics) -> collider uniforms + nozzle emitters (coolant preset)
  substeps x [ P2G scatter -> grid update -> G2P + advect + SDF collision + emit + convert ]      (MLS-MPM)
  deposits: particles that settled -> heightfield source / film source (point scatter)
  heightfield: N x [ pipe fluxes -> depth ]  (+ deposits, + film run-off, - drains)
  film: advect along the SDF tangent plane, sources, run-off, drying
  render volume: splat particles -> smooth (+ film sheet) -> distance field (shadows) -> coarse occupancy
scene program (engine/render): map() march -> shading (film in material()) -> atmosphere(): liquid march + engine/water
```

Everything runs in the renderer's own WebGL2 context (float render targets, additive point scatter, fullscreen
passes), so the scene program samples the simulation's textures directly: `attachFluid()` wraps them as
`THREE.ExternalTexture` and registers the uniforms `FLUID_RENDER_GLSL` declares.

### Why WebGL2 GPGPU and not WebGPU compute (today)

The raymarcher is WebGL2. A WebGPU simulation has to hand its fields to it through a canvas copy
(`texImage2D(webgpuCanvas)`), per field, per frame. On this project's CI box (headless Chrome 157, SwiftShader for both
APIs) that copy returned zeros from an `rgba16float` WebGPU canvas and then lost the GPU process, so the path could not
be validated, and it cannot be measured before a run on the NVIDIA RTX PRO 4000 Blackwell Laptop GPU. The solver chosen as default (MLS-MPM) needs
only scatter-add, a grid pass and gather, which WebGL2 does natively (additive blending into float targets), with no
neighbour search; so the compute-shader advantage is small for it, and the copy and the one-frame latency are avoided.
Second, the particles collide with the scene's own distance field, which scenes provide as GLSL: a compute backend
needs that field in WGSL too, a convention the engine's WebGPU port has to set first.
The simulation is therefore WebGL2-only, in the renderer's context. `fluidSupport(gl)` reports what the context offers
(and whether WebGPU exists); without float render targets the demo falls back to the dry scene with a notice. Feature needs: `EXT_color_buffer_float`, 5 draw
buffers; `EXT_float_blend` is used when present (32-bit scatter targets, else 16-bit; PBF requires it). When the
engine's WebGPU renderer lands, the passes map one to one onto compute passes (scatter -> atomics or sorted gather)
and the handoff disappears; `createFluid`'s API does not expose GL objects except `fluid.textures`.

## Solvers

### MLS-MPM (default)

Moving-least-squares material point method with APIC transfers (Hu et al. 2018; Jiang et al. 2015), weakly
compressible liquid:

- Particles carry position, velocity, the affine matrix C and a density estimate. Quadratic B-spline weights over
  3x3x3 nodes.
- P2G: one `GL_POINTS` draw, 3 instances (z slices), point size 3, additive blending into a 2D atlas of the grid.
  Momentum per unit mass `w (v + A d)` with `A = C + dt 4/dx^2 / rho* (p I - nu (C + C^T))`, pressure
  `p = c^2 max(rho* - 1, 0)` (one-sided: no tension, so sprays break up instead of clumping).
- Grid: momentum -> velocity, gravity, closed box walls.
- G2P: gather velocity, C and density, advect, collide, emit, convert.
- Time step: explicit. `dx / dt` is the budget shared by the signal speed (`c = 0.45 dx/dt`) and the particle speed
  (clamped at `0.95 dx/dt`). With the presets that is about 2.3 m/s, which is why the coolant preset scales real nozzle
  speeds down (`velocityScale`).

### PBF (the SPH baseline, `solver: 'pbf'`)

Position based fluids (Macklin & Mueller 2013) with poly6 / spiky kernels, one-sided density constraint, XSPH.
WebGL2 has no compute or sort, so the neighbour grid is a point scatter with MAX blending: a cell (half the kernel
radius) keeps up to four particle indices, one per `index % 4` class. Two particles of the same class in one cell lose
one for that step (a stochastic neighbour list). Each solver iteration reads 5x5x5 cells twice.

### Comparison (what decided the default)

Same scene, emitters, collision, conversion and rendering; draft preset; tool view at script time 3.2 s; SwiftShader
(the software-rendered correctness run: it does not predict the RTX PRO 4000 Blackwell):

| | MLS-MPM | PBF |
|---|---|---|
| passes per substep | 3 (scatter, grid, gather) | 2 + 2 per iteration (predict, cell scatter, lambda, delta) |
| texture reads per live particle and substep | 27 grid nodes + 5 SDF evaluations | iterations x 2 x 125 cells + neighbours, + SDF evaluations |
| cost scales with | grid nodes + live particles | live particles x neighbourhood |
| jets | coherent streams | coherent streams |
| impact on the part | spreads sideways into a sheet with tendrils that run off the edges | stays a rounded clump at the impact point, sheds single drops |
| failure mode | slightly compressible deep volumes | dropped neighbours (4 slots per cell) let particles interpenetrate; needs more iterations than the frame budget allows to hold density |
| smoke test, ms per simulated frame (16 k budget, SwiftShader, shared box) | 600 - 970 | 1110 - 1200 |

MLS-MPM is the default: at the same substep count it gives the more liquid-looking picture (sheeting and run-off
instead of clumps) with fewer passes, and its cost does not grow with crowding. Equal-fps numbers on the RTX PRO 4000 Blackwell are for
the maintainer to take, the bench prints both: `SOLVERS=mpm,pbf node engine/fluid/bench.mjs`. PBF stays selectable
(`solver: 'pbf'`, `?solver=pbf`).

## Collision with the scene SDF

`opts.collider = { glsl, uniforms, sdf, sdfStatic, velocity }`: the scene's distance field as self-contained GLSL, the
same text the renderer's `map()` uses, compiled into the particle, film and terrain shaders. Per particle and substep:
distance, normal by a 4-tap gradient, push-out to the particle radius, Coulomb friction and restitution in the frame of
the solid (`velocity(p)` returns the velocity of the nearest solid, so a moving head pushes liquid and a spinning tool
flings it). Collider uniforms (`fluid.setColliderUniforms`) follow the kinematic chain every frame.

Conversion out of the particle phase is a rate, not a threshold (a jet's stagnation zone is slow, yet has to stay
particles long enough to be pushed out sideways): slow particles on the terrain or in standing liquid join the
heightfield at `settleRate`, spray that touches a steep surface joins the film at `wallAbsorb`, anything else in contact
at `absorb`. `drag` (default 0) optionally relaxes the tangential velocity toward a moving solid's (entrainment).

Emitters (`fluid.setEmitters`, up to 8) are jets (a disc at rest density along `dir`, widened so the flow matches the
speed) or fans (`fan`: a ring around the axis throws droplets outward and upward: spray thrown by a spinning tool).
Slots come from a ring buffer over the particle textures, so emission needs no free-list.

## Heightfield (pooling and draining)

Virtual pipes (Mei, Decaudin & Hu 2007) on a grid over the box's XZ rectangle. The terrain is the first surface of
the static scene field seen from above (`sdfStatic`, baked by sphere tracing; `fluid.rebakeTerrain()`). Pipe area follows
the local depth (clamped to keep the explicit step stable), thin layers get laminar bed friction `3 nu / h^2`. Drains
(`setDrains`) remove depth at a rate inside a radius. Particles join the pool at a rate once they are slow on the
terrain or inside standing liquid; a fast particle that plunges into a pool either bounces back up (splash) or merges,
and strong impacts eject pool liquid as new particles (volume is taken out of the pool again).

## Thin film

A thickness field on the grid nodes within a narrow band of the surface (a sparse volume near the surface; no surface
parameterisation needed, so it works on any SDF). Each node looks up the film at its closest surface point and advects
it with the lubrication velocity `u = mobility w^2 g_t`, `g_t` = gravity projected into the tangent plane of the SDF.
The `w^2` mobility makes thick film run faster and collect, and a weak smooth modulation across the flow (+-40 %,
`rivulet` = 22 mm spacing, in world metres, not grid cells) seeds rivulets. Particles that end on a steep surface feed
it: the deposit is gathered with a 3x3x3 tent kernel and a small surface diffusion (`spread`, m^2/s) keeps single nodes
from showing. Wetness is not a switch: it builds up with the deposited thickness (`wetRef`, the thickness that wets to
1 - 1/e), follows the draining sheet and dries slowly (`dry`). Only liquid that hit a surface wets it (the pool does not
wet the faces next to it). On horizontal terrain the film runs off into the heightfield.
Rendering (`fluidFilmMaterial` in the scene's `material()`): 5 filtered taps over ~1.5 cells in the tangent plane; wet
darkening (`darken`), a smoother highlight (`gloss`, roughness toward 0.16 .. 0.09, never a mirror) and, only where the
film is thick, a veil in the liquid's colour capped at `milk` (0.3) and weakened on dark glass. The veil does not use
the bulk scattering coefficient. Metals stay metals.

## Rendering

- Particles -> density volume: the render volume covers the simulation box at `volScale` (2) x the grid's resolution
  per axis, in its own atlas (`fluid.info.volume`; shader side `uFlVN` / `uFlVGrid`, lookup `fluidVolume(p)`;
  `fluidAtlas(tex, p)` recognises the volume by its atlas size and uses the grid layout for everything else, i.e. the
  film). Each particle is splatted with the B-spline of the RENDER cell (the same scatter shader as P2G), as two
  half-weight copies displaced along +-velocity (a cheap anisotropic kernel: fast jets and drops become streaks), then
  a 3x3x3 tent filter evens out the particle bumps. The liquid surface is the iso-surface `rho* = iso` (0.2; a
  metaball-style field, kernel sigma about 0.9 render cells). Isolated particles splat 2.5x heavier so a single
  droplet still crosses the iso level (a sphere of about half a render cell radius; the boost is 2.5 x the particles
  per render cell, so a drop keeps its size when the particle count changes). An occupancy atlas of blocks of
  4 grid cells (block maximum, then dilated by one block) lets rays skip empty blocks; inside occupied blocks the
  march steps a fraction of a render cell and bisects the crossing. Normals are the field's gradient over 1.25 render
  cells.
- Film sheet (`opts.sheet`, default 0.45 cell): where the film is thick (above ~25 % of its cap) or particle liquid
  runs along the surface, the smooth pass adds a density layer that crosses the iso level `sheet x thickness / cap`
  above the surface. It needs no scene-field evaluation: the film atlas stores each band node's distance weight (g).
  "Runs along the surface" is the film's flow cover (atlas channel b, MLS-MPM only): the particle mass at the
  surface point (more than a lone drop within ~1.5 cells), spread along the surface and held for `film.cover` (0.3 s),
  so the gaps between the clumps of a steady flow close while a single splash loses its cover again.
  The layer adds to the particles' density, so liquid running over a part is one continuous sheet with the
  particle clumps as ripples; separate blobs remain at the fringes of the flow and in the air.
- Pool: the heightfield surface above the opaque hit, with terrain steps excluded from the filtered slope. Depth and
  impact speed are read through a ~5-column filter (9 bilinear taps on one terrain level), so a layer near the minimum
  depth has one clean outline; such a layer lies flat and carries no foam (a wet sheen), ripples and foam fade in with
  depth. Particles land in the pool as a 5x5 tent of columns.
- `engine/water` then shades the nearest liquid hit: exact dielectric Fresnel, a reflection ray, a soft sun-shadow ray
  and a refraction ray marched against the scene SDF (one loop, one extra `map()` call site), Beer-Lambert absorption over the thickness
  behind the surface, a scattered veil with the single-scatter albedo (the milky emulsion mode is a large scattering
  coefficient with a forward phase `g`: the scene behind fades with `absorption + scattering (1 - g)`, so mm-thin
  sheets and droplets are translucent and cm-thick bodies milky; the veil is lit softly from both sides, not like
  paint), a little extra whiteness from the aeration mask, GGX glints of the sun and the fill light. It returns premultiplied colour and opacity
  through the engine's existing `atmosphere()` hook, so no engine file changed.
- Shadows cast by the liquid: the scene's optional `mapShadow()` takes the min of its own field and
  `fluidShadowDist(p)`, so jets and splashes shadow the part and the table through the engine's normal soft-shadow
  and AO rays. The distance comes from two filtered fields and no per-cell decision: a distance transform of the
  particle density (`fluid.textures.dist`: nodes 2 cells apart, separable squared-distance passes, 8 nodes far, read
  trilinearly, minus a one-node margin) and, within ~2 render cells of the liquid, the density itself as a pseudo
  distance. (The engine's penumbra is `min(distance / t)` along the ray: a bound that is small in a whole occupancy
  block, as before pass 3, prints the block as a dark square.) The film sheet casts no shadow. The liquid darkens itself where
  it folds (density just outside the surface along the normal).

`Water` parameters (`engine/water/index.js` `WATER_PRESETS`, `COOLANT_FLUIDS[..].water`):

| field | unit | emulsion | straight oil |
|---|---|---|---|
| `ior` | | 1.34 | 1.47 |
| `absorption` | 1/m rgb | 4, 2, 1.5 | 8, 30, 110 |
| `scattering` | 1/m | 260 | 0.5 |
| `phase` (g) | | 0.65 | 0 |
| `albedo` | rgb | 0.86, 0.92, 0.97 | 1.0, 0.9, 0.6 |
| `roughness` | | 0.025 | 0.02 |
| `foam` | | 0.2 | 0.15 |

## Coolant preset (`engine/fluid/coolant.js`)

- Nozzles are attachments to any link of a `KinematicChain` (link-local exit point), aimed at the tool tip (`'auto'`)
  or along a fixed link-local vector. They ride the head.
- M08 / M09 flood on / off; M88 / M89 through-spindle coolant (exits at the tool tip along the tool axis). Valves ramp.
- Per nozzle `pressureBar` and `flowLpm`: exit speed `cd sqrt(2 dp / rho)`, exit area from continuity, emission rate
  `flow / particleVolume`. `velocityScale` and `maxSpeed` map the physical speed into what the grid resolves; the
  simulation widens the stream so the flow stays right at the reduced speed.
- `fluid: 'emulsion' | 'oil'` selects properties and appearance.
- Demo nozzles: 2 x 12 L/min flood (an 11 mm stream at the scaled exit speed), 9 L/min through the spindle. In the M88
  segment the tool retracts 40 mm and dwells at 13.9 - 14.2 s, so the through-tool jet stands free above the part.
- The demo adds one fan emitter at the tool while the spindle turns (20 % of the flow): the cutter's 5 m/s surface is
  beyond what the grid resolves, so the spray it throws at the walls is injected rather than simulated from contact.

## Quality presets and cost knobs

`FLUID_PRESETS` (simulation; `?fluid=` in the demo, default = the render quality):

| preset | cell | grid (demo box) | particle budget | substeps | render volume | heightfield cell | PBF iterations |
|---|---|---|---|---|---|---|---|
| draft | 10 mm | 65 x 49 x 49 | 16 k (8 per cell) | 4 | 5 mm, 129 x 97 x 97 | 4 mm | 2 |
| high | 6.4 mm | 101 x 76 x 76 | 131 k (16 per cell) | 6 | 3.2 mm, 201 x 151 x 151 | 2.5 mm | 2 |
| ultra | 5 mm | 129 x 97 x 97 | 262 k (16 per cell) | 8 | 2.5 mm, 257 x 193 x 193 | 2 mm | 3 |

Render side (GLSL defines, per engine quality): `FLUID_STEPS` (64 draft / 128), `WATER_STEPS` (20 / 40 / 80 scene-ray
steps), `WATER_REFRACT` (draft: straight-through transparency instead of a refraction ray), `WATER_SHADOW` (draft: off),
`WATER_MAX_DIST`.
The engine's own draft / high / ultra presets and adaptive resolution apply unchanged. To fit 16.6 ms on the RTX PRO 4000 Blackwell after
measuring: lower `substeps` or the particle budget first (simulation), then `WATER_STEPS`, then the grid cell.

## API

```js
import { createFluid, attachFluid, createCoolant, FLUID_RENDER_GLSL, FLUID_FILM_DECL } from 'engine/fluid/index.js';
import { WATER_GLSL, waterDefines } from 'engine/water/index.js';

const fluid = createFluid(gl, { bounds, solver: 'mpm', quality: 'high',
  collider: { glsl, uniforms, sdf: 'mcSdf', sdfStatic: 'mcSdfStatic', velocity: 'mcVel' } });
const link = attachFluid(THREE, renderer, sr, fluid, { water, film });   // before the first sr.render()
// per frame
fluid.setColliderUniforms(uniforms); fluid.setEmitters(coolant.emitters()); fluid.step(1 / 60); link.update();
```

Scene GLSL: see `engine/examples/coolant/model.js` (film in `material()`, liquid in `atmosphere()`).

## Run

```sh
cd engine && npm start                         # http://localhost:5178/examples/coolant/preview.html
#   ?view=hero|tool|wall|top  ?quality=draft|high|ultra  ?fluid=draft|high|ultra  ?solver=mpm|pbf  ?coolant=emulsion|oil
#   ?from=<s>  start the simulation dry at that script time (render.mjs: FROM=<s>), e.g. from=11.8 for the M88 segment
node fluid/bench.mjs                           # RTX PRO 4000 Blackwell: JSON line per preset, whole-frame GPU ms mean / p95 at 1920x1080
node fluid/render.mjs                          # stills + mp4 into $OUT (GPU=1 on the RTX PRO 4000 Blackwell; SwiftShader otherwise)
node fluid/test/coolant.test.mjs && node examples/coolant/machine.test.mjs && node fluid/fluid.test.mjs
node fluid/test/parity.mjs <main engine dir>   # existing scenes build byte-identical programs (zero cost when unused)
```

## Limits

- Speeds are capped near `dx / dt` (about 2.3 m/s with the presets); real flood coolant leaves a nozzle at 5-15 m/s.
- Weakly compressible: deep particle volumes squash a little. Standing liquid is meant to live in the heightfield.
- The heightfield has one layer: no liquid under overhangs, and the terrain is the static scene (a moving table would
  need a rebake per frame). Liquid on top of moving parts is film, not pool.
- Film resolution is the grid cell (smoothed over ~2 cells); rivulets narrower than that are not resolved.
- No surface tension, no air phase; foam is a shading mask from spray density and speed.
- The particle liquid casts shadows; pools, film and the film sheet do not. The sheet is a rendering layer of the
  film (its height is a look parameter, not simulated volume). The liquid is not seen in the opaque scene's own
  reflections or in ultra's bounce rays, and reflections seen in the liquid show the scene without the liquid.
- Refraction uses a slab approximation for the exit interface.
- Volume is conserved approximately (deposits are exact; film run-off and splash births are rate matched).
- The workpiece does not change shape (no material removal).
