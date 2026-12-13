# Coolant demo

A generic benchtop mill built from SDF primitives (no OEM geometry) under flood and through-spindle coolant.

- `machine.glsl.js` / `machine.js`: the machine's distance field, materials, kinematic chain (`base -> xAxis -> zAxis ->
  spindle`, engine/kinematics) and the 20 s script (M03, M08 flood, two passes, M09, M88 through-spindle pecks, M89, M05).
- `model.js`: scene model = machine field + `engine/water` + `engine/fluid` render chunk (film in `material()`, liquid in
  `atmosphere()`, liquid shadows through `mapShadow()`).
- `preview.html` / `preview.js`: the live page. `?view=hero|tool|wall|top`, `?quality=`, `?fluid=draft|high|ultra`,
  `?solver=mpm|pbf`, `?coolant=emulsion|oil`, `?bench=1`.
- `dry.html`: the machine alone (no liquid).

Docs: [docs/FLUID.md](../../../docs/FLUID.md). Bench and renders: `node engine/fluid/bench.mjs`, `node engine/fluid/render.mjs`.

![Flood coolant at the tool](shots/tool-t9.jpg)

Stills in `shots/` are 1920x1080 High renders on an NVIDIA RTX PRO 4000 Blackwell Laptop GPU (MPM solver, emulsion), scaled to 1280 px.
Render full-size stills and clips with `GPU=1 node engine/fluid/render.mjs`.
