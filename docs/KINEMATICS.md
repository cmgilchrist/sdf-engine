# Kinematics

A kinematic model is a set of rigid **links** connected by **joints**. The format is URDF-compatible, with a JSON
mirror that keeps millimetres and degrees.

## Files (per library entry)

- `kinematics.urdf`: standard URDF (metres, radians). Every `<visual>` has an oriented bounding `<box>` for
  standard tools plus a `<stepsdf:sdf shape=".." instance=".."/>` extension element naming the SDF shape.
- `kinematics.json`:

```json
{
  "schema": "stepsdf-kinematics/1",
  "model": "arm",
  "links":  [{ "name": "base", "parent": null, "instances": [0] },
             { "name": "J1", "parent": "base", "instances": [1] }],
  "joints": [{ "name": "J1", "type": "revolute", "parent": "base", "child": "J1",
               "origin": [0, 0, 12], "axis": [0, 0, 1],
               "limit": { "lower": -170, "upper": 170 }, "home": 0, "label": "Turret J1",
               "fit": { "method": "synthetic (exact by construction)", "residual": 0.0 } }]
}
```

Rules:
- groups in the SDF manifest == links. Every instance belongs to exactly one link.
- Joint types: rotary -> `revolute` (or `continuous` when the range spans 720 degrees or more), linear -> `prismatic`.
- `origin` is in the parent link frame at joint value 0, in mm; limits are mm or degrees.
- All link frames coincide with the model frame when every joint is 0.
- Group transform: linear `G(v) = translate(dir * v)`, rotary `G(v) = T(origin) R(dir, v) T(-origin)`,
  composed down the chain: `world <- link = root * G_parent ... * G_link(v)`.

## Renderer contract: one transform per link

The shader receives one 3x4 transform per link (`uGroupXf`, link <- world). Each instance of link i is evaluated as
`shapeSdf(instXfInv * (uGroupXf_i * p))`. Each link has its own BVH over its instances' link-local boxes, built once,
so moved links keep correct shadows and AO with no rebuild. Deformation layers can wrap the per-link query (a domain
warp before `shapeSdf`) without changing the data.

## JS API (stepsdf/viewer/src/stepsdf.js, StepSdfScene)

```js
const scene = await StepSdfScene.load('/library/arm/');
scene.axes                       // [{ name, link, label, type: 'linear'|'rotary', min, max, home, unit, continuous, origin, dir }]
scene.setAxis('J2', 45);         // joint, link, label or group id; limits clamp, continuous joints wrap
scene.setAxes({ J1: 30, J3: -60 });
scene.linkTransforms();          // { linkName: THREE.Matrix4 world <- link } for attaching things to links
scene.setRootTransform(M);       // place / move the whole model in a host world (locomotion)
scene.poseAt(t, clip);           // pure function of t: { joint: value }
scene.setTime(t, clip);          // = setAxes(poseAt(t, clip)); clip = { duration, at(t) } or the built-in demo()
```

Units: library mm; the viewer world is Y-up mm (a Z-up model is rotated by the root transform).

## Connecting to the engine timeline

Because `poseAt(t)` is a pure function of time, a machine plugs into the engine's timeline exactly like a
simulated creature: the timeline frame at t sets the joint values, `setRootTransform` follows a locomotion path,
and offline video frames equal the live frames at the same t.

## Example: the synthetic arm

`stepsdf/viewer/tools/make-arm-entry.py` writes `stepsdf/library/arm`: base (fixed) -> J1 turret (revolute Z) ->
J2 shoulder (revolute Y) -> J3 elbow (revolute Y) -> J4 wrist (continuous). It uses only exact primitives
(cylinders and rounded boxes), so the entry is about 1 KB of binary data.

```sh
cd stepsdf/viewer
python3 tools/make-arm-entry.py
node tools/serve.mjs --open                     # ?model=arm, press A for the auto joint demo
node tools/shoot.mjs --model arm --limits       # previews/limits.png, every joint at its lower and upper limit
```

`stepsdf/library/mini-machine` (from `make-test-entry.py`) covers every primitive type, a grid shape, a prismatic
slide, a revolute platter and a continuous handwheel.
