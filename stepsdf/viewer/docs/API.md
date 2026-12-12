# StepSdfScene API contract (engine/stepsdf/scene.js; viewer/src/stepsdf.js re-exports it)

Plain ES module, imports `three` as bare specifier (import map maps it to ./vendor/three.module.min.js;
a host page can map it to its own three 0.186.1). Joint chains are engine/kinematics `KinematicChain`s.

Viewer world = model frame rotated so that +Y is up (manifest.upAxis "Z" -> (x,y,z) => (x, z, -y)), units **mm**.
Ground plane y = bounds.min.y.

```js
import { StepSdfScene } from './src/stepsdf.js';
const scene = await StepSdfScene.load('/library/arm/', { onProgress(frac){} });  // fetches manifest.json + sdf.bin
// or a source: StepSdfScene.load(urlSource(url)) / StepSdfScene.load(filesLibrary(fileList).entry(id))
scene.manifest                 // parsed manifest.json
scene.kinematics               // parsed library/<id>/kinematics.json or null (loaded automatically when present)
scene.axes                     // joints: [{name (joint name, else group name), link (group name), label, groupId,
                               //   type:'linear'|'rotary', min, max, home, value, unit:'mm'|'deg', continuous, origin, dir}]
                               // from kinematics.json joints when present (overrides manifest group axes), else manifest groups
scene.bounds                   // {min:Vector3, max:Vector3, center:Vector3, size:Vector3, radius:number} viewer world, at home axes
scene.attach(renderer, camera) // THREE.WebGLRenderer (WebGL2), THREE.PerspectiveCamera in viewer world mm (near ~1, far ~1e5)
scene.setAxis(nameOrGroupId, value) // joint name | link name | label | group id. Limits enforced: clamped,
                               // continuous joints wrap into [min,max). Resets accumulation.
scene.setAxes({name: value, ...})
scene.getAxis(nameOrGroupId)   // -> number
scene.demo()                   // auto demo {name, duration (s), at(t) -> {joint: value}} (src/demo.js):
                               // one rotary joint = 4x90° indexing with dwell then continuous spin; X/Y/Z machines = axes in
                               // sequence then a combined 5-axis move; other models: each joint lower -> upper -> home
scene.probe(points, shapeIds)  // validation: GPU shape SDF at shape-local points -> Float32Array (tools/validate-gpu.mjs)
scene.setQuality(q)            // 'draft' | 'balanced' | 'high'   (default 'balanced')
scene.setAdaptive(bool)        // true (default): drop render scale while moving to hold ~30 fps. false: always full res.
scene.setMaxSamples(n)         // accumulation target when still (default 24)
scene.resetAccumulation()
scene.render()                 // render one frame to the canvas (render target null). Detects camera changes itself.
                               // returns {samples, maxSamples, scale, converged, frameMs}
scene.pick(ndcX, ndcY)         // ndc in [-1,1], y up. -> null | {instanceId, name, path, groupName, shapeId,
                               //    shapeKind:'exact'|'grid', material:{name, baseColor, metalness, roughness, ...},
                               //    dims:[dx,dy,dz] (mm, instance local AABB size), point:Vector3}
scene.viewPreset(name, aspect, fovDeg = 30) // -> {position:Vector3, target:Vector3, up:Vector3, fov}
                               // names: 'iso-front-left','iso-rear-right','front','side','top','detail'
scene.stats                    // {frameMs, scale, samples, instances, shapes, prims, segs, bricks, groups}
scene.dispose()
```
When still, each render() call adds one jittered sample (full res) until maxSamples; after that render() just re-presents (cheap).
`converged === true` when samples >= maxSamples.
The canvas must be read (toDataURL / readPixels) in the same task right after render() unless the renderer
was created with preserveDrawingBuffer:true (shoot page uses preserveDrawingBuffer:true).

Kinematics: every group is a URDF link. Per frame the CPU composes world←link = up · G_parent… · G_link(value)
(G = translate(dir·v) for prismatic, translate(o)·rot(dir,v)·translate(−o) for revolute) and uploads its
inverse (3 vec4 rows per link). Rays / shadow rays / AO points are transformed into each link frame and
traverse that link's own BVH (built once over its instances' link-local boxes), so moved parts shadow and
occlude correctly with no rebuild.
