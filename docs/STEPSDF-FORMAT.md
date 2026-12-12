# stepsdf/1: STEP → SDF library format and viewer contract

Goal: convert STEP assemblies (for example machine tools) into signed-distance-function
library entries and render them photoreal by GPU raymarching. **No triangles anywhere in the
rendering path.** Triangles may exist only transiently inside the converter (reference
distances for sampling/verification) and are never written to the library.

Derived library entries carry the license terms of their source CAD; every entry gets a NOTICE.txt saying so.
The converter never modifies its STEP sources.

## Folder layout
```
stepsdf/
  pipeline/        converter (Python, OCP 7.9 = cadquery-ocp, numpy, scipy, open3d 0.20, libigl, numba available)
    step2sdf.py    CLI:  python3 pipeline/step2sdf.py <step file> --model <id> [--config configs/<id>.json]
  configs/<id>.json  per-machine overrides: axis groups (rules), materials, display name, up axis
  library/<id>/    one entry per machine (output of step2sdf.py)
    manifest.json  everything except big arrays
    sdf.bin        little-endian binary sections (offsets in manifest.sections)
    report.json    accuracy + stats (machine-readable)
    REPORT.md      same, human-readable
    NOTICE.txt
    previews/      *.png, axis.mp4 (written by viewer/tools/shoot.mjs)
  viewer/          standalone WebGL2 raymarcher (three.js), `npm install && npm start`
```

## Coordinates
mm, STEP model frame. manifest.upAxis ("Z" or "Y"); viewer rotates to its own Y-up.
All transforms rigid (rotation + translation), stored as 3x4 row-major float32 [r00 r01 r02 tx, r10 ... ty, r20 ... tz].

## Concepts
- **shape** = a unique solid geometry (prototype). Identical solids (same geometry, any rigid placement)
  share one shape (instancing). Shape-local frame is chosen by the converter.
- **instance** = one placed solid: shape id, transform shape-local → group-local, group id, material id, name, assembly path.
- **group** = rigid moving set with a parent group and one axis (hierarchical kinematic chain).
  World = G_parent... * G_group(axisValue) * instance.transform.
  axis: {type: "fixed"|"linear"|"rotary", origin:[x,y,z] (in parent frame at zero), dir:[x,y,z] unit,
         range:[min,max] (mm or degrees), home: value, label}
  group 0 = "frame" (fixed, root).

## Shape kinds
### kind "exact": union/subtraction of analytic primitives (all exact SDFs, IQ formulas)
shape value = max( min_{union prims} d_i , -min_{subtract prims} d_j )   (if no subtract prims: just the min)
Primitive record, 20 float32 (80 bytes), section `prims`:
```
[0..11]  M: 3x4 row-major, shape-local -> primitive-local
[12]     type: 1 = EXTRUDE  (profile in local xy, solid for local z in [-p, +p], p=[15])
               2 = REVOLVE  (axis = local z; profile in (r = length(xy), z); sweep angle s = [15] radians,
                             full revolve when s >= 2*pi-1e-6; partial revolve covers theta=atan(y,x) in [0,s])
               3 = BOX      (half extents [15],[16],[17]; rounding radius [18]) — IQ sdBox/sdRoundBox
               4 = CYLINDER (radius [15], half height [16], axis local z) — IQ capped cylinder
[13]     first segment index (into `segs`) (types 1,2)
[14]     segment count (types 1,2)
[15..18] params as above
[19]     op: 0 = union, 1 = subtract
```
Segment record, 8 float32 (32 bytes), section `segs` (2D, profile coordinates):
```
LINE: [0, x0, y0, x1, y1, 0, 0, 0]
ARC : [1, cx, cy, r, a0, da, 0, 0]    points c + r*(cos a, sin a), a from a0 to a0+da (da signed)
```
A profile = one or more closed loops (outer + holes). 2D signed distance = (min over segments of
unsigned distance) * (inside ? -1 : 1); inside by even-odd crossing count over all segments
(arcs counted correctly). EXTRUDE: IQ opExtrusion (exact). REVOLVE: IQ opRevolution with the profile
in (r,z) (exact); partial sweep: outside the wedge use distance to the nearer end-cap planar region
sqrt(max(d2(q'),0)^2 + dperp^2) (exact) .

### kind "grid": sparse narrow-band sampled SDF
For freeform / castings / anything the exact recognizer cannot reproduce within tolerance.
- voxel size h (mm), chosen per shape: thin-walled parts need h <= wallThickness/2.2; total budget
  for all grid data in one model ≈ 64 MB raw (converter picks h globally to fit, never coarser than needed
  for walls, min h 0.2 mm, report chosen h).
- coarse cells = bricks of 8x8x8 voxels, stored with 9x9x9 samples (shared corners, so trilinear
  filtering never crosses brick borders). Grid origin = shape-local min corner (aligned to h).
- brick map (section `bmap`, float32 pairs per coarse cell, x fastest then y then z):
  [atlasIndex or -1, centerDist]. centerDist = signed distance at coarse-cell center (for empty cells
  the marcher steps by |centerDist| - 0.866*8h, minimum 0.5h). Bricks allocated when any sample |d| < band.
- sample encoding: uint8 q = round(clamp(d/band,-1,1)*127.5+127.5); band = 4h. decoded d = (q-127.5)/127.5*band.
- atlas (section `atlas`, uint8): 3D texture W=9*32, H=9*32, D=9*ceil(nBricks/1024);
  brick i at brick-coords (i%32, (i/32)%32, i/1024); x fastest, then y, then z.
- Reference distances computed from a fine temporary tessellation (BRepMesh linear deflection <= h/10)
  with open3d RaycastingScene signed distance (nsamples=3 parity vote) or libigl winding number.

## manifest.json
```
{ "schema":"stepsdf/1", "model":"my-rotary", "displayName":"Example rotary table",
  "source": {"file":"assembly-file","sha256":"..."}, "units":"mm", "upAxis":"Z",
  "bbox":{"min":[..],"max":[..]},
  "sections": {"prims":{"offset":0,"count":N,"stride":80}, "segs":{...,"stride":32},
               "bmap":{...,"stride":8}, "atlas":{"offset":..,"bytes":..,"dims":[W,H,D]}},
  "materials":[{"id":0,"name":"gray-paint","baseColor":"#9a9c9e","metalness":0,"roughness":0.45,
                "clearcoat":0.3,"noise":0.0,"transmission":0}, ...],
  "groups":[{"id":0,"name":"frame","parent":-1,"axis":{"type":"fixed"}}, ...],
  "shapes":[{"id":0,"kind":"exact","aabb":[[..],[..]],"prims":[start,count],"stats":{...}},
            {"id":1,"kind":"grid","aabb":[[..],[..]],"grid":{"h":0.5,"origin":[..],"bricks":[bx,by,bz],
             "bmapOffset":k,"band":2.0},"stats":{...}}],
  "instances":[{"id":0,"name":"PART-0001","path":"/asm/..","shape":0,"group":1,"material":2,
                "xf":[12 floats],"aabb":[[..],[..]]}] }
```
`aabb` of instances = world AABB at axis home values (group-local AABB also given as `aabbLocal`).

## Materials (realistic machine-tool palette)
gray-paint (machine sheet metal & castings, warm light gray, slightly glossy),
red-trim, dark-gray-paint, black-oxide (fasteners), machined-steel (ground/polished, metallic),
cast-iron-raw, anodized-black, rubber, glass/polycarbonate (windows; transmission), brass, zinc-plated.
STEP colors used when they look intentional; CAD-default/layer colors (pure magenta/cyan/green etc.)
are ignored in favor of rules. configs/<id>.json can override per part name regex / instance id.

## Viewer runtime contract
- Data → textures (RGBA32F 2D for prims/segs/bmap/instances/shapes, R8 3D for atlas).
- Per pixel: for each group transform ray into group space, traverse a static BVH over that group's
  instance AABBs front-to-back; march each candidate instance only inside its AABB interval
  (per-object culling, IQ "SDF bounding volumes"), shape-local SDF only. Nearest hit wins.
- Shading: GGX PBR, key light soft shadows (IQ improved rmshadows), 5-tap SDF AO (IQ), sky/ground
  hemisphere + studio env, ACES-like tonemap + gamma, subtle grain; exact infinite ground plane with
  shadows. Adaptive resolution while orbiting; progressive jittered accumulation when still.

## Kinematics (added requirement — models must articulate, never one rigid blob)
- groups == URDF links; each non-root group's axis == the joint from its parent link to it.
  Joint types: rotary → URDF `revolute` (or `continuous` when range ≥ 720° span, e.g. platters/spindles),
  linear → `prismatic`. Limits in URDF units (radians, meters) — library JSON keeps mm/deg.
- Link assignment: STEP assembly tree first (sub-assembly membership), then config rules, then geometry
  (solids coaxial with / fastened to a moving part go with it). Every instance belongs to exactly one link.
- Axis auto-detection: for each moving link, fit the joint axis from the B-rep (largest cylindrical / toroidal
  faces of the link that are coaxial with a bearing bore or the platter outer diameter, or for prismatic joints
  the dominant way/rail direction). Config may give a hint (dir, solid); converter refines origin+dir exactly,
  records method + residual in report.json, and the viewer render verifies it (a part rotating about a wrong axis wobbles visibly).
- Each library entry writes `kinematics.urdf` (links with <visual> referencing the SDF shapes by name via a
  `<geometry><sdf shape=".."/>`-style custom tag inside a comment-safe extension, plus origin; joints with
  parent/child/origin/axis/limit) and `kinematics.json` mirror: {links:[{name, parent, instances:[ids]}],
  joints:[{name, type, parent, child, origin:[x,y,z] mm, axis:[x,y,z], limit:{lower,upper} (mm|deg), home, label, fit:{method,residual}}]}.
- Viewer: one 4x4 transform uniform per link (world←link, composed down the chain); each link's SDF is evaluated
  with the query point transformed into that link's frame; each link keeps its own BVH/bounds so shadows and AO
  are correct for moved parts. One slider per joint with limits enforced (clamped), and an auto demo
  (a single rotary joint: 90° indexing steps with dwell, then continuous rotation; an X/Y/Z machine: each axis in sequence, then a combined move; anything else: sweep each joint).
- Proof per model: previews/joints.mp4 (joints moving) and previews/limits.png (contact sheet: each joint at lower and upper limit).
