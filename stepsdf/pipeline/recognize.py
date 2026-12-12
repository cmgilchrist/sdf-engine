"""Exact-shape recognizer: B-rep solid -> union/subtraction of analytic SDF primitives (SPEC "kind
exact"), or None when nothing reproduces the solid within tolerance (-> grid sampler).

    recognize(shape, tol=0.02, log=None, time_budget=120.0) -> dict | None
        {"method", "prims" (n,20), "segs" (m,8) (seg indices local), "verify", "notes"}

Every accepted result has passed primbuild.verify_exact(shape, prims, segs, tol) for the whole
solid.  Shape value = max(min_{union prims}, -min_{subtract prims}) - i.e. one union set (the
"hull") with one subtract set carved from all of it.

Recognizers (cheapest first):
  box / cylinder   6 planes forming a box; one cylinder + two perpendicular planes.
  revolve          every face is a surface of revolution about one axis (planes perpendicular to
                   it, coaxial cylinders / cones / tori, spheres centred on it).  Profile = section
                   with a half-plane through the axis (profiles.section_segments); chains ending on
                   the axis are closed through r<0 (never a segment on r=0).
  extrude          every face is a wall (plane / cylinder parallel to d) or a cap (plane
                   perpendicular to d).  Slabs between cap levels, profile = mid-height section,
                   identical neighbouring slabs merged, one EXTRUDE prim per slab (union).
  csg              base (+ additive pieces) minus features.  Base candidates, tried in order:
                     roundbox     - BOX with rounding r when spheres / edge cylinders of radius r
                                    span a box (plates with fully rounded edges); the base may be
                                    smaller than the solid: solid - base is covered by union prims;
                     revolve hull - half-plane section keeping only faces coaxial with the axis;
                                    chain ends cut by other faces are extended along their tangent
                                    to a bounding box and closed along it so that the region
                                    contains the solid's section (foreign pockets get filled,
                                    foreign bosses get enclosed and are cut away again); section
                                    angles with the fewest foreign edges first;
                     extrude hull - prism over the 2D union of the outer loops of sections at all
                                    level mid-heights.
                   (revolve / extrude first depending on which explains more face area; hulls
                   must contain the solid.)  Diff = base - solid (BRepAlgoAPI_Cut) is split into
                   solids ("pieces"); faces of a piece lying on the base boundary are "open" (a
                   covering prim may extend past them).  Each piece is covered by prims:
                     revolve feature  - solid faces coaxial with an axis (holes, drill points,
                                        counterbores, chamfer rings); section + extension/closure;
                     extrude feature  - solid faces are walls/caps for a direction (pockets, slots,
                                        hex sockets); slabs, z-ranges dirtied by open (or foreign)
                                        faces are traversed by extending the end slabs;
                     polyhedral       - convex all-planar pocket (e.g. tapered hex socket) as the
                                        union of one prism per face extruded along its inward
                                        normal (the floor prism is the core);
                     greedy cover     - candidates of the first two kinds built with foreign faces
                                        allowed (one per section angle / per slab), filtered for
                                        harmlessness, chosen greedily until every solid-face sample
                                        of the piece is reproduced (e.g. hex socket + countersink,
                                        hex annulus + cross channels).
                   Covers are pre-checked locally (piece surface reproduced, piece interior covered,
                   no other solid surface / interior (subtract) or exterior (union) point touched);
                   the assembled result must pass verify_exact for the whole solid.

Not representable (-> None): freeform (BSpline) faces unless canonical, partial tori / pipe bends,
intersections of non-convex features (e.g. edge cylinders meeting in mitred corners).
"""
from __future__ import annotations

import itertools
import math
import time

import numpy as np
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_Transform
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.BRepGProp import BRepGProp
from OCP.BRepPrimAPI import (
    BRepPrimAPI_MakeBox,
    BRepPrimAPI_MakeCylinder,
    BRepPrimAPI_MakePrism,
    BRepPrimAPI_MakeRevol,
    BRepPrimAPI_MakeSphere,
)
from OCP.BRepTools import BRepTools
from OCP.gp import gp_Ax1, gp_Ax2, gp_Dir, gp_Pnt, gp_Trsf, gp_Vec
from OCP.GProp import GProp_GProps
from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
from OCP.TopAbs import TopAbs_FACE, TopAbs_IN, TopAbs_ON, TopAbs_SOLID
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS

import primbuild
import profiles as pf
import sdfeval
from profiles import Frame
from sdfeval import T_EXTRUDE, T_REVOLVE
from surfsample import uv_sample_face

TWO_PI = 2.0 * math.pi
THETA_JITTER = 0.0137          # keeps section half-planes off cylinder seams


class Budget(Exception):
    """Raised when the time budget is exhausted."""


# ---------------------------------------------------------------------------------------------
# context: everything derived once per solid
# ---------------------------------------------------------------------------------------------
def _solids(shape) -> list:
    out = []
    e = TopExp_Explorer(shape, TopAbs_SOLID)
    while e.More():
        out.append(TopoDS.Solid_s(e.Current()))
        e.Next()
    return out


def _volume(shape) -> float:
    g = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, g)
    return g.Mass()


class Ctx:
    def __init__(self, solid, tol, log, deadline):
        self.solid = solid
        self.tol = tol
        self.log = log or (lambda m: None)
        self.deadline = deadline
        self.fmap = pf.face_map(solid)
        self.faces = [TopoDS.Face_s(self.fmap.FindKey(i)) for i in range(1, self.fmap.Size() + 1)]
        self.infos = [pf.face_info(f) for f in self.faces]
        self.pts = pf.shape_points(solid)
        lo, hi = self.pts.min(0), self.pts.max(0)
        self.size = float(np.linalg.norm(hi - lo))
        self.dtol = max(1e-5 * self.size, 1e-6)
        self.volume = _volume(solid)
        self._surf = self._vin = None

    def check_time(self):
        if time.time() > self.deadline:
            raise Budget()

    # cached verification samples (same caches primbuild.verify_exact uses)
    @property
    def surf(self) -> np.ndarray:
        if self._surf is None:
            self._surf = primbuild.surface_points(self.solid)
        return self._surf

    @property
    def vin(self) -> tuple[np.ndarray, np.ndarray]:
        """(interior points, exterior points) of the volume probe, away from the surface band."""
        if self._vin is None:
            Q, d, band = primbuild.volume_probe(self.solid)
            self._vin = (Q[d < -band], Q[d > band])
        return self._vin


# ---------------------------------------------------------------------------------------------
# primitive sets
# ---------------------------------------------------------------------------------------------
class PrimSet:
    """List of (type, M (3,4), params, segs records, op) with evaluation + packing helpers.
    params: EXTRUDE half height, REVOLVE sweep, BOX (hx, hy, hz, rounding), CYLINDER (r, h)."""

    def __init__(self, items=None):
        self.items = list(items or [])

    def __add__(self, other):
        return PrimSet(self.items + other.items)

    def __len__(self):
        return len(self.items)

    def arrays(self):
        sb = primbuild.ShapeBuilder()
        for t, M, p, s, op in self.items:
            if t == T_EXTRUDE:
                sb.extrude(M, s, p, op)
            elif t == T_REVOLVE:
                sb.revolve(M, s, TWO_PI, op)
            elif t == sdfeval.T_BOX:
                sb.box(M, p[:3], p[3], op)
            else:
                sb.cylinder(M, p[0], p[1], op)
        return sb.arrays()

    def sdf_min(self, q) -> np.ndarray:
        """min over prims of the prim SDF (ignores ops) - used for local cover checks."""
        P, S = self.arrays()
        d = np.full(len(q), np.inf)
        for pr in P:
            d = np.minimum(d, sdfeval.prim_sdf(pr, S, q))
        return d

    def dedup(self) -> "PrimSet":
        out = []
        for it in self.items:
            if not any(_same_prim(it, o) for o in out):
                out.append(it)
        return PrimSet(out)


def _same_prim(a, b) -> bool:
    if a[0] != b[0] or a[4] != b[4] or not np.allclose(a[1], b[1], atol=1e-9):
        return False
    if not np.allclose(np.atleast_1d(a[2]), np.atleast_1d(b[2]), atol=1e-9):
        return False
    sa, sb = np.asarray(a[3], float), np.asarray(b[3], float)
    return sa.shape == sb.shape and np.allclose(sa, sb, atol=1e-9)


def _extrude_item(frame: Frame, z0, z1, recs, op=0):
    return (T_EXTRUDE, frame.shifted(0.5 * (z0 + z1)).xf(), 0.5 * (z1 - z0), recs, op)


def _revolve_item(frame: Frame, recs, op=0):
    return (T_REVOLVE, frame.xf(), TWO_PI, recs, op)


# ---------------------------------------------------------------------------------------------
# axis / direction candidates
# ---------------------------------------------------------------------------------------------
def axis_candidates(infos, idx, dtol) -> list[tuple[np.ndarray, np.ndarray, float]]:
    """Distinct axes (origin, dir, coaxial face area) of cylinders / cones / tori / revolutions."""
    axes = []
    for i in idx:
        fi = infos[i]
        if fi.kind not in ("cyl", "cone", "torus", "rev"):
            continue
        d = pf.unit(fi.dir)
        d = d * np.sign(d[np.argmax(np.abs(d))])
        o = fi.origin - np.dot(fi.origin, d) * d
        for a in axes:
            if pf.parallel(a[1], d) and pf.point_on_line(o, a[0], a[1], dtol):
                break
        else:
            axes.append([o, d, 0.0])
    for a in axes:
        a[2] = sum(infos[i].area for i in idx if pf.revolve_compatible(infos[i], a[0], a[1], dtol))
    axes.sort(key=lambda a: -a[2])
    return [tuple(a) for a in axes]


def dir_candidates(infos, idx) -> list[tuple[np.ndarray, float]]:
    """Distinct directions (plane normals, cylinder axes) with wall+cap face area."""
    raw = [infos[i].dir for i in idx if infos[i].kind in ("plane", "cyl", "ext")]
    normals = []
    for i in idx:
        if infos[i].kind == "plane" and not any(pf.parallel(infos[i].dir, n) for n in normals):
            normals.append(pf.unit(infos[i].dir))
    for a, b in itertools.combinations(normals[:12], 2):     # common direction of two walls
        raw.append(np.cross(a, b))
    dirs = []
    for d in raw:
        d = pf.unit(d)
        d = d * np.sign(d[np.argmax(np.abs(d))])
        if not any(pf.parallel(d, e[0]) for e in dirs):
            dirs.append([d, 0.0])
    for e in dirs:
        e[1] = sum(infos[i].area for i in idx if pf.extrude_role(infos[i], e[0]))
    dirs.sort(key=lambda e: -e[1])
    return [tuple(e) for e in dirs]


def _frame_for_dir(d, pts) -> Frame:
    """Frame with z = d whose x axis follows the principal direction of the projected points."""
    x0, y0 = pf.perp_basis(d)
    P = pts - pts.mean(0)
    uv = np.stack([P @ x0, P @ y0], 1)
    w, V = np.linalg.eigh(uv.T @ uv + 1e-12 * np.eye(2))
    v = V[:, -1]
    x = pf.unit(v[0] * x0 + v[1] * y0)
    o = np.zeros(3)
    return Frame(o, x, np.cross(d, x), pf.unit(d))


# ---------------------------------------------------------------------------------------------
# revolve profiles
# ---------------------------------------------------------------------------------------------
def revolve_loops(shape, fmap, frame: Frame, keep, pts, margin):
    """Profile loops of `shape` in the half-plane (local x>=0, z) of `frame`.

    keep(face_index) -> bool selects the faces whose section edges form the profile; chains cut by
    dropped faces are extended to the box and closed (closure chosen to contain the interior of the
    full section).  Returns (loops, box) or None."""
    q = frame.local(pts)
    r = np.hypot(q[:, 0], q[:, 1])
    box = (0.0, float(r.max()) + margin, float(q[:, 2].min()) - margin,
           float(q[:, 2].max()) + margin)
    segs = pf.section_segments(shape, fmap, frame, (0, 2), box)
    if not segs:
        return None
    for s in segs:                                   # snap axis contacts
        for p in (s.p0, s.p1):
            if abs(p[0]) < 1e-6:
                p[0] = 0.0
    inside = pf.interior_samples(segs, 48)
    if len(inside) == 0:
        return None
    kept = [s for s in segs if keep(s.face)]
    if any(s.kind == "other" for s in kept) or not kept:
        return None
    chains = [pf.merge_chain(c) for c in pf.chain_segments(kept)]
    chains = _extend_all(chains, box, True)
    if chains is None:
        return None
    loops = pf.close_chains(chains, box, True, inside)
    if loops is None:
        return None
    return [pf.merge_chain(L) for L in loops], box


def _extend_all(chains, box, axis_left):
    """Extend open chains to the box; drop chains whose extension crosses another chain."""
    ext = [c if c.closed else pf.extend_chain(c, box, axis_left) for c in chains]
    alive = list(range(len(ext)))
    changed = True
    while changed:
        changed = False
        for i in alive:
            if ext[i].closed:
                continue
            ex = [s for s in ext[i].segs if s.tags.get("ext")]
            if not ex:
                continue
            for j in alive:
                if j != i and pf.segments_cross(ex, ext[j].segs):
                    alive.remove(i)
                    changed = True
                    break
            if changed:
                break
    if not alive:
        return None
    return [ext[i] for i in alive]


def revolve_solid(loops, frame: Frame):
    """OCC solid of revolution of the profile loops (even-odd nesting via fuse / cut)."""
    order = sorted(loops, key=lambda L: -abs(pf.loop_area(L)))
    ax = gp_Ax1(gp_Pnt(*frame.o), gp_Dir(*frame.z))
    res = None
    done = []
    for L in order:
        f = pf.loop_face(L, frame, (0, 2))
        if f is None:
            return None
        sol = BRepPrimAPI_MakeRevol(f, ax, TWO_PI).Shape()
        p = L.segs[0].polyline()[:2].mean(0)[None]
        depth = sum(1 for D in done if pf.segs_sdf(D.segs, p)[0] < 0)
        if res is None:
            res = sol
        elif depth % 2 == 0:
            res = BRepAlgoAPI_Fuse(res, sol).Shape()
        else:
            res = BRepAlgoAPI_Cut(res, sol).Shape()
        done.append(L)
    return res


# ---------------------------------------------------------------------------------------------
# extrude slabs
# ---------------------------------------------------------------------------------------------
def _face_zrange(face, frame: Frame) -> tuple[float, float]:
    P = pf.shape_points(face, 16)
    U = uv_sample_face(face, 40, np.random.default_rng(0))
    if len(U):
        P = np.concatenate([P, U])
    z = frame.local(P)[:, 2]
    return float(z.min()), float(z.max())


def _record_points(recs) -> np.ndarray:
    """Points on profile segment records (ends + interior samples)."""
    out = []
    for r in np.asarray(recs, float).reshape(-1, 8):
        t = np.linspace(0.0, 1.0, 5)
        if int(r[0]) == sdfeval.SEG_LINE:
            out.append(r[1:3] + t[:, None] * (r[3:5] - r[1:3]))
        else:
            a = r[4] + r[5] * t
            out.append(r[1:3] + r[3] * np.stack([np.cos(a), np.sin(a)], 1))
    return np.concatenate(out) if out else np.zeros((0, 2))


def _same_profile(ra, rb) -> bool:
    """True if both profiles have the same boundary (each one's segments lie on the other)."""
    A, B = np.asarray(ra, float), np.asarray(rb, float)
    return bool(np.all(np.abs(sdfeval.sdf2d(B, _record_points(A))) < 1e-7)
                and np.all(np.abs(sdfeval.sdf2d(A, _record_points(B))) < 1e-7))


def section_loops_xy(shape, fmap, frame: Frame, z, rect, keep=None):
    """Closed loops of the section at local height z (None if open / non line-arc)."""
    segs = pf.section_segments(shape, fmap, frame.shifted(z), (0, 1), rect)
    if not segs:
        return None
    if keep is not None and not all(keep(s.face) for s in segs):
        return None
    if any(s.kind == "other" for s in segs):
        return None
    chains = [pf.merge_chain(c) for c in pf.chain_segments(segs)]
    if not all(c.closed for c in chains):
        return None
    return chains


def extrude_slabs(shape, fmap, infos, frame: Frame, roles, mode: str, margin,
                  ext_margin=None):
    """Slab decomposition along frame.z.

    roles[i] in {'wall', 'cap', 'open-cap', 'dirty', 'foreign'} for every face index i (0-based).
    'dirty' (open) and 'foreign' (solid) faces that are neither walls nor caps make their z-range
    unusable.  mode 'union': clean slabs only (dirty ranges left uncovered); 'extend': dirty runs
    allowed only at the ends, end slabs extended through them (subtract features: by `margin`
    past open faces, exactly to the range end past foreign faces); 'pieces': list of candidate
    single-slab lists (each clean slab plain and extended through its neighbouring dirty runs).
    `margin` pads the section rectangle; `ext_margin` (default `margin`) is the extension past
    open faces.  Returns list of (z0, z1, recs) (list of such lists for 'pieces') or None."""
    rect_margin = margin
    margin = margin if ext_margin is None else ext_margin
    pts = pf.shape_points(shape)
    q = frame.local(pts)
    zmin, zmax = float(q[:, 2].min()), float(q[:, 2].max())
    size = max(zmax - zmin, float(np.ptp(q[:, :2], axis=0).max()))
    ztol = max(1e-6 * size, 1e-7)
    rect = (float(q[:, 0].min()) - rect_margin, float(q[:, 0].max()) + rect_margin,
            float(q[:, 1].min()) - rect_margin, float(q[:, 1].max()) + rect_margin)
    faces = [TopoDS.Face_s(fmap.FindKey(i)) for i in range(1, fmap.Size() + 1)]
    levels = [zmin, zmax]
    dirty = []
    open_levels = []
    for i, rl in enumerate(roles):
        if rl in ("cap", "open-cap"):
            z = float(frame.local(infos[i].origin[None])[0, 2])
            levels.append(z)
            if rl == "open-cap":
                open_levels.append(z)
        elif rl in ("dirty", "foreign"):
            a, b = _face_zrange(faces[i], frame)
            dirty.append((a, b, rl == "foreign"))
            levels += [a, b]
    lv = sorted(levels)
    br = [lv[0]]
    for z in lv[1:]:
        if z - br[-1] > ztol:
            br.append(z)
    br = [z for z in br if zmin - ztol <= z <= zmax + ztol]
    ivs = []
    for a, b in zip(br[:-1], br[1:]):
        is_dirty = any(min(b, db) - max(a, da) > ztol for da, db, _ in dirty)
        ivs.append([a, b, is_dirty, None])

    def keep_wall(fidx):
        return roles[fidx - 1] == "wall" if fidx > 0 else False

    for iv in ivs:
        if iv[2]:
            continue
        loops = section_loops_xy(shape, fmap, frame, 0.5 * (iv[0] + iv[1]), rect, keep_wall)
        iv[3] = pf.loops_to_records(loops, 0.0) if loops is not None else None
        if iv[3] is None and mode != "pieces":
            return None
        if iv[3] is None:
            iv[2] = True                        # unusable section: treat like a dirty range
    # merge identical neighbours (also across dirty runs between identical clean slabs)
    slabs = []
    for iv in ivs:
        if iv[2]:
            slabs.append(iv)
            continue
        j = len(slabs) - 1
        while j >= 0 and slabs[j][2]:
            j -= 1
        if j >= 0 and _same_profile(slabs[j][3], iv[3]):
            slabs[j][1] = iv[1]
            del slabs[j + 1:]
            continue
        slabs.append(iv)
    clean = [k for k, sl in enumerate(slabs) if not sl[2]]
    if not clean:
        return None

    def end_margin(z0, z1):
        """No margin past foreign (solid) faces, `margin` past open faces only."""
        hard = any(fd and min(z1, db) - max(z0, da) > ztol for da, db, fd in dirty)
        return 0.0 if hard else margin

    def lower(k):            # extended bottom of clean slab k through the dirty run below it
        j = k
        while j > 0 and slabs[j - 1][2]:
            j -= 1
        z = slabs[k][0]
        if j < k:
            return slabs[j][0] - end_margin(slabs[j][0], z)
        return z - margin if any(abs(zo - z) <= ztol for zo in open_levels) else z

    def upper(k):
        j = k
        while j < len(slabs) - 1 and slabs[j + 1][2]:
            j += 1
        z = slabs[k][1]
        if j > k:
            return slabs[j][1] + end_margin(z, slabs[j][1])
        return z + margin if any(abs(zo - z) <= ztol for zo in open_levels) else z

    if mode == "union":
        return [(slabs[k][0], slabs[k][1], slabs[k][3]) for k in clean]
    if mode == "extend":             # dirty runs only at the ends; extend the end slabs
        if any(sl[2] for sl in slabs[clean[0]:clean[-1] + 1]):
            return None
        out = [[slabs[k][0], slabs[k][1], slabs[k][3]] for k in clean]
        out[0][0] = lower(clean[0])
        out[-1][1] = upper(clean[-1])
        return [tuple(o) for o in out]
    # "pieces": candidate single slabs, plain and extended through neighbouring dirty runs
    out = []
    for k in clean:
        z0, z1, recs = slabs[k][0], slabs[k][1], slabs[k][3]
        for a_, b_ in {(z0, z1), (lower(k), z1), (z0, upper(k)), (lower(k), upper(k))}:
            out.append([(a_, b_, recs)])
    return out


# ---------------------------------------------------------------------------------------------
# trivial + pure recognizers
# ---------------------------------------------------------------------------------------------
def rec_box(ctx: Ctx):
    inf = ctx.infos
    if len(inf) != 6 or any(fi.kind != "plane" for fi in inf):
        return None
    ns = []
    for fi in inf:
        n = pf.unit(fi.dir)
        if not any(pf.parallel(n, m) for m in ns):
            ns.append(n)
    if len(ns) != 3 or not all(pf.perpendicular(a, b) for a, b in itertools.combinations(ns, 2)):
        return None
    z = ns[2]
    x = ns[0] - np.dot(ns[0], z) * z
    fr = Frame(np.zeros(3), pf.unit(x), np.cross(z, pf.unit(x)), z)
    q = fr.local(ctx.pts)
    lo, hi = q.min(0), q.max(0)
    c = fr.world(0.5 * (lo + hi))
    fr = Frame(c, fr.x, fr.y, fr.z)
    return PrimSet([(sdfeval.T_BOX, fr.xf(), (*(0.5 * (hi - lo)), 0.0), None, 0)]), "box"


def rec_cylinder(ctx: Ctx):
    inf = ctx.infos
    cyl = [fi for fi in inf if fi.kind == "cyl"]
    pl = [fi for fi in inf if fi.kind == "plane"]
    if not cyl or len(cyl) + len(pl) != len(inf) or len(pl) != 2:
        return None
    c0 = cyl[0]
    d = pf.unit(c0.dir)
    if not all(abs(c.radius - c0.radius) < ctx.dtol and pf.parallel(c.dir, d)
               and pf.point_on_line(c.origin, c0.origin, d, ctx.dtol) for c in cyl):
        return None
    if not all(pf.parallel(p.dir, d) for p in pl):
        return None
    fr = Frame.from_axis(c0.origin, d)
    z = fr.local(ctx.pts)[:, 2]
    fr = fr.shifted(0.5 * (z.min() + z.max()))
    return PrimSet([(sdfeval.T_CYLINDER, fr.xf(), (c0.radius, 0.5 * (z.max() - z.min())),
                     None, 0)]), "cylinder"


def rec_revolve(ctx: Ctx):
    for o, d, _ in axis_candidates(ctx.infos, range(len(ctx.infos)), ctx.dtol):
        if not all(pf.revolve_compatible(fi, o, d, ctx.dtol) for fi in ctx.infos):
            continue
        fr = Frame.from_axis(o, d, 0.3 + THETA_JITTER)
        res = revolve_loops(ctx.solid, ctx.fmap, fr, lambda f: True, ctx.pts, 0.02 * ctx.size + 0.5)
        if res is None:
            continue
        loops, box = res
        recs = pf.loops_to_records(loops, 4 * ctx.size + 10)
        if recs is None:
            continue
        return PrimSet([_revolve_item(fr, recs)]), "revolve"
    return None


def rec_extrude(ctx: Ctx):
    n = len(ctx.infos)
    for d, _ in dir_candidates(ctx.infos, range(n)):
        roles = [pf.extrude_role(fi, d) for fi in ctx.infos]
        if any(r is None for r in roles):
            continue
        fr = _frame_for_dir(d, ctx.pts)
        slabs = extrude_slabs(ctx.solid, ctx.fmap, ctx.infos, fr, roles, "union",
                             0.02 * ctx.size + 0.5)
        if not slabs:
            continue
        return PrimSet([_extrude_item(fr, z0, z1, r) for z0, z1, r in slabs]), "extrude"
    return None


# ---------------------------------------------------------------------------------------------
# pieces (Diff solids) -> subtract prims
# ---------------------------------------------------------------------------------------------
class Piece:
    """A CSG piece (solid of base - solid or solid - base) with per-face 'open' flags (face lies on
    the base boundary, so covering prims may extend past it), samples on its solid (non-open)
    faces and interior probe points."""

    def __init__(self, solid, base):
        self.solid = solid
        self.fmap = pf.face_map(solid)
        self.faces = [TopoDS.Face_s(self.fmap.FindKey(i)) for i in range(1, self.fmap.Size() + 1)]
        self.infos = [pf.face_info(f) for f in self.faces]
        self.pts = pf.shape_points(solid)
        lo, hi = self.pts.min(0), self.pts.max(0)
        self.size = float(np.linalg.norm(hi - lo))
        rng = np.random.default_rng(5)
        self.open = []
        samples = []
        for f, fi in zip(self.faces, self.infos):
            U = uv_sample_face(f, max(6, min(200, int(fi.area * 4))), rng)
            if len(U) == 0:
                U = pf.shape_points(f, 2)[:3]
            st = [BRepClass3d_SolidClassifier(base, gp_Pnt(*p), 1e-5).State() for p in U[:3]]
            is_open = sum(s == TopAbs_ON for s in st) * 2 > len(st)
            self.open.append(is_open)
            if not is_open:
                samples.append(U)
        self.surf = np.concatenate(samples) if samples else np.zeros((0, 3))
        # interior probes
        P = lo + (hi - lo) * rng.random((400, 3))
        cl = BRepClass3d_SolidClassifier(solid)
        ins = []
        for p in P:
            cl.Perform(gp_Pnt(*p), 1e-7)
            if cl.State() == TopAbs_IN:
                ins.append(p)
            if len(ins) >= 60:
                break
        self.inside = np.asarray(ins, float).reshape(-1, 3)
        self.idx = [i for i in range(len(self.faces)) if not self.open[i]]


def _harmless(ctx: Ctx, ps: PrimSet, op: int) -> bool:
    """Subtract prims (op=1) must not remove solid surface / interior; union prims (op=0) must not
    add material on the solid surface / exterior (volume probes)."""
    if np.min(ps.sdf_min(ctx.surf)) < -ctx.tol:
        return False
    vin, vout = ctx.vin
    probes = vin if op == 1 else vout
    return not (len(probes) and np.min(ps.sdf_min(probes)) <= 0)


def check_piece(ctx: Ctx, piece: Piece, ps: PrimSet, op: int) -> bool:
    """Local acceptance of prims covering a piece: its solid faces reproduced within tol, its
    interior covered, and nothing else of the solid touched."""
    if len(piece.surf) and np.max(np.abs(ps.sdf_min(piece.surf))) > ctx.tol:
        return False
    if len(piece.inside) and np.max(ps.sdf_min(piece.inside)) >= 0:
        return False
    return _harmless(ctx, ps, op)


def _thetas(frame: Frame, piece: Piece, idx) -> list[float]:
    th = []
    for i in idx:
        P = pf.shape_points(piece.faces[i], 4)
        q = frame.local(P.mean(0)[None])[0]
        if np.hypot(q[0], q[1]) > 1e-6:
            th.append(math.atan2(q[1], q[0]))
    th += [k * TWO_PI / 6 for k in range(6)]
    out = []
    for t in th:
        t = (t + THETA_JITTER) % TWO_PI
        if all(abs((t - u + math.pi) % TWO_PI - math.pi) > 1e-3 for u in out):
            out.append(t)
    return out[:12]


def revolve_feature(ctx: Ctx, piece: Piece, o, d, strict: bool, op: int):
    """REVOLVE about (o, d) from the piece's coaxial solid faces, one candidate per section angle
    (generator); strict requires every solid face of the piece to be coaxial."""
    comp = [pf.revolve_compatible(fi, o, d, ctx.dtol) for fi in piece.infos]
    if strict and not all(comp[i] for i in piece.idx):
        return
    keep_idx = [i for i in piece.idx if comp[i]]
    if not keep_idx:
        return
    keep = set(k + 1 for k in keep_idx)
    base = Frame.from_axis(o, d)
    margin = 0.05 * piece.size + 0.05
    for th in _thetas(base, piece, keep_idx):
        ctx.check_time()
        fr = base.rotated(th)
        res = revolve_loops(piece.solid, piece.fmap, fr, keep.__contains__, piece.pts, margin)
        if res is None:
            continue
        loops, box = res
        recs = pf.loops_to_records(loops, 4 * piece.size + 10)
        if recs is None:
            continue
        yield PrimSet([_revolve_item(fr, recs, op)])


def extrude_feature(ctx: Ctx, piece: Piece, d, strict: bool, op: int):
    """EXTRUDE slabs along d: strict -> one PrimSet covering the whole piece (all solid faces
    walls/caps); otherwise candidate single slabs for the greedy cover (generator).  Union pieces
    (op=0) are never extended past their open faces."""
    roles = []
    for i, fi in enumerate(piece.infos):
        rl = pf.extrude_role(fi, d)
        if piece.open[i]:
            roles.append("wall" if rl == "wall" else "open-cap" if rl == "cap" else "dirty")
        else:
            if rl is None and strict:
                return
            roles.append(rl or "foreign")
    fr = _frame_for_dir(d, piece.pts)
    m = 0.05 * piece.size + 0.05
    em = m if op == 1 else 0.0
    if strict:
        slabs = extrude_slabs(piece.solid, piece.fmap, piece.infos, fr, roles, "extend", m, em)
        if slabs:
            yield PrimSet([_extrude_item(fr, z0, z1, r, op) for z0, z1, r in slabs])
        return
    for slabs in extrude_slabs(piece.solid, piece.fmap, piece.infos, fr, roles, "pieces", m,
                               em) or []:
        yield PrimSet([_extrude_item(fr, z0, z1, r, op) for z0, z1, r in slabs])


def polyhedral_feature(ctx: Ctx, piece: Piece):
    """Convex all-planar pocket (e.g. tapered hex socket): union of one subtract prism per solid
    face, extruded along the face's inward normal from the face polygon (pushed out across open
    edges).  For interior dihedral angles >= 90 deg the prisms stay inside the pocket and their
    union covers it (the floor prism acts as the core).  Generator over prism depths."""
    from OCP.TopAbs import TopAbs_REVERSED
    if not piece.idx or any(piece.infos[i].kind != "plane" for i in piece.idx):
        return
    cen = piece.pts.mean(0)
    items = []
    for i in piece.idx:
        n = pf.unit(piece.infos[i].dir)
        if piece.faces[i].Orientation() == TopAbs_REVERSED:
            n = -n                                     # outward normal of the piece
        o = piece.infos[i].origin
        if np.dot(cen - o, n) > 0:
            return                                     # not convex-consistent
        fr = Frame.from_axis(o, -n)                    # local z = inward
        res = _face_polygon(piece, i, fr)
        if res is None:
            return
        recs, depth_all = res
        dist_c = float(np.dot(cen - o, -n))
        items.append((fr, recs, dist_c, depth_all))
    for scale in (1.0, 1.5, 0.75):
        ps = PrimSet([_extrude_item(fr, 0.0, dc * scale if dc * scale < da else da, recs, 1)
                      for fr, recs, dc, da in items])
        yield ps


def _face_polygon(piece: Piece, i, fr: Frame):
    """Polygon of planar face i in frame fr (xy), pushed outwards across open edges; returns
    (records, depth through the piece along fr.z) or None if the face is not a polygon."""
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.BRepTools import BRepTools_WireExplorer
    from OCP.GeomAbs import GeomAbs_Line
    f = piece.faces[i]
    pts = []
    we = BRepTools_WireExplorer(BRepTools.OuterWire_s(f), f)
    while we.More():
        if BRepAdaptor_Curve(we.Current()).GetType() != GeomAbs_Line:
            return None
        pts.append(pf.vec(BRep_Tool.Pnt_s(we.CurrentVertex())))
        we.Next()
    if len(pts) < 3:
        return None
    q = fr.local(np.asarray(pts))[:, :2]
    if pf.loop_area(pf.Chain([pf.line_seg(a, b) for a, b in zip(q, np.roll(q, -1, 0))], True)) < 0:
        q = q[::-1]
    m = 0.05 * piece.size + 0.05
    # push open edges outwards: an edge is open if its midpoint lies on an open face
    nq = len(q)
    lines = []
    for k in range(nq):
        a, b = q[k], q[(k + 1) % nq]
        mid3 = fr.world(np.array([*(0.5 * (a + b)), 0.0]))
        t = pf.unit(b - a)
        nrm = np.array([t[1], -t[0]])                 # outward for ccw polygon
        off = m if _on_open_face(piece, mid3, i) else 0.0
        lines.append((a + off * nrm, t))
    newq = []
    for k in range(nq):
        (p1, t1), (p2, t2) = lines[k - 1], lines[k]
        den = t1[0] * t2[1] - t1[1] * t2[0]
        if abs(den) < 1e-12:
            newq.append(p2)
            continue
        w = p2 - p1
        s = (w[0] * t2[1] - w[1] * t2[0]) / den
        newq.append(p1 + s * t1)
    recs = []
    for a, b in zip(newq, newq[1:] + newq[:1]):
        recs += primbuild.line(a[0], a[1], b[0], b[1])
    depth = float(fr.local(piece.pts)[:, 2].max()) + m
    return recs, depth


def _on_open_face(piece: Piece, p, exclude) -> bool:
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    v = BRepBuilderAPI_MakeVertex(gp_Pnt(*p)).Vertex()
    best, bopen = math.inf, False
    for j, f in enumerate(piece.faces):
        if j == exclude:
            continue
        ds = BRepExtrema_DistShapeShape(v, f)
        if ds.IsDone() and ds.Value() < best - 1e-9:
            best, bopen = ds.Value(), piece.open[j]
    return bopen


def cover_piece(ctx: Ctx, piece: Piece, op: int) -> PrimSet | None:
    """Prims (op 1 = subtract, 0 = union) whose union reproduces the piece; single-prim
    strategies first, then a greedy set cover of the piece's solid-face samples."""
    if not piece.idx:
        return None
    axes = axis_candidates(piece.infos, piece.idx, ctx.dtol)
    dirs = dir_candidates(piece.infos, piece.idx)
    for o, d, _ in axes:
        for ps in revolve_feature(ctx, piece, o, d, True, op):
            if check_piece(ctx, piece, ps, op):
                return ps
    for d, _ in dirs:
        for ps in extrude_feature(ctx, piece, d, True, op):
            if check_piece(ctx, piece, ps, op):
                return ps
    if op == 1:
        for ps in polyhedral_feature(ctx, piece):
            ctx.check_time()
            if check_piece(ctx, piece, ps, op):
                return ps
    cands = []
    for o, d, _ in axes[:6]:
        cands += [ps for ps in revolve_feature(ctx, piece, o, d, False, op) if _harmless(ctx, ps, op)]
    for d, _ in dirs[:8]:
        cands += [ps for ps in extrude_feature(ctx, piece, d, False, op) if _harmless(ctx, ps, op)]
    if not cands or not len(piece.surf):
        return None
    masks = [np.abs(ps.sdf_min(piece.surf)) <= ctx.tol for ps in cands]
    covered = np.zeros(len(piece.surf), bool)
    chosen = []
    while not covered.all():
        ctx.check_time()
        gain = [int(np.sum(m & ~covered)) for m in masks]
        k = int(np.argmax(gain))
        if gain[k] == 0:
            return None
        chosen.append(cands[k])
        covered |= masks[k]
    ps = sum(chosen[1:], chosen[0])
    return ps if check_piece(ctx, piece, ps, op) else None


# ---------------------------------------------------------------------------------------------
# hulls
# ---------------------------------------------------------------------------------------------
def _section_score(shape, fmap, frame: Frame, keep, pts) -> tuple[int, float] | None:
    """(number of section edges from dropped faces, -kept length) - lower is a cleaner section."""
    q = frame.local(pts)
    r = np.hypot(q[:, 0], q[:, 1])
    box = (0.0, float(r.max()) + 1.0, float(q[:, 2].min()) - 1.0, float(q[:, 2].max()) + 1.0)
    segs = pf.section_segments(shape, fmap, frame, (0, 2), box)
    if not segs:
        return None
    n_drop = sum(1 for s in segs if not keep(s.face))
    return n_drop, -sum(s.length() for s in segs if keep(s.face))


def _angle_candidates(base: Frame, infos, faces, idx, d) -> list[float]:
    """Section angles: uniform samples + flat centres of planes parallel to the axis + face
    centroid azimuths (offset so the half-plane passes beside small features)."""
    ths = [k * TWO_PI / 16 for k in range(16)]
    for i in idx[:60]:
        fi = infos[i]
        if fi.kind == "plane" and pf.perpendicular(fi.dir, d):
            nl = base.local(base.o + fi.dir)
            ths.append(math.atan2(nl[1], nl[0]))
        q = base.local(pf.shape_points(faces[i], 2).mean(0)[None])[0]
        if np.hypot(q[0], q[1]) > 1e-9:
            ths.append(math.atan2(q[1], q[0]))
    out = []
    for th in ths:
        th = (th + THETA_JITTER) % TWO_PI
        if all(abs((th - u + math.pi) % TWO_PI - math.pi) > 1e-3 for u in out):
            out.append(th)
    return out


def revolve_hulls(ctx: Ctx, max_axes=3, max_thetas=4):
    """(PrimSet, hull solid, label) for revolve hulls about the dominant axes; section angles
    are tried cleanest first (fewest edges from non-coaxial faces)."""
    n = len(ctx.infos)
    for o, d, _ in axis_candidates(ctx.infos, range(n), ctx.dtol)[:max_axes]:
        comp = set(i + 1 for i in range(n) if pf.revolve_compatible(ctx.infos[i], o, d, ctx.dtol))
        keep = comp.__contains__
        base = Frame.from_axis(o, d)
        foreign = [i for i in range(n) if i + 1 not in comp]
        scored = []
        for th in _angle_candidates(base, ctx.infos, ctx.faces, foreign, d):
            ctx.check_time()
            sc = _section_score(ctx.solid, ctx.fmap, base.rotated(th), keep, ctx.pts)
            if sc is not None:
                scored.append((sc, th))
        scored.sort()
        tried = 0
        for _, th in scored:
            if tried >= max_thetas:
                break
            ctx.check_time()
            fr = base.rotated(th)
            res = revolve_loops(ctx.solid, ctx.fmap, fr, keep, ctx.pts,
                                0.02 * ctx.size + 0.5)
            if res is None:
                continue
            loops, box = res
            recs = pf.loops_to_records(loops, 4 * ctx.size + 10)
            if recs is None:
                continue
            hull = revolve_solid(loops, fr)
            if hull is None:
                continue
            tried += 1
            yield PrimSet([_revolve_item(fr, recs)]), hull, "revolve"


def extrude_hulls(ctx: Ctx, max_dirs=3):
    """Prism over the union of outer section loops along the dominant directions."""
    n = len(ctx.infos)
    for d, _ in dir_candidates(ctx.infos, range(n))[:max_dirs]:
        ctx.check_time()
        fr = _frame_for_dir(d, ctx.pts)
        q = fr.local(ctx.pts)
        zmin, zmax = float(q[:, 2].min()), float(q[:, 2].max())
        m = 0.02 * ctx.size + 0.5
        rect = (float(q[:, 0].min()) - m, float(q[:, 0].max()) + m,
                float(q[:, 1].min()) - m, float(q[:, 1].max()) + m)
        lv = [zmin, zmax] + [float(fr.local(fi.origin[None])[0, 2]) for fi in ctx.infos
                             if fi.kind == "plane" and pf.parallel(fi.dir, d)]
        lv = sorted(set(round(z, 9) for z in lv))
        face = None
        for a, b in zip(lv[:-1], lv[1:]):
            if b - a < 1e-6:
                continue
            segs = pf.section_segments(ctx.solid, ctx.fmap, fr.shifted(0.5 * (a + b)), (0, 1), rect)
            loops = [pf.merge_chain(c) for c in pf.chain_segments(segs or [])]
            if not loops or not all(L.closed for L in loops):
                face = None
                break
            for L in loops:
                if _is_outer(L, loops) and all(sg.kind != "other" for sg in L.segs):
                    f = pf.loop_face(L, fr, (0, 1))
                    if f is None:
                        continue
                    face = f if face is None else BRepAlgoAPI_Fuse(face, f).Shape()
        if face is None:
            continue
        u = ShapeUpgrade_UnifySameDomain(face, True, True, False)
        u.Build()
        face = u.Shape()
        hull = None
        e = TopExp_Explorer(face, TopAbs_FACE)
        while e.More():
            f = TopoDS.Face_s(e.Current())
            f = BRepBuilderAPI_MakeFace(BRepTools.OuterWire_s(f), True).Face()
            sol = BRepPrimAPI_MakePrism(f, gp_Vec(*(fr.z * (zmax - zmin)))).Shape()
            tr = gp_Trsf()
            tr.SetTranslation(gp_Vec(*(fr.z * zmin)))
            sol = BRepBuilderAPI_Transform(sol, tr, True).Shape()
            hull = sol if hull is None else BRepAlgoAPI_Fuse(hull, sol).Shape()
            e.Next()
        if hull is None:
            continue
        hfm = pf.face_map(hull)
        loops = section_loops_xy(hull, hfm, fr, 0.5 * (zmin + zmax), rect)
        if loops is None:
            continue
        recs = pf.loops_to_records(loops, 0.0)
        if recs is None:
            continue
        yield PrimSet([_extrude_item(fr, zmin, zmax, recs)]), hull, "extrude"


def _is_outer(L, loops) -> bool:
    """True if loop L is not inside any other loop of the section."""
    p = L.segs[0].polyline()[:2].mean(0)[None]
    return not any(M is not L and pf.segs_sdf(M.segs, p)[0] < 0 for M in loops)


def roundbox_bases(ctx: Ctx):
    """Rounded-box base (BOX prim with rounding r) when the solid has spheres of radius r whose
    centres span an axis-aligned inner box and cylinders of radius r along the box axes (plates
    with fully rounded edges).  The base need not contain the solid: the rest is covered by union
    pieces.  Yields (PrimSet, OCC solid, label)."""
    sph = [fi for fi in ctx.infos if fi.kind == "sphere"]
    if not sph:
        return
    r = sph[0].radius
    if any(abs(fi.radius - r) > ctx.dtol for fi in sph):
        return
    dirs = []
    for fi in ctx.infos:
        if fi.kind == "cyl" and abs(fi.radius - r) <= ctx.dtol:
            if not any(pf.parallel(fi.dir, e) for e in dirs):
                dirs.append(pf.unit(fi.dir))
    if len(dirs) < 2 or not all(pf.perpendicular(a, b) for a, b in itertools.combinations(dirs, 2)):
        return
    x, y = dirs[0], dirs[1]
    fr = Frame(np.zeros(3), x, y, np.cross(x, y))
    c = fr.local(np.array([fi.origin for fi in sph]))
    lo, hi = c.min(0), c.max(0)
    ih = 0.5 * (hi - lo)
    fr = Frame(fr.world(0.5 * (lo + hi)), fr.x, fr.y, fr.z)
    # OCC solid: inner box grown by r along each axis + edge cylinders + corner spheres
    parts = []
    ax = [fr.x, fr.y, fr.z]
    for k in range(3):
        h = ih.copy()
        h[k] += r
        if np.all(h > 1e-9):
            corner = fr.world(-h)
            parts.append(BRepPrimAPI_MakeBox(gp_Ax2(gp_Pnt(*corner), gp_Dir(*fr.z), gp_Dir(*fr.x)),
                                             *(2 * h)).Shape())
    corners = {tuple(np.round(s * ih, 9)) for s in itertools.product((-1, 1), repeat=3)}
    for k in range(3):
        if ih[k] <= 1e-9:
            continue
        for cnr in corners:
            if abs(cnr[k] + ih[k]) > 1e-9:
                continue                               # start edges at the -ih[k] end only
            p0 = fr.world(np.array(cnr))
            parts.append(BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(*p0), gp_Dir(*ax[k])), r,
                                                  2 * ih[k]).Shape())
    for cnr in corners:
        parts.append(BRepPrimAPI_MakeSphere(gp_Pnt(*fr.world(np.array(cnr))), r).Shape())
    base = parts[0]
    for p in parts[1:]:
        base = BRepAlgoAPI_Fuse(base, p).Shape()
    yield PrimSet([(sdfeval.T_BOX, fr.xf(), (*(ih + r), r), None, 0)]), base, "roundbox"


def _pieces(a, b, ctx: Ctx) -> list | None:
    """Solids of a - b above a volume floor (None if the boolean fails)."""
    cut = BRepAlgoAPI_Cut(a, b)
    if not cut.IsDone():
        return None
    return [s for s in _solids(cut.Shape()) if _volume(s) > 1e-9 * max(ctx.volume, 1e-9)]


def csg_from_base(ctx: Ctx, base_ps: PrimSet, base, allow_add: bool):
    """base + union prims covering (solid - base) - subtract prims covering (base - solid)."""
    adds = _pieces(ctx.solid, base, ctx)
    if adds is None or (adds and not allow_add):
        ctx.log("  hull does not contain the solid")
        return None
    subs = _pieces(base, ctx.solid, ctx)
    if subs is None:
        return None
    out = PrimSet()
    for op, pieces in ((0, adds), (1, subs)):
        for k, sol in enumerate(pieces):
            ctx.check_time()
            piece = Piece(sol, base)
            cov = cover_piece(ctx, piece, op)
            if cov is None:
                ctx.log(f"  {'add' if op == 0 else 'diff'} piece {k}/{len(pieces)} vol "
                        f"{_volume(sol):.3f} uncovered ({len(piece.faces)} faces, "
                        f"{len(piece.idx)} solid faces)")
                if _volume(sol) < 1e-6 * ctx.volume:
                    continue                  # tolerance sliver: let verification decide
                return None
            out = out + cov
    return base_ps + out.dedup(), len(adds) + len(subs)


# ---------------------------------------------------------------------------------------------
# driver
# ---------------------------------------------------------------------------------------------
def _accept(ctx: Ctx, ps: PrimSet, method: str, notes: str):
    P, S = ps.arrays()
    v = primbuild.verify_exact(ctx.solid, P, S, ctx.tol)
    ctx.log(f"  {method}: {len(P)} prims {len(S)} segs max_err {v['max_err']:.4g} "
            f"sign_bad {v.get('sign_bad')} ok {v['ok']}")
    if v["ok"]:
        return dict(method=method, prims=P, segs=S, verify=v, notes=notes)
    return None


def recognize(shape, tol=0.02, log=None, time_budget=120.0) -> dict | None:
    """Recognize `shape` (a solid, or a compound holding exactly one solid) exactly; see module
    docstring.  Returns None when no recognizer reproduces it within `tol`."""
    sols = _solids(shape)
    if len(sols) != 1:
        return None
    ctx = Ctx(sols[0], tol, log, time.time() + time_budget)
    try:
        for fn in (rec_box, rec_cylinder, rec_revolve, rec_extrude):
            r = fn(ctx)
            if r is not None:
                out = _accept(ctx, r[0], r[1], "")
                if out:
                    return out
        if any(fi.kind == "other" for fi in ctx.infos):
            ctx.log("  freeform faces present - csg skipped")
            return None
        hull_gens = [revolve_hulls(ctx), extrude_hulls(ctx)]
        rev_area = max([a for _, _, a in axis_candidates(ctx.infos, range(len(ctx.infos)),
                                                          ctx.dtol)] or [0.0])
        ext_area = max([a for _, a in dir_candidates(ctx.infos, range(len(ctx.infos)))] or [0.0])
        if ext_area > rev_area:
            hull_gens.reverse()
        hull_gens.insert(0, roundbox_bases(ctx))
        for gen in hull_gens:
            for hull_ps, hull, label in gen:
                ctx.log(f"  base {label}")
                res = csg_from_base(ctx, hull_ps, hull, label == "roundbox")
                if res is None:
                    continue
                ps, npieces = res
                out = _accept(ctx, ps, f"csg:{label}-{len(ps) - len(hull_ps)}",
                              f"{npieces} csg pieces")
                if out:
                    return out
    except Budget:
        ctx.log("  time budget exhausted")
    return None
