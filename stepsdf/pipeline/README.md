# STEP → SDF converter

Converts a STEP assembly (for example a machine tool) into a `stepsdf/1` library entry as specified in
`docs/STEPSDF-FORMAT.md` (authoritative): analytic ("exact") shapes wherever the B-rep can be reproduced within
**0.02 mm**, sparse narrow-band grids for everything else. No triangles are written to the library.

> Derived SDF data carries the license terms of its source CAD; every library entry gets a `NOTICE.txt`
> saying so. The converter never modifies the STEP sources. No CAD data ships with this repository.

## Usage

```bash
python3 pipeline/step2sdf.py path/to/assembly-file --model my-rotary --config configs/my-rotary.json
```

Output: `library/<id>/{manifest.json, sdf.bin, kinematics.json, kinematics.urdf, report.json, REPORT.md, NOTICE.txt}`.
Work files (build log, recognition cache) go to `work/<id>/`. Run one machine at a time (the converter
uses all 8 cores).

Options: `--jobs N` (worker processes, default all cores), `--budget-mb 64` (grid budget),
`--recog-timeout S` (per-shape kill timeout of the exact recognizers), `--recog-budget S`
(soft time budget passed to the recognizers), `--verify-points N` (UV surface samples per shape
for verification), `--no-cache` (recompute recognition), `--out DIR`, `--no-exact` (debug).

Recognition results are cached per solid (key = BREP content hash + hash of the recognizer source
files), so re-runs after changing only groups/materials/report code are fast.

Check a written library with the reference evaluator:

```bash
python3 pipeline/sdfeval.py library/mini-machine         # self-check: loads all sections, probes every shape
```

```python
from sdfeval import Library
lib = Library.load("library/mini-machine")
d = lib.scene_sdf(points_world, axis_values={"platter-A": 30.0})   # degrees / mm per group
```

## Pipeline

| stage | module | what |
|---|---|---|
| read | `stepread.py` | XCAF: product names, assembly paths, placements, colors (solid sub-shape > dominant face color > label > component) |
| instance | `instancing.py` | same XCAF prototype ⇒ same shape; other identical solids (face-type histogram, volume, area, inertia eigenvalues within 1e-6) are matched by principal axes / characteristic-point frames, verified on vertices + edge points |
| groups | `groups.py` | config groups = links (regex / ids / solidIndex / bbox rules), `expect` assertions, `split` rules (carve a link out of a solid) |
| kinematics | `kinematics.py` | link membership (STEP sub-assembly → config → geometry: contacts ≤ 0.1 mm, envelope, coaxiality; interfering "defeatured envelope" parts ignored), joint axes fitted from the B-rep (revolute: coaxial cylinder/cone/torus family, least squares; prismatic: null direction of the way faces' normals) with residuals; writes kinematics.json + kinematics.urdf |
| exact | `recognize.py`, `sheetmetal.py`, `primbuild.py` | box/cylinder, revolve, extrude slab stacks, CSG (hull − features), sheet-metal plates + bends; every result must pass `primbuild.verify_exact` |
| hybrid | `patches.py` | sheet-metal shapes rejected only because of a few freeform faces (twisted bend ends, lettering, knobs): exact part = the verified exact sheet pieces (each proven inside the solid), plus a grid-patch shape = Common(solid, lattice boxes around every surface sample the exact part misses). Two instances per placed solid in the same link; the union is verified on the full true surface and by volume sign probes |
| grid | `gridsdf.py` | wall thickness, global voxel size for the 64 MB budget (h ≤ wall/2.2, h ≥ 0.2 mm), narrow-band sampling against a fine BRepMesh tessellation with open3d signed distance |
| write | `libwriter.py` | manifest.json + sdf.bin (+ NOTICE.txt) |
| verify / report | `step2sdf.py`, `report.py`, `sdfeval.py` | reloads the *written* library, measures \|sdf\| on true-surface points, instance transforms, model / part bounding boxes |

Shared helpers: `surfsample.py` (true-surface samples, tessellation), `par.py` (fork pool with
per-task kill timeout — OCC booleans can hang), `dumpshapes.py` (debug: dump each unique shape to
BREP to work on a single part).

### Exactness rule

A shape is "exact" only if, evaluated with `sdfeval.exact_shape_sdf`, the max |sdf| over ≥ 2000
true-surface points (BRepMesh vertices at 0.005 mm deflection + UV samples on every face) is
≤ 0.02 mm **and** the sign agrees with a fine reference mesh at random volume points (no phantom or
missing material away from the surface). BSpline / ellipse edges are never approximated by polylines
in exact shapes. After writing, the library is re-evaluated from the float32 data and the numbers in
REPORT.md come from that second pass.

### Hybrids (exact + grid patches)

Thin enclosure shells (for example 10 m² of 1.9 mm walls) cannot be gridded within the budget
(h ≤ wall/2.2 ⇒ ~350 MB per shell, more than a WebGL2 3D texture can hold), and the exact
recognizer must reject them because of a few freeform faces. Within the SPEC (instances are unioned
by the viewer) such a solid becomes an exact shape covering ~94–99 % of its area plus a small grid
shape over the rest. The exact part is still held to 0.02 mm outside the patches; REPORT.md lists
the exact area fraction and the union error per hybrid. Instance names of the patch get the suffix
`[grid patch]`; both instances share link and material.

### Format conventions beyond the SPEC text (all SPEC-compatible)

* Arcs are emitted y-monotone (split at 90°/270°), so a GPU crossing test can treat each arc as one
  monotone piece with the same half-open rule as lines.
* Revolve profiles that touch the axis are closed through r < 0 (never with a segment on r = 0);
  the evaluator therefore needs no special case near the axis.
* Partial revolves only use profiles with r > 0 everywhere (sheet-metal bends).
* Instance `xf` maps shape-local → group-local; the STEP pose is axis value 0 for every group.
* Kinematics: groups == links. `kinematics.json` gives joint origins/axes in mm in the parent link
  frame (all link frames coincide with the STEP frame at all joints 0) with limits in mm/deg and the
  fit method + residual. `kinematics.urdf` is standard URDF (m/rad; link frames translated to the
  joint origins); every `<visual>` has an oriented bounding `<box>` for standard tools plus a
  `<stepsdf:sdf shape=".." instance=".." xf_mm=".."/>` extension element naming the SDF shape.
  Rotary joints with a range span ≥ 720° (platters, spindles) are `continuous`.

## Adding a machine

1. Look at the assembly: `python3 pipeline/stepread.py <step>` (names, paths, colors) and
   `python3 pipeline/dumpshapes.py <step> work/<id>` (unique shapes with face histograms, 2V/A, bbox).
2. Write `configs/<id>.json` (format below). Start with only the frame group; add moving groups and
   material rules once you know the part names / instance ids (`manifest.json` lists them).
3. Run `step2sdf.py`, read `library/<id>/REPORT.md`: exact/grid split, grid MB, accuracy,
   bbox errors, known issues.

## Config format (`configs/<id>.json`)

```jsonc
{
  "model": "my-rotary",
  "displayName": "Example rotary table",
  "upAxis": "Z",
  "groups": [
    {"name": "frame", "parent": "", "axis": {"type": "fixed"}},          // group 0, root
    {"name": "platter-A", "parent": "frame",
     "axis": {"type": "rotary", "origin": [0,0,0], "dir": [-1,0,0], "range": [-360,360], "home": 0,
              "label": "Platter rotation (A)"},
     "match": {"nameRegex": "^(PLATTER|PLATTER-RING)",      // any of: nameRegex, pathRegex,
               "instanceIds": [], "shapeIds": [],        //   instanceIds, shapeIds,
               "bbox": {"min": [..], "max": [..]}},      //   bbox (instance AABB centre inside)
     "refine": "auto",                                  // rotary: "auto" (all link parts),
                                                        //   {"nameRegex": ".."} or false
     "expect": {"39": [-119, 0, -243]}},                 // solidIndex -> world bbox centre (+-5 mm)
    {"name": "trunnion-A", "parent": "table-X",
     "axis": {"type": "rotary", "dir": [1,0,0], "range": [-120,120],
              "fit": {"solidIndex": 41, "surface": "cylinder", "axisParallelTo": [1,0,0],
                      "pick": "largest radius coaxial set shared with solid 40"}},  // or "lowest ..."
     "match": {"solidIndex": [41]}},
    {"name": "spindle", "parent": "head-Z", "axis": {...},
     "split": {"fromSolidIndex": 0}, "match": {"solidIndex": []}}  // carve the nose out of solid 0
  ],
  "materials": [                                        // first matching rule wins
    {"nameRegex": "^40-", "material": "black-oxide"},
    {"instanceIds": [12, 13], "material": "brass"},
    {"pathRegex": "/DOOR", "material": "polycarbonate"}
  ],
  "materialDefs": {"my-blue": {"baseColor": "#2050a0", "metalness": 0, "roughness": 0.4}},
  "stepColors": true                                    // use intentional STEP colors as fallback
}
```

* `solidIndex` = position in `TopExp_Explorer(SOLID)` order over `STEPControl_Reader.OneShape()`
  (mapped to the XCAF records by centroid + volume). `parts` (`{"<solidIndex>": "name"}`) renames
  instances.
* `split`: the link's axis is fitted from the original solid (`fit`; "lowest" picks the lowest
  full-revolution coaxial family), a coaxial cylinder (nose radius + 0.5 mm, from below the solid to
  the first wider perpendicular face) is intersected/cut out; the Common becomes a new instance of
  that link, the remainder replaces the solid. Unclean splits (fragments, volume mismatch, no
  full-revolution feature) are skipped and reported.
* Instances belong to the **last** matching group (later, more specific rules win); unmatched → frame.
* Groups: `parent` is a group name; axis `origin` is in the parent frame at value 0.
* Material resolution: config rules → intentional STEP colors (CAD defaults such as saturated
  magenta/cyan/green or pale SolidWorks blue are ignored) → size/shape heuristics (small revolve-ish
  parts → black-oxide, large parts → gray-paint). Palette: `materials.py` (`gray-paint`,
  `red-trim`, `dark-gray-paint`, `black-oxide`, `machined-steel`, `machined-steel-dark`,
  `cast-iron-raw`, `anodized-black`, `rubber`, `glass`, `polycarbonate`, `brass`, `zinc-plated`).
