"""Hybrid shapes: exact sheet-metal pieces + small grid patches (for shells with a few freeform faces).

A sheet-metal solid S that the exact recognizer cannot accept as a whole (a few twisted BSpline bend
ends, lettering, knobs) is represented by TWO instances of the same link:
  * A (kind exact): the union of the exact pieces from sheetmetal.analyze_sheet. Every piece is proven
    to add no material (its OCC solid lies inside S), so A is a subset of S, and A reproduces S's
    surface within tol everywhere outside the patch boxes (checked here on true-surface samples).
  * B (kind grid): Common(S, boxes) where the boxes enclose every face A does not reproduce within
    tol, expanded by a margin. B is sampled like any grid shape (h <= wall/2.2).
The viewer takes the min over instances, so A + B renders S; the union is verified again on S's
true surface (and the volume sign probes) after the library is written. The tolerance is never
relaxed: A is reported as exact, B as grid, and the exact-area fraction of S is reported.

hybrid_sheet(shape, tol=0.02, time_budget=1200) -> dict | None
    {"prims", "segs" (exact part, local seg indices), "patch": TopoDS compound (B),
     "boxes": [(lo, hi)] shape-local, "exactAreaFrac", "outsideMax" (max |sdf_A| on S's surface
     samples outside the boxes), "notes"}
"""
from __future__ import annotations

import numpy as np
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common
from OCP.BRepBndLib import BRepBndLib
from OCP.Bnd import Bnd_Box
from OCP.BRep import BRep_Builder
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps
from OCP.TopAbs import TopAbs_SOLID
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS_Compound
from OCP.gp import gp_Pnt

import sdfeval

MAX_UNCOVERED_FRAC = 0.3      # beyond this the hybrid is not worth it (plain grid instead)


def _bbox(shape):
    b = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape, b, False, False)
    x0, y0, z0, x1, y1, z1 = b.Get()
    return np.array([x0, y0, z0]), np.array([x1, y1, z1])


def _volume(s):
    g = GProp_GProps()
    BRepGProp.VolumeProperties_s(s, g)
    return abs(g.Mass())


def in_boxes(P, boxes):
    m = np.zeros(len(P), bool)
    for lo, hi in boxes:
        m |= np.all((P >= lo) & (P <= hi), axis=1)
    return m


def _region(cells, cell, origin, margin, slo, shi):
    """Fused solid of the lattice cells (expanded by margin, clipped to the shape bbox + 1 mm)."""
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse
    from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
    from OCP.TopTools import TopTools_ListOfShape
    boxes = []
    for c in sorted(cells):
        lo = origin + np.asarray(c) * cell - margin
        hi = lo + cell + 2 * margin
        boxes.append((np.maximum(lo, slo - 1.0), np.minimum(hi, shi + 1.0)))
    boxes = _merge_runs(boxes)
    solids = [BRepPrimAPI_MakeBox(gp_Pnt(*lo), gp_Pnt(*hi)).Shape() for lo, hi in boxes]
    if len(solids) == 1:
        return solids[0], boxes
    fu = BRepAlgoAPI_Fuse()
    args, tools = TopTools_ListOfShape(), TopTools_ListOfShape()
    args.Append(solids[0])
    for x in solids[1:]:
        tools.Append(x)
    fu.SetArguments(args)
    fu.SetTools(tools)
    fu.Build()
    u = ShapeUpgrade_UnifySameDomain(fu.Shape(), True, True, True)
    u.Build()
    return u.Shape(), boxes


def _merge_runs(boxes):
    """Merge boxes that are identical except for one axis and touch/overlap along it (fewer
    boolean arguments; the union is unchanged)."""
    changed = True
    while changed:
        changed = False
        for ax in range(3):
            o = [k for k in range(3) if k != ax]
            boxes.sort(key=lambda b: (tuple(b[0][o]), tuple(b[1][o]), b[0][ax]))
            out = []
            for lo, hi in boxes:
                if out:
                    l2, h2 = out[-1]
                    if (np.allclose(l2[o], lo[o]) and np.allclose(h2[o], hi[o])
                            and lo[ax] <= h2[ax] + 1e-9):
                        out[-1] = (l2, np.maximum(h2, hi))
                        changed = True
                        continue
                out.append((lo, hi))
            boxes = out
    return boxes


def hybrid_sheet(shape, tol=0.02, time_budget=1200.0, cell=16.0, log=None):
    from sheetmetal import analyze_sheet
    from surfsample import sample_surface, uv_sample_face
    an = analyze_sheet(shape, tol=tol, log=log, time_budget=time_budget)
    if an.prims is None or not len(an.prims):
        return None
    area = an.area
    unc_area = sum(f.area for f in an.uncovered(tol))
    if unc_area > MAX_UNCOVERED_FRAC * area:
        return None
    margin = max(3.0 * an.thickness, 4.0)
    slo, shi = _bbox(shape)
    origin = slo - 1.0
    cells = set()
    from sheetmetal import fast_shape_sdf, prim_aabbs
    aabbs = prim_aabbs(an.prims, an.segs)

    def mark(P):
        """Add the lattice cells of samples the exact part misses (tol/2); returns #new bad samples."""
        boxes_now = [(origin + np.asarray(c) * cell - margin, origin + np.asarray(c) * cell + cell + margin)
                     for c in cells]
        # SPEC union value, primitives evaluated only near their AABB (exact below the cutoff)
        d = np.abs(fast_shape_sdf(an.prims, an.segs, P, cutoff=1.0, aabbs=aabbs))
        bad = (d > 0.5 * tol) & ~in_boxes(P, boxes_now)
        cells.update(tuple(c) for c in np.floor((P[bad] - origin) / cell).astype(int).tolist())
        return int(bad.sum()), P, d

    # 1. dense samples (one per (cell/4)^2) on every face the exact part does not fully reproduce
    rng = np.random.default_rng(5)
    for f in an.uncovered(tol):
        n = int(min(20000, max(50, f.area / (cell / 4) ** 2)))
        Q = uv_sample_face(f.face, n, rng)
        if len(Q):
            mark(Q)
    # 2. independent global rounds: the last one must find nothing outside the patches
    nuv = max(4000, 8 * len(an.faces))
    for it, seed in enumerate((11, 12, 13)):
        P, _ = sample_surface(shape, n_uv=nuv * (1 + it), deflection=0.005, max_mesh=60000, seed=seed)
        nbad, P, dA = mark(P)
        if nbad == 0:
            break
    else:
        if log:
            log("hybrid rejected: bad samples outside the patches after 3 global rounds")
        return None
    if not cells:
        return None
    region, boxes = _region(cells, cell, origin, margin, slo, shi)
    patch = BRepAlgoAPI_Common(shape, region).Shape()
    nsol = 0
    e = TopExp_Explorer(patch, TopAbs_SOLID)
    while e.More():
        nsol += 1
        e.Next()
    if nsol == 0:
        return None
    outside = ~in_boxes(P, boxes)
    return dict(prims=an.prims, segs=an.segs, patch=patch, boxes=boxes, nPatchSolids=nsol,
                exactAreaFrac=float(1.0 - unc_area / area),
                outsideMax=float(dA[outside].max()) if outside.any() else 0.0,
                patchVolumeFrac=float(_volume(patch) / max(_volume(shape), 1e-12)),
                thickness=float(an.thickness),
                notes=f"exact part: {len(an.prims)} prims; {len(cells)} patch cells ({cell:.0f} mm, "
                      f"margin {margin:.1f} mm) -> {len(boxes)} boxes, {nsol} patch solids; "
                      f"faces not fully reproduced: {unc_area:.0f} of {area:.0f} mm2")
