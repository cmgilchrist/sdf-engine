# engine/scene — world, scene graph, bounds tree, baked fields

| file | what |
|---|---|
| `world.js`, `world.glsl.js` | World layer: N moving SDF objects (rigid transform + uniform scale) over an optional terrain, raymarched as one field, with per-object bound-sphere early-out and per-ray culling. `createWorld({ maxObjects, terrain, objects, sceneRay })` → `set/get/upload/extendScene`, `glsl`, `glslHead`. Uploads only changed arrays. Unchanged behaviour and GLSL vs the old `src/world*.js` (now shims). |
| `quat.js` | Quaternions `[x, y, z, w]`: identity, normalize, multiply, rotate, fromAxisAngle, fromYawPitchRoll, lookRotation, slerp. |
| `graph.js` | Scene graph: `createSceneGraph()` → `add/set/remove/update/pack`; parent chains compose rigid + uniform-scale transforms (fields stay exact), local bounds (sphere or box) → world AABB + sphere, hide propagates to the subtree, static nodes; `update()` refits the bounds tree (rebuild on structure change or SAH degradation) and returns the dirty node range; `pack()` writes per-item `posScale / quat / sphere` vec4 arrays (the world layout) for moved items only, with dirty ranges. |
| `bvh.js` | Bounds tree: binned-SAH AABB BVH, flattened 2 vec4 per node `[min, leftOrFirst][max, count]` (same layout as the STEP viewer); `createBvh(boxes)` with bottom-up `refit` (dirty node range), `needsRebuild`, CPU `raycast` (front-to-back) and `pointDistance`; `buildBVH(boxes, nodeBase, itemBase)` raw multi-tree build. |
| `bvh.glsl.js` | `bvhGlsl({ name, source: 'uniform' \| 'texture', maxNodes, maxList, maxStack })` → `<name>BvhRay` (candidate items + ray intervals, nearest subtree first) and `<name>BvhPointDist` (lower bound to every item box: whole-scene early-out). |
| `bake/` | Baked static distance fields (R16F 3D textures) + conservative sampling GLSL; see `bake/README.md`. |

Tests: `node engine/scene/test/scene.test.mjs` (BVH vs brute force, refit, graph vs world bounds, packing);
`flock /tmp/sdf-chrome.lock node engine/scene/test/gpu.test.mjs` (GPU BVH traversal == CPU, both data sources).
