"""Exact recognizer for sheet-metal solids (constant-thickness walls: flat panels + bends).

A sheet-metal solid is reproduced as the union of exact pieces:
  * slabs: two parallel, opposite planar faces F, G at plane distance t with material between them
    (t <= tmax = max(6 mm, 3 * 2V/A)). The material is the prism over the common outline F ∩ G (G moved
    onto F's plane, OCC boolean) minus the footprints of parallel faces lying strictly between the
    planes (nested layers with a gap). It becomes one EXTRUDE: profile = that outline in a frame on the
    mid-plane (lines + circular arcs exactly, holes = inner loops), half height t/2.
  * thick slabs: planar faces the thin pairs leave uncovered get the same treatment with their nearest
    opposite partners at any distance (local thick blocks inside a sheet part, plain plates).
  * bends: a concave face (radius r) and a convex coaxial face (radius R, 0 < R-r <= tmax) of the same
    family -- cylinders (flat bends) or tori with equal major radius (rolled corners / bent tubes).
    The common (theta, w) parameter rectangle (w = axial z for cylinders, minor angle for tori) is cut
    at the faces' iso-parameter edges (and around their other edges) into cells; material cells are
    merged into rectangles, each one partial REVOLVE of the profile cell (rectangle [r,R]x[z0,z1] resp.
    annular sector, r > 0) over its angle range (frame: z = axis, x towards the range start, so the
    sweep is theta in [0, s]).
  * skins: a planar face still uncovered gets an EXTRUDE of its own outline inwards by the largest of
    a few depths that stays inside the solid.
Thin edge faces come out as side walls of these pieces. Outline edges that are not lines/arcs
(ellipses where a plate runs into a bend, BSplines) are replaced by a chord or an offset chord that
contains the true edge -- the added sliver must then be material, so the true surface there is still
reproduced exactly by a neighbouring piece. If no such replacement exists the chord is used and the
piece is flagged approximate: approximate pieces only feed the coverage diagnostics and are never part
of an accepted result. Free-form faces are never approximated; a solid that has them is rejected.

No added material: every piece is rebuilt as an OCC solid from its own segment records and must satisfy
vol(piece \\ solid) <= OUT_TOL (point probes with BRepClass3d are only a cheap pre-filter). Profile loops
are made watertight for sdfeval's even-odd test (consecutive records meet in bit-identical points).
Acceptance: every face reproduced within tol on its samples, then primbuild.verify_exact on the whole
solid (n_uv = max(2000, 8 * faces)).

Public API
    recognize_sheet(shape, tol=0.02, log=None, time_budget=600.0) -> dict | None
        {"method": "sheet", "prims": (n,20) float64, "segs": (m,8) float64 (seg indices local),
         "verify": primbuild.verify_exact dict, "notes": str, "thickness": dominant wall thickness}
        None at once if a face is neither plane, cylinder nor torus (no piece can reproduce it;
        BSpline, extrusion, cone, sphere faces), else None if the solid is not sheet metal / a plate
        (2V/A > MAX_2VA or < MIN_PAIRED of the area in pairs) or the exact pieces do not reproduce it
        within tol. Acceptance is never attempted on an analysis cut short by time_budget.
    analyze_sheet(shape, tol=0.02, log=None, time_budget=600.0) -> SheetAnalysis
        all pieces plus per-face coverage (max |sdf| and fraction of samples within tol, for the exact
        pieces and including the approximate ones) -- also for solids that get rejected.
    accept_sheet(shape, analysis, tol=0.02, log=None) -> (result dict | None, reason)
        the acceptance step of recognize_sheet on an existing analysis.
    fast_shape_sdf(prims, segs, p, cutoff=1.0)
        the SPEC union value evaluated per primitive only on points within `cutoff` of the
        primitive's bounding box (a primitive is >= cutoff farther out): identical to
        sdfeval.exact_shape_sdf wherever the true value is < cutoff, otherwise a value >= cutoff
        (union-only shapes). Diagnostics only; acceptance always goes through
        primbuild.verify_exact.
"""
from __future__ import annotations

import math
import time
from dataclasses import dataclass, field

import numpy as np
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Cut
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepBuilderAPI import (BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakeWire,
                                BRepBuilderAPI_Transform)
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.BRepGProp import BRepGProp
from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism, BRepPrimAPI_MakeRevol
from OCP.BRepTools import BRepTools, BRepTools_WireExplorer
from OCP.Bnd import Bnd_Box
from OCP.GC import GC_MakeArcOfCircle
from OCP.GProp import GProp_GProps
from OCP.GeomAbs import GeomAbs_Circle, GeomAbs_Cylinder, GeomAbs_Line, GeomAbs_Plane, GeomAbs_Torus
from OCP.ShapeFix import ShapeFix_Face
from OCP.TopAbs import TopAbs_EDGE, TopAbs_IN, TopAbs_REVERSED, TopAbs_WIRE
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Ax1, gp_Dir, gp_Pnt, gp_Trsf, gp_Vec

import primbuild
import sdfeval
from surfsample import face_area, faces, uv_sample_face

TWO_PI = 2.0 * math.pi
PAR_TOL = 1e-6          # direction mismatch accepted as parallel
AXIS_TOL = 1e-4         # mm, coaxiality / concentricity of revolve pairs
FUZZY = 1e-5            # mm, fuzzy value of the booleans
OUT_TOL = 1e-6          # mm^3, max volume of a piece outside the solid
MAX_2VA = 12.0          # mm, solids with 2V/A above this are not treated as sheet metal
MIN_PAIRED = 0.5        # minimum fraction of the area in slab/bend pairs to attempt verification


# ---------------------------------------------------------------------------------------------
# face analysis
# ---------------------------------------------------------------------------------------------
@dataclass
class FaceInfo:
    idx: int
    face: object
    kind: str                       # "plane" | "cylinder" | "torus" | other GeomAbs name
    area: float
    lo: np.ndarray
    hi: np.ndarray
    surf: object
    n: np.ndarray | None = None     # plane: outward unit normal
    d: float = 0.0                  # plane: n . x = d
    org: np.ndarray | None = None   # plane origin / axis point (cylinder) / centre (torus)
    axis: np.ndarray | None = None  # cylinder / torus axis
    radius: float = 0.0             # cylinder radius / torus minor radius
    major: float = 0.0              # torus major radius
    convex: bool = False            # outward normal points away from the axis / tube centre circle


def _vec(p) -> np.ndarray:
    return np.array([p.X(), p.Y(), p.Z()])


def _bbox(shape):
    b = Bnd_Box()
    BRepBndLib.Add_s(shape, b)
    x0, y0, z0, x1, y1, z1 = b.Get()
    return np.array([x0, y0, z0]), np.array([x1, y1, z1])


def analyze_faces(shape) -> list[FaceInfo]:
    out = []
    for i, f in enumerate(faces(shape)):
        ad = BRepAdaptor_Surface(f)
        t = ad.GetType()
        lo, hi = _bbox(f)
        rev = f.Orientation() == TopAbs_REVERSED
        fi = FaceInfo(i, f, str(t).split("_")[-1], face_area(f), lo, hi, ad)
        if t == GeomAbs_Plane:
            pl = ad.Plane()
            pos = pl.Position()
            fi.kind = "plane"
            fi.n = _vec(pos.Direction()) * (1.0 if pos.Direct() else -1.0) * (-1.0 if rev else 1.0)
            fi.org = _vec(pl.Location())
            fi.d = float(fi.n @ fi.org)
        elif t in (GeomAbs_Cylinder, GeomAbs_Torus):
            g = ad.Cylinder() if t == GeomAbs_Cylinder else ad.Torus()
            pos = g.Position()
            fi.kind = "cylinder" if t == GeomAbs_Cylinder else "torus"
            fi.org, fi.axis = _vec(pos.Location()), _vec(pos.Direction())
            if t == GeomAbs_Cylinder:
                fi.radius = g.Radius()
            else:
                fi.radius, fi.major = g.MinorRadius(), g.MajorRadius()
            # natural normal (D1u x D1v) points away from the axis / centre circle for direct frames
            fi.convex = pos.Direct() != rev
        out.append(fi)
    return out


def _edges(face):
    ex = TopExp_Explorer(face, TopAbs_EDGE)
    while ex.More():
        e = TopoDS.Edge_s(ex.Current())
        ex.Next()
        if not BRep_Tool.Degenerated_s(e):
            yield e


# ---------------------------------------------------------------------------------------------
# planar outlines -> 2D profile segments
# ---------------------------------------------------------------------------------------------
class Frame:
    """Orthonormal frame (rows x, y, z of R) with origin o; local = R (p - o)."""

    def __init__(self, origin, zdir, xdir=None):
        self.M = primbuild.frame_xf(origin, zdir, xdir)
        self.R = self.M[:, :3]
        self.o = np.asarray(origin, float)

    def to2d(self, p) -> np.ndarray:
        return (np.asarray(p, float) - self.o) @ self.R[:2].T

    def to3d(self, q2, z=0.0) -> np.ndarray:
        q2 = np.atleast_2d(q2)
        return self.o + q2[:, :1] * self.R[0] + q2[:, 1:2] * self.R[1] + z * self.R[2]


def _wire_items(wire, face, fr: Frame):
    """Ordered [kind, data, start2d, end2d] records of one wire: "L" line, "A" arc (data = cx, cy,
    r, a0, da), "X" other curve (data = samples (k,2) from start to end)."""
    items = []
    wexp = BRepTools_WireExplorer(wire, face)
    while wexp.More():
        e = wexp.Current()
        wexp.Next()
        if BRep_Tool.Degenerated_s(e):
            continue
        c = BRepAdaptor_Curve(e)
        ua, ub = c.FirstParameter(), c.LastParameter()
        if e.Orientation() == TopAbs_REVERSED:
            ua, ub = ub, ua
        typ = c.GetType()
        pa, pb = fr.to2d(_vec(c.Value(ua))), fr.to2d(_vec(c.Value(ub)))
        if typ == GeomAbs_Line:
            if np.hypot(*(pb - pa)) > 1e-9:
                items.append(["L", None, pa, pb])
            continue
        if typ == GeomAbs_Circle:
            circ = c.Circle()
            cz = float(_vec(circ.Axis().Direction()) @ fr.R[2])
            if abs(abs(cz) - 1.0) <= PAR_TOL:
                ctr = fr.to2d(_vec(circ.Location()))
                r = circ.Radius()
                a0 = math.atan2(pa[1] - ctr[1], pa[0] - ctr[0])
                da = (ub - ua) * (1.0 if cz > 0 else -1.0)
                if abs(da) * r > 1e-9:
                    a1 = a0 + da
                    items.append(["A", (ctr[0], ctr[1], r, a0, da), pa,
                                  np.array([ctr[0] + r * math.cos(a1), ctr[1] + r * math.sin(a1)])])
                continue
        samples = fr.to2d(np.array([_vec(c.Value(u)) for u in np.linspace(ua, ub, 33)]))
        items.append(["X", samples, pa, pb])
    return items


def _seg_ends(s):
    """Start / end point of a segment record exactly as sdfeval evaluates them."""
    if int(s[0]) == sdfeval.SEG_LINE:
        return np.array(s[1:3]), np.array(s[3:5])
    cx, cy, r, a0, da = s[1:6]
    a1 = a0 + da
    return (np.array([cx + r * math.cos(a0), cy + r * math.sin(a0)]),
            np.array([cx + r * math.cos(a1), cy + r * math.sin(a1)]))


def watertight(loop: list) -> list:
    """Make a closed loop of segment records watertight for sdfeval's even-odd test: consecutive
    records must meet in bit-identical points (a y gap of one ulp, e.g. arcs meeting at angle 2pi
    vs 0, miscounts the crossings of rays at exactly that y, which aligned CAD geometry hits). Line
    end points are snapped onto the evaluated arc end points; arc-arc junctions that differ get a
    connecting line."""
    out = [list(s) for s in loop]
    k = 0
    while k < len(out):
        a, b = out[k], out[(k + 1) % len(out)]
        ea, sb = _seg_ends(a)[1], _seg_ends(b)[0]
        if int(a[0]) == sdfeval.SEG_LINE:
            a[3:5] = sb
        elif int(b[0]) == sdfeval.SEG_LINE:
            b[1:3] = ea
        elif not np.array_equal(ea, sb):
            out.insert(k + 1, [sdfeval.SEG_LINE, ea[0], ea[1], sb[0], sb[1], 0.0, 0.0, 0.0])
            k += 1
        k += 1
    return out


def _replacement(kind, samples, p0, p1):
    """Polyline replacing a free-form edge from p0 to p1: "chord", or "box" = the chord offset
    towards the side the curve bulges to, by its maximum deviation (None if the curve is not on one
    side of the chord or overhangs its ends)."""
    if kind == "chord":
        return [p0, p1]
    e = p1 - p0
    L = np.linalg.norm(e)
    if L < 1e-9:
        return None
    nrm = np.array([-e[1], e[0]]) / L
    side, along = (samples - p0) @ nrm, (samples - p0) @ e / L
    if side.min() < -1e-9 and side.max() > 1e-9 or along.min() < -1e-9 or along.max() > L + 1e-9:
        return None
    h = side.min() if abs(side.min()) > abs(side.max()) else side.max()
    return [p0, p0 + h * nrm, p1 + h * nrm, p1]


@dataclass
class Profile:
    segs: list                # segment records
    approx: bool              # a free-form edge was replaced by a chord cutting into the face


def face_profile(face, fr: Frame) -> Profile:
    """Profile of a planar face in frame `fr`. Free-form edges are replaced by a chord, else by an
    offset chord ("box"), whichever contains the true edge (the added sliver must then be material,
    which the exact piece check verifies); if neither does, by the chord anyway and the profile is
    marked approx."""
    loops = []
    wx = TopExp_Explorer(face, TopAbs_WIRE)
    while wx.More():
        items = _wire_items(TopoDS.Wire_s(wx.Current()), face, fr)
        wx.Next()
        if not items:
            continue
        # snap straight end points onto the neighbouring arc end points (exact loop closure)
        k = len(items)
        for i in range(k):
            a, b = items[i], items[(i + 1) % k]
            j = a[3] if a[0] == "A" else (b[2] if b[0] == "A" else a[3])
            if a[0] != "A":
                a[3] = j
            if b[0] != "A":
                b[2] = j
        loops.append(items)
    xs = [it for items in loops for it in items if it[0] == "X"]
    choice = {id(it): "chord" for it in xs}

    def build():
        segs = []
        for items in loops:
            loop = []
            for it in items:
                kind, data, p0, p1 = it
                if kind == "A":
                    loop += primbuild.arc(*data)
                    continue
                poly = [p0, p1] if kind == "L" else _replacement(choice[id(it)], data, p0, p1)
                if poly is None:
                    poly = [p0, p1]
                    choice[id(it)] = "approx"
                for a, b in zip(poly[:-1], poly[1:]):
                    loop += primbuild.line(a[0], a[1], b[0], b[1])
            segs += watertight(loop)
        return segs

    while True:
        segs = build()
        bad = [it for it in xs if choice[id(it)] != "approx"
               and (sdfeval.sdf2d(segs, it[1][1:-1]) > 1e-7).any()]
        if not bad:
            break
        for it in bad:
            choice[id(it)] = "box" if choice[id(it)] == "chord" else "approx"
    return Profile(segs, any(v == "approx" for v in choice.values()))


# ---------------------------------------------------------------------------------------------
# pieces
# ---------------------------------------------------------------------------------------------
@dataclass
class Piece:
    kind: str                 # "slab" | "skin" | "bend"
    faces: tuple              # source face indices
    M: np.ndarray             # 3x4 shape-local -> primitive-local
    segs: list                # profile segment records
    param: float              # EXTRUDE half height / REVOLVE sweep
    thickness: float
    approx: bool = False      # outline uses a chord cutting into the face (diagnostics only)


# ---------------------------------------------------------------------------------------------
# exact material check: the piece rebuilt as an OCC solid from its own records must lie in the solid
# ---------------------------------------------------------------------------------------------
def _profile_face(segs, to3d):
    """OCC planar face of a profile (loops = maximal chains of consecutive segments; the loop with the
    largest area is the outer one). `to3d` maps (k,2) profile points to shape-local 3D points."""
    loops, cur = [], []
    for s in segs:
        a, b = _seg_ends(s)
        if np.linalg.norm(b - a) < 1e-9:
            continue                                  # watertight() connectors
        if cur and np.linalg.norm(a - _seg_ends(cur[-1])[1]) > 1e-7:
            loops.append(cur)
            cur = []
        cur.append(s)
    loops.append(cur)
    wires, areas = [], []
    for lp in loops:
        mw = BRepBuilderAPI_MakeWire()
        poly = []
        for s in lp:
            a, b = _seg_ends(s)
            if int(s[0]) == sdfeval.SEG_LINE:
                pa, pb = to3d(np.array([a, b]))
                e = BRepBuilderAPI_MakeEdge(gp_Pnt(*pa), gp_Pnt(*pb)).Edge()
                poly.append(a)
            else:
                cx, cy, r, a0, da = s[1:6]
                ang = a0 + da * np.array([0.0, 0.5, 1.0])
                q = np.stack([cx + r * np.cos(ang), cy + r * np.sin(ang)], 1)
                p3 = to3d(q)
                arc = GC_MakeArcOfCircle(gp_Pnt(*p3[0]), gp_Pnt(*p3[1]), gp_Pnt(*p3[2])).Value()
                e = BRepBuilderAPI_MakeEdge(arc).Edge()
                poly += [q[0], q[1]]
            mw.Add(e)
        if not mw.IsDone():
            return None
        poly = np.array(poly)
        areas.append(0.5 * abs(np.sum(poly[:, 0] * np.roll(poly[:, 1], -1)
                                      - np.roll(poly[:, 0], -1) * poly[:, 1])))
        wires.append(mw.Wire())
    order = np.argsort(areas)[::-1]
    mf = BRepBuilderAPI_MakeFace(wires[order[0]], True)
    for k in order[1:]:
        mf.Add(wires[k])
    if not mf.IsDone():
        return None
    fix = ShapeFix_Face(mf.Face())
    fix.FixOrientation()
    return fix.Face()


def piece_solid(p: Piece):
    """The piece as an OCC solid in shape-local coordinates (None if it cannot be built)."""
    R, t = p.M[:, :3], p.M[:, 3]

    def local(q):                                    # primitive-local (k,3) -> shape-local
        return (np.asarray(q) - t) @ R

    o, ez = local([[0, 0, 0]])[0], R[2]
    if p.kind == "bend":
        f = _profile_face(p.segs, lambda q: local(np.stack([q[:, 0], 0 * q[:, 0], q[:, 1]], 1)))
        if f is None:
            return None
        return BRepPrimAPI_MakeRevol(f, gp_Ax1(gp_Pnt(*o), gp_Dir(*ez)), p.param).Shape()
    h = p.param
    f = _profile_face(p.segs, lambda q: local(np.stack([q[:, 0], q[:, 1], np.full(len(q), -h)], 1)))
    if f is None:
        return None
    return BRepPrimAPI_MakePrism(f, gp_Vec(*(ez * 2 * h))).Shape()


def _volume(s) -> float:
    g = GProp_GProps()
    BRepGProp.VolumeProperties_s(s, g)
    return abs(g.Mass())


def outside_volume(p: Piece, shape) -> float:
    """Volume of the piece outside the solid (inf if the piece cannot be built or the boolean fails)."""
    try:
        ps = piece_solid(p)
        if ps is None:
            return math.inf
        op = BRepAlgoAPI_Cut(ps, shape)
        op.SetFuzzyValue(FUZZY)
        op.Build()
        return _volume(op.Shape()) if op.IsDone() else math.inf
    except Exception:                    # OCP maps every Standard_Failure subtype to a plain Exception
        return math.inf


class _Material:
    """Material tests against the solid: cheap point probes (BRepClass3d) and the exact check
    vol(piece \\ solid) <= OUT_TOL."""

    def __init__(self, shape):
        self.shape = shape
        self.c = BRepClass3d_SolidClassifier(shape)

    def inside(self, pts) -> bool:
        for p in np.atleast_2d(pts):
            self.c.Perform(gp_Pnt(*map(float, p)), 1e-7)
            if self.c.State() != TopAbs_IN:
                return False
        return True

    def contains(self, piece: Piece) -> bool:
        return outside_volume(piece, self.shape) <= OUT_TOL


def _translated(face, v):
    tr = gp_Trsf()
    tr.SetTranslation(gp_Vec(*map(float, v)))
    return TopoDS.Face_s(BRepBuilderAPI_Transform(face, tr, True).Shape())


def _boolean(op_cls, A, B, v):
    """Faces of the planar boolean A op (B translated by v), or None if the boolean fails."""
    op = op_cls(A, _translated(B, v))
    op.SetFuzzyValue(FUZZY)
    op.Build()
    if not op.IsDone():
        return None
    return [f for f in faces(op.Shape()) if face_area(f) > 1e-6]


def plane_pairs(fis: list[FaceInfo], tmax: float):
    """(F, G, t): opposite parallel planar faces with material between them (0 < t <= tmax) and
    overlapping bounding boxes; each unordered pair once."""
    pl = [f for f in fis if f.kind == "plane"]
    if not pl:
        return []
    N = np.array([f.n for f in pl])
    D = np.array([f.d for f in pl])
    LO = np.array([f.lo for f in pl])
    HI = np.array([f.hi for f in pl])
    out = []
    for i, F in enumerate(pl):
        t = D[i] + D
        ok = (np.linalg.norm(N + F.n, axis=1) < PAR_TOL) & (t > 1e-6) & (t <= tmax)
        ok &= np.all(LO <= HI[i] + tmax, axis=1) & np.all(HI >= LO[i] - tmax, axis=1)
        out += [(F, pl[j], float(t[j])) for j in np.nonzero(ok)[0] if j > i]
    return out


def _prism_piece(kind, C, src, fr: Frame, t, cls, rng, notes):
    """EXTRUDE over planar face C (top face of a prism of height t, frame `fr` on its mid-plane);
    None unless it passes the probe pre-filter and the exact material check."""
    prof = face_profile(C, fr)
    piece = Piece(kind, src, fr.M, prof.segs, 0.5 * t, t, prof.approx)
    if not cls.inside(fr.to3d(fr.to2d(uv_sample_face(C, 2, rng)))) or not cls.contains(piece):
        notes.append(f"{kind} {src}: not inside the solid")
        return None
    return piece


def slab_pieces(F: FaceInfo, G: FaceInfo, t: float, planes: list[FaceInfo], cls: _Material,
                rng, notes: list) -> list[Piece]:
    """EXTRUDE pieces over F ∩ G minus the footprints of parallel planar faces lying strictly
    between the two planes (nested layers: the gap is no material)."""
    region = _boolean(BRepAlgoAPI_Common, F.face, G.face, F.n * t)
    if region is None:
        notes.append(f"slab {F.idx}/{G.idx}: boolean failed")
        return []
    for H in planes:
        if not region:
            break
        if H.idx in (F.idx, G.idx) or abs(abs(H.n @ F.n) - 1) > PAR_TOL:
            continue
        depth = F.d - F.n @ H.org
        if not (1e-6 < depth < t - 1e-6) or np.any(H.lo > F.hi + t) or np.any(H.hi < F.lo - t):
            continue
        cut = []
        for C in region:
            r = _boolean(BRepAlgoAPI_Cut, C, H.face, F.n * depth)
            if r is None:
                notes.append(f"slab {F.idx}/{G.idx}: boolean failed")
                return []
            cut += r
        region = cut
    fr = Frame(F.org - F.n * (0.5 * t), F.n)
    return [p for C in region
            if (p := _prism_piece("slab", C, (F.idx, G.idx), fr, t, cls, rng, notes)) is not None]


def skin_piece(F: FaceInfo, depths, cls: _Material, rng, notes: list) -> Piece | None:
    """Fallback for a planar face without (complete) partner: EXTRUDE of its own outline inwards by
    the first of `depths` for which the prism lies inside the solid."""
    for dep in depths:
        fr = Frame(F.org - F.n * (0.5 * dep), F.n)
        p = _prism_piece("skin", F.face, (F.idx,), fr, dep, cls, rng, [])
        if p is not None:
            return p
    notes.append(f"skin {F.idx}: no depth inside the solid")
    return None


def deep_slab_pieces(F: FaceInfo, planes: list[FaceInfo], tmin: float, cls: _Material, rng,
                     notes: list, max_tries: int = 6) -> list[Piece]:
    """Slabs of F with opposite partners farther than tmin (thick regions), nearest first."""
    cand = sorted((G for G in planes
                   if np.linalg.norm(G.n + F.n) < PAR_TOL and F.d + G.d > tmin
                   and np.all(G.lo <= F.hi + F.d + G.d) and np.all(G.hi >= F.lo - F.d - G.d)),
                  key=lambda G: F.d + G.d)
    out = []
    for G in cand[:max_tries]:
        out += slab_pieces(F, G, F.d + G.d, planes, cls, rng, notes)
    return out


# ---------------------------------------------------------------------------------------------
# revolve pairs (cylinder bends, torus corners)
# ---------------------------------------------------------------------------------------------
class _RevFrame:
    """Common frame of a coaxial pair: origin o on the axis (torus centre), axis az, reference ex.
    Parameters: theta = angle about the axis; w = axial coordinate (cylinder) or minor angle
    (torus, measured at the centre circle of radius `major`)."""

    def __init__(self, A: FaceInfo):
        self.o, self.az, self.major = A.org, A.axis, A.major
        self.torus = A.kind == "torus"
        ex = np.cross(self.az, [1.0, 0, 0] if abs(self.az[0]) < 0.9 else [0, 1.0, 0])
        self.ex = ex / np.linalg.norm(ex)
        self.ey = np.cross(self.az, self.ex)

    def tw(self, p):
        q = np.atleast_2d(p) - self.o
        x, y, z = q @ self.ex, q @ self.ey, q @ self.az
        th = np.arctan2(y, x)
        if not self.torus:
            return th, z
        return th, np.arctan2(z, np.hypot(x, y) - self.major)

    def point(self, th, w, rho):
        """3D points at parameters (th, w) and radius rho (from axis / from centre circle)."""
        th, w, rho = np.broadcast_arrays(th, w, rho)
        if self.torus:
            rr, zz = self.major + rho * np.cos(w), rho * np.sin(w)
        else:
            rr, zz = rho, w
        return (self.o + (rr * np.cos(th))[..., None] * self.ex + (rr * np.sin(th))[..., None] * self.ey
                + zz[..., None] * self.az)

    def profile(self, r0, r1, w0, w1):
        if not self.torus:
            return (primbuild.line(r0, w0, r1, w0) + primbuild.line(r1, w0, r1, w1)
                    + primbuild.line(r1, w1, r0, w1) + primbuild.line(r0, w1, r0, w0))
        R = self.major
        return watertight(
            primbuild.arc(R, 0.0, r1, w0, w1 - w0)
            + primbuild.line(R + r1 * math.cos(w1), r1 * math.sin(w1), R + r0 * math.cos(w1), r0 * math.sin(w1))
            + primbuild.arc(R, 0.0, r0, w1, w0 - w1)
            + primbuild.line(R + r0 * math.cos(w0), r0 * math.sin(w0), R + r1 * math.cos(w0), r1 * math.sin(w0)))


def _unwrap(a, lo):
    """Angle(s) a shifted into [lo, lo + 2pi)."""
    return lo + np.mod(np.asarray(a) - lo, TWO_PI)


def _param_box(fi: FaceInfo, rf: _RevFrame):
    """(th0, sth, w0, w1) of a face: angle interval [th0, th0+sth] and w interval in frame rf."""
    u0, u1, v0, v1 = BRepTools.UVBounds_s(fi.face)
    um, vm = 0.5 * (u0 + u1), 0.5 * (v0 + v1)

    def tw(u, v):
        th, w = rf.tw(_vec(fi.surf.Value(u, v)))
        return float(th[0]), float(w[0])

    def interval(f, a, b, angular):
        """[x0, x0 + (b-a)] in frame parameters for surface parameter range [a, b]."""
        x0 = f(a)
        step = f(a + min(1e-3, 0.5 * (b - a))) - x0
        if angular:
            step = math.remainder(step, TWO_PI)
        return (x0 - (b - a), b - a) if step < 0 else (x0, b - a)

    th0, sth = interval(lambda u: tw(u, vm)[0], u0, u1, True)
    w0, sw = interval(lambda v: tw(um, v)[1], v0, v1, rf.torus)
    return th0, sth, w0, w0 + sw


def _overlap(a0, s0, b0, s1):
    """Intersection of angular intervals [a0,a0+s0] and [b0,b0+s1] -> (lo, s) or None."""
    if s0 >= TWO_PI - 1e-9 and s1 >= TWO_PI - 1e-9:
        return a0, TWO_PI
    best = None
    for k in (-2, -1, 0, 1, 2):
        b = b0 + k * TWO_PI
        lo, hi = max(a0, b), min(a0 + s0, b + s1)
        if hi - lo > 1e-9 and (best is None or hi - lo > best[1]):
            best = (lo, hi - lo)
    return best


def _coaxial(A: FaceInfo, B: FaceInfo) -> bool:
    if A.kind != B.kind or abs(abs(A.axis @ B.axis) - 1) > PAR_TOL:
        return False
    w = B.org - A.org
    if A.kind == "torus":
        return np.linalg.norm(w) <= AXIS_TOL and abs(A.major - B.major) <= AXIS_TOL
    return np.linalg.norm(w - (w @ A.axis) * A.axis) <= AXIS_TOL


def _cuts(fi: FaceInfo, rf: _RevFrame, th_lo, w_lo):
    """Iso-parameter cut values (theta list, w list) of a face's edges, plus (theta, w) boxes of its
    other (free-form / oblique) edges."""
    ths, ws, boxes = [], [], []
    for e in _edges(fi.face):
        c = BRepAdaptor_Curve(e)
        pts = np.array([_vec(c.Value(u)) for u in np.linspace(c.FirstParameter(), c.LastParameter(), 33)])
        th, w = rf.tw(pts)
        th = _unwrap(th, th_lo)
        if rf.torus:
            w = _unwrap(w, w_lo)
        if np.ptp(th) < 1e-9:
            ths.append(float(th[0]))
        elif np.ptp(w) < 1e-9:
            ws.append(float(w[0]))
        else:
            pt, pw = 0.02 * np.ptp(th) + 1e-6, 0.02 * np.ptp(w) + 1e-6
            boxes.append((th.min() - pt, th.max() + pt, w.min() - pw, w.max() + pw))
    return ths, ws, boxes


def _rectangles(ok):
    """Greedy decomposition of a boolean cell grid ok[i (theta), j (w)] into index rectangles."""
    ok = ok.copy()
    out = []
    ni, nj = ok.shape
    for j in range(nj):
        for i in range(ni):
            if not ok[i, j]:
                continue
            i1 = i
            while i1 + 1 < ni and ok[i1 + 1, j]:
                i1 += 1
            j1 = j
            while j1 + 1 < nj and ok[i:i1 + 1, j1 + 1].all():
                j1 += 1
            ok[i:i1 + 1, j:j1 + 1] = False
            out.append((i, i1 + 1, j, j1 + 1))
    return out


def revolve_pieces(fis: list[FaceInfo], tmax: float, cls: _Material, notes: list,
                   deadline: float = math.inf, max_cells: int = 400) -> list[Piece]:
    """Partial REVOLVE pieces for coaxial concave/convex cylinder or torus face pairs (stops at the
    time.time() `deadline`)."""
    rev = [f for f in fis if f.kind in ("cylinder", "torus")]
    out = []
    for A in rev:
        if A.convex:
            continue                                   # A = concave (inner) face
        if time.time() > deadline:
            notes.append("time budget exceeded")
            break
        for B in rev:
            if not B.convex or not (0 < B.radius - A.radius <= tmax) or not _coaxial(A, B):
                continue
            if np.any(A.lo > B.hi + tmax) or np.any(B.lo > A.hi + tmax):
                continue
            rf = _RevFrame(A)
            a0, sa, aw0, aw1 = _param_box(A, rf)
            b0, sb, bw0, bw1 = _param_box(B, rf)
            ov = _overlap(a0, sa, b0, sb)
            if rf.torus:
                wov = _overlap(aw0, aw1 - aw0, bw0, bw1 - bw0)
                if wov is None or A.major - B.radius <= 1e-6 or wov[1] > math.pi:
                    continue
                w0, w1 = wov[0], wov[0] + wov[1]
            else:
                w0, w1 = max(aw0, bw0), min(aw1, bw1)
            if ov is None or w1 - w0 < 1e-6:
                continue
            lo, s = ov
            if any(C.idx not in (A.idx, B.idx) and A.radius + 1e-6 < C.radius < B.radius - 1e-6
                   and _coaxial(A, C) and _overlap(lo, s, *_param_box(C, rf)[:2]) is not None
                   for C in rev):
                notes.append(f"bend {A.idx}/{B.idx}: gap face between")
                continue
            ths, ws, boxes = [lo, lo + s], [w0, w1], []
            for X in (A, B):
                t_, w_, b_ = _cuts(X, rf, lo, w0)
                ths += t_
                ws += w_
                boxes += b_
            for b in boxes:
                ths += [b[0], b[1]]
                ws += [b[2], b[3]]
            TH = np.unique(np.clip(ths, lo, lo + s))
            W = np.unique(np.clip(ws, w0, w1))
            TH = TH[np.concatenate([[True], np.diff(TH) > 1e-9])]
            W = W[np.concatenate([[True], np.diff(W) > 1e-9])]
            if (len(TH) - 1) * (len(W) - 1) > max_cells:
                notes.append(f"bend {A.idx}/{B.idx}: too many cells")
                continue
            ok = np.zeros((len(TH) - 1, len(W) - 1), bool)
            rm = 0.5 * (A.radius + B.radius)
            for i in range(len(TH) - 1):
                for j in range(len(W) - 1):
                    f = np.array([0.3, 0.7])
                    tt, ww = np.meshgrid(TH[i] + (TH[i + 1] - TH[i]) * f, W[j] + (W[j + 1] - W[j]) * f)
                    ok[i, j] = cls.inside(rf.point(tt.ravel(), ww.ravel(), rm))

            def piece(i0, i1, j0, j1):
                xdir = math.cos(TH[i0]) * rf.ex + math.sin(TH[i0]) * rf.ey
                return Piece("bend", (A.idx, B.idx), primbuild.frame_xf(rf.o, rf.az, xdir),
                             rf.profile(A.radius, B.radius, W[j0], W[j1]), TH[i1] - TH[i0],
                             B.radius - A.radius)

            # merged rectangles must pass the exact check; a failing one is retried cell by cell
            good = np.zeros_like(ok)
            for i0, i1, j0, j1 in _rectangles(ok):
                if cls.contains(piece(i0, i1, j0, j1)):
                    good[i0:i1, j0:j1] = True
                    continue
                for i in range(i0, i1):
                    for j in range(j0, j1):
                        good[i, j] = (i1 - i0) * (j1 - j0) > 1 and cls.contains(piece(i, i + 1, j, j + 1))
            if not good.all():
                notes.append(f"bend {A.idx}/{B.idx}: {int((~good).sum())}/{good.size} cells not material")
            out += [piece(*r) for r in _rectangles(good)]
    return out


# ---------------------------------------------------------------------------------------------
# assembling + fast evaluation
# ---------------------------------------------------------------------------------------------
def build_arrays(pieces: list[Piece]):
    sb = primbuild.ShapeBuilder()
    for p in pieces:
        if p.kind in ("slab", "skin"):
            sb.extrude(p.M, p.segs, p.param)
        else:
            sb.revolve(p.M, p.segs, p.param)
    return sb.arrays()


def prim_aabbs(prims, segs):
    """Conservative shape-local AABBs (lo, hi) of EXTRUDE / REVOLVE primitives."""
    lo = np.empty((len(prims), 3))
    hi = np.empty((len(prims), 3))
    for k, pr in enumerate(prims):
        ps = sdfeval._seg_slice(pr, segs)
        L, A = ps[ps[:, 0] == 0], ps[ps[:, 0] == 1]
        xs = np.concatenate([L[:, 1], L[:, 3], A[:, 1] - A[:, 3], A[:, 1] + A[:, 3]])
        ys = np.concatenate([L[:, 2], L[:, 4], A[:, 2] - A[:, 3], A[:, 2] + A[:, 3]])
        if int(round(pr[12])) == sdfeval.T_EXTRUDE:
            bl = np.array([xs.min(), ys.min(), -pr[15]])
            bh = np.array([xs.max(), ys.max(), pr[15]])
        else:
            rm = np.abs(xs).max()
            bl = np.array([-rm, -rm, ys.min()])
            bh = np.array([rm, rm, ys.max()])
        M = pr[:12].reshape(3, 4)
        corners = np.array([[(bl, bh)[i & 1][0], (bl, bh)[(i >> 1) & 1][1], (bl, bh)[(i >> 2) & 1][2]]
                            for i in range(8)])
        w = (corners - M[:, 3]) @ M[:, :3]           # primitive-local -> shape-local
        lo[k], hi[k] = w.min(0), w.max(0)
    return lo, hi


def fast_shape_sdf(prims, segs, p, cutoff=1.0, aabbs=None):
    """SPEC union value, evaluated per primitive only near its AABB (see module docstring)."""
    p = np.asarray(p, float).reshape(-1, 3)
    lo, hi = prim_aabbs(prims, segs) if aabbs is None else aabbs
    d = np.full(len(p), np.inf)
    for k, pr in enumerate(prims):
        m = np.all((p >= lo[k] - cutoff) & (p <= hi[k] + cutoff), axis=1)
        if m.any():
            d[m] = np.minimum(d[m], sdfeval.prim_sdf(pr, segs, p[m]))
    return np.where(np.isinf(d), cutoff, d)


# ---------------------------------------------------------------------------------------------
# driver
# ---------------------------------------------------------------------------------------------
@dataclass
class Coverage:
    """Per-face reproduction error of a set of pieces on random samples of each face."""
    err: dict = field(default_factory=dict)       # face idx -> max |sdf| over its samples
    frac: dict = field(default_factory=dict)      # face idx -> fraction of samples within tol

    def area_fraction(self, fis) -> float:
        tot = sum(f.area for f in fis)
        return sum(f.area * self.frac.get(f.idx, 0.0) for f in fis) / max(tot, 1e-300)


@dataclass
class SheetAnalysis:
    pieces: list                  # all pieces (exact + approx)
    prims: np.ndarray             # exact pieces only
    segs: np.ndarray
    thickness: float              # dominant (area-weighted) wall thickness of the slabs
    thick2va: float               # 2 V / A of the solid
    faces: list                   # FaceInfo per face
    paired_area: float = 0.0      # area of faces with a slab / bend partner
    exact: Coverage = field(default_factory=Coverage)    # coverage by the exact pieces
    approx: Coverage = field(default_factory=Coverage)   # coverage incl. approx pieces
    notes: list = field(default_factory=list)
    seconds: float = 0.0

    @property
    def area(self) -> float:
        return sum(f.area for f in self.faces)

    def uncovered(self, tol=0.02) -> list:
        """FaceInfo of faces with samples farther than tol from the union of the exact pieces."""
        return [f for f in self.faces if self.exact.err.get(f.idx, math.inf) > tol]


def _thick2va(shape, area) -> float:
    g = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, g)
    return 2.0 * abs(g.Mass()) / max(area, 1e-12)


def _face_samples(f: FaceInfo, n: int, rng) -> np.ndarray:
    """n random points on the face plus 3 points on each of its edges."""
    pts = [uv_sample_face(f.face, n, rng)]
    for e in _edges(f.face):
        c = BRepAdaptor_Curve(e)
        u0, u1 = c.FirstParameter(), c.LastParameter()
        pts.append(np.array([_vec(c.Value(u0 + (u1 - u0) * a)) for a in (0.2, 0.5, 0.8)]))
    return np.concatenate(pts)


def _coverage(fis, samples, pieces, tol) -> Coverage:
    cov = Coverage()
    P, S = build_arrays(pieces)
    if not len(P):
        return cov
    aabbs = prim_aabbs(P, S)
    for f in fis:
        pts = samples[f.idx]
        if len(pts):
            d = np.abs(fast_shape_sdf(P, S, pts, 1.0, aabbs))
            cov.err[f.idx], cov.frac[f.idx] = float(d.max()), float(np.mean(d <= tol))
    return cov


def analyze_sheet(shape, tol=0.02, log=None, time_budget=600.0) -> SheetAnalysis:
    t0 = time.time()
    say = log or (lambda *_: None)
    fis = analyze_faces(shape)
    t2va = _thick2va(shape, sum(f.area for f in fis))
    tmax = max(6.0, 3.0 * t2va)
    rng = np.random.default_rng(0)
    notes: list = []
    cls = _Material(shape)
    planes = [f for f in fis if f.kind == "plane"]
    pairs = plane_pairs(fis, tmax)
    pieces: list[Piece] = []
    for F, G, t in pairs:
        if time.time() - t0 > time_budget:
            notes.append("time budget exceeded")
            break
        pieces += slab_pieces(F, G, t, planes, cls, rng, notes)
    if time.time() - t0 <= time_budget:
        pieces += revolve_pieces(fis, tmax, cls, notes, deadline=t0 + time_budget)
    wt: dict = {}
    for p in pieces:
        if p.kind == "slab":
            wt[round(p.thickness, 3)] = wt.get(round(p.thickness, 3), 0.0) + fis[p.faces[0]].area
    t_dom = max(wt, key=wt.get) if wt else 0.0
    used = {i for p in pieces for i in p.faces}
    paired = sum(f.area for f in fis if f.idx in used)
    samples = {f.idx: _face_samples(f, int(min(60, max(6, f.area / 50.0))), rng) for f in fis}

    def uncovered_planes():
        cov = _coverage(fis, samples, [p for p in pieces if not p.approx], tol)
        return [f for f in planes if cov.err.get(f.idx, math.inf) > tol]

    # planar faces the thin pairs leave (partly) uncovered: thick slabs, then skins
    for f in uncovered_planes():
        if time.time() - t0 <= time_budget:
            pieces += deep_slab_pieces(f, planes, tmax, cls, rng, notes)
    dep = max(t_dom, min(t2va, tmax))
    for f in uncovered_planes():
        if time.time() - t0 <= time_budget:
            p = skin_piece(f, (0.5 * dep, 0.1 * dep, 0.01 * dep), cls, rng, notes)
            if p is not None:
                pieces.append(p)
    exact = [p for p in pieces if not p.approx]
    P, S = build_arrays(exact)
    an = SheetAnalysis(pieces, P, S, t_dom, t2va, fis, paired, notes=notes)
    an.exact = _coverage(fis, samples, exact, tol)
    an.approx = _coverage(fis, samples, pieces, tol) if len(exact) < len(pieces) else an.exact
    an.seconds = time.time() - t0
    if an.seconds > time_budget and "time budget exceeded" not in notes:
        notes.append("time budget exceeded")
    cnt = {k: sum(p.kind == k for p in pieces) for k in ("slab", "bend", "skin")}
    say(f"  {len(fis)} faces, 2V/A={t2va:.2f}, t={t_dom}: {cnt['slab']} slabs, {cnt['bend']} revolves, "
        f"{cnt['skin']} skins ({len(pieces) - len(exact)} approx), {len(P)} prims, {len(S)} segs; "
        f"area reproduced {an.exact.area_fraction(fis):.2%} exact, "
        f"{an.approx.area_fraction(fis):.2%} incl. approx; {an.seconds:.1f}s")
    return an


def accept_sheet(shape, an: SheetAnalysis, tol=0.02, log=None):
    """Final acceptance of an analysis: the recognize_sheet result dict, or (None, reason)."""
    say = log or (lambda *_: None)
    if "time budget exceeded" in an.notes:
        return None, "time budget exceeded"
    if an.thick2va > MAX_2VA or not len(an.prims) or an.paired_area < MIN_PAIRED * an.area:
        return None, f"not sheet metal (2V/A={an.thick2va:.2f}, paired {an.paired_area / an.area:.0%})"
    unc = an.uncovered(tol)
    if unc:
        kinds: dict = {}
        for f in unc:
            kinds[f.kind] = kinds.get(f.kind, 0) + 1
        return None, (f"{len(unc)} faces not reproduced ({sum(f.area for f in unc):.1f} mm2: "
                      + ", ".join(f"{n} {k}" for k, n in sorted(kinds.items())) + ")")
    t0 = time.time()
    ver = primbuild.verify_exact(shape, an.prims, an.segs, tol, n_uv=max(2000, 8 * len(an.faces)))
    say(f"  verify: max_err={ver['max_err']:.2e} sign_bad={ver.get('sign_bad')} ok={ver['ok']} "
        f"({time.time() - t0:.1f}s)")
    if not ver["ok"]:
        return None, f"verify_exact failed (max_err={ver['max_err']:.3g}, sign_bad={ver.get('sign_bad')})"
    cnt = {k: sum(p.kind == k for p in an.pieces) for k in ("slab", "bend", "skin")}
    return {"method": "sheet", "prims": an.prims, "segs": an.segs, "verify": ver,
            "notes": f"{cnt['slab']} slabs, {cnt['bend']} revolves, {cnt['skin']} skins; "
                     f"t={an.thickness} mm",
            "thickness": an.thickness}, "ok"


def unsupported_faces(shape) -> dict:
    """{kind: count} of faces no piece can reproduce (anything but plane / cylinder / torus)."""
    out: dict = {}
    for f in faces(shape):
        t = BRepAdaptor_Surface(f).GetType()
        if t not in (GeomAbs_Plane, GeomAbs_Cylinder, GeomAbs_Torus):
            k = str(t).split("_")[-1]
            out[k] = out.get(k, 0) + 1
    return out


def recognize_sheet(shape, tol=0.02, log=None, time_budget=600.0):
    say = log or (lambda *_: None)
    bad = unsupported_faces(shape)
    if bad:
        say("  rejected: faces no exact piece reproduces: " + ", ".join(f"{n} {k}" for k, n in sorted(bad.items())))
        return None
    res, why = accept_sheet(shape, analyze_sheet(shape, tol, log, time_budget), tol, log)
    if res is None:
        say(f"  rejected: {why}")
    return res
