# engine/core — SDF math kit

Everything the engine traces is a closed-form signed distance field evaluated on the GPU; this module holds the shared
GLSL building blocks and a JS mirror of the same formulas for CPU evaluation (tests, picking, collision, bounds fitting).
No triangulation anywhere.

| file | what |
|---|---|
| `sdfkit.glsl.js` | GLSL kit, `kit_` prefix. Chunks in order: `SDFKIT_CORE` (hashes, smooth min/max, id ops, primitives) → `SDFKIT_BOUNDS` (box/sphere/capsule bounds, ray intervals, early-out macros) → `SDFKIT_DEFORM` (twist/bend/bulge/taper with Lipschitz factors) → `SDFKIT_PATTERN` (repetition, polar/mirror/hex, phyllotaxis, scatter) → `SDFKIT_SPLINE` (Catmull-Rom spine, RMF frames, closest point with chunk culling). `SDFKIT_GLSL` = all. JS: `kitSplinePack`, `kitSplineGLSL`. |
| `noise.glsl.js` | `NOISE_GLSL`: `lab_hash`, `lab_noise` (value noise), `lab_fbm` (4 octaves), `lab_hash21`. |
| `repeat.glsl.js` | `KIT_REPEAT_GLSL`: domain repetition with LOD — `kit_repCell/repLim`, neighbour cell `kit_repNb`, footprint LOD `kit_repLod/kit_repNeedNb` (thresholds `KIT_REP_LOD_PX`, `KIT_REP_NB_PX` overridable per preset), layer stand-ins `kit_repSlab/kit_repShell`, `KIT_REP_PICK`. |
| `lipschitz.glsl.js` | `KIT_LIPSCHITZ_GLSL`: Lipschitz-tracked fields `vec2(f, L)` — union/intersect/subtract/smin keep `max(La, Lb)`, displacement adds `|A| Lg`, deformation multiplies by the Jacobian bound; `kit_Ldist` = safe step. `KIT_NOISE_LIP`, `KIT_FBM_LIP` for the engine noise. |
| `sdf.js` | JS mirror: primitives (exact / bound labelled), 2D shapes, operators, smooth min family, tetrahedron normal and gradient. |
| `field.js` | JS mirror of the noise, kit hashes, tracked ops, repetition + LOD; `measureLipschitz(sdf, lo, hi)`. |
| `index.js` | barrel (`sdf` and `field` namespaces + the GLSL chunks). |

Tests: `node engine/core/test/core.test.mjs` (CPU: exactness, bounds, noise Lipschitz constants, tracked ops, two-cell
repetition vs brute force). GLSL compile of every chunk: `flock /tmp/sdf-chrome.lock node engine/scene/test/gpu.test.mjs`.

The GLSL strings of `sdfkit.glsl.js` and `noise.glsl.js` are byte-identical to the old `src/` files (old paths are
re-export shims), so shaders and images are unchanged.
