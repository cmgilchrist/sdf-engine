"""2D profile machinery for the exact-shape recognizer (recognize.py).

A *profile* is a set of closed loops of LINE / ARC segments in a 2D frame (EXTRUDE: local xy of a
plane perpendicular to the extrusion axis; REVOLVE: (r, z) half-plane through the axis).  Profiles
are obtained by sectioning a B-rep solid with a planar face (BRepAlgoAPI_Section) and converting the
section edges to 2D segments that remember the solid face they came from (`Seg.face`).

Main pieces:
  Frame                       orthonormal frame (origin + x, y, z rows) <-> primbuild.frame_xf
  face_info(face)             analytic surface description used for axis / compatibility tests
  revolve_compatible / extrude_role   face classification w.r.t. an axis / extrusion direction
  section_segments(...)       planar section -> list[Seg] (line / arc / other) with ancestor faces;
                              numerically computed curves that are exactly straight / circular are
                              converted back to lines / arcs, anything else stays 'other'
  chain_segments, merge_chain order segments into chains (closed loops or open chains)
  extend_chain                extend open chain ends along their tangent to a bounding box
  close_chains                close extended chains along the box boundary (axis portions of
                              revolve profiles are flagged and become r<0 detours), choosing the
                              closure that contains given interior points
  loops_to_records            ordered loops -> segment records (primbuild.line / primbuild.arc)
  loop_face                   ordered loop -> planar OCC face (used to build hull solids)

Conventions: all distances in mm; `Seg` endpoints are 2D numpy arrays; arcs are stored as
centre/radius/start angle/signed sweep and converted to y-monotone records only at the end.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field, replace

import numpy as np
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Section
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakeWire
from OCP.GC import GC_MakeArcOfCircle
from OCP.GeomAbs import (
    GeomAbs_Circle,
    GeomAbs_Cone,
    GeomAbs_Cylinder,
    GeomAbs_Line,
    GeomAbs_Plane,
    GeomAbs_Sphere,
    GeomAbs_SurfaceOfExtrusion,
    GeomAbs_SurfaceOfRevolution,
    GeomAbs_Torus,
)
from OCP.gp import gp_Ax3, gp_Dir, gp_Pln, gp_Pnt
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE
from OCP.TopExp import TopExp, TopExp_Explorer
from OCP.TopoDS import TopoDS, TopoDS_Shape
from OCP.TopTools import TopTools_IndexedMapOfShape

import primbuild

TWO_PI = 2.0 * math.pi
ANG_TOL = 1e-6          # |sin| tolerance for parallel / perpendicular directions
PT_TOL = 2e-4           # endpoint matching tolerance (mm) when chaining section edges


# ---------------------------------------------------------------------------------------------
# small vector helpers
# ---------------------------------------------------------------------------------------------
def vec(g) -> np.ndarray:
    return np.array([g.X(), g.Y(), g.Z()], dtype=np.float64)


def unit(v) -> np.ndarray:
    v = np.asarray(v, dtype=np.float64)
    return v / np.linalg.norm(v)


def perp_basis(z) -> tuple[np.ndarray, np.ndarray]:
    """Two unit vectors completing z to a right-handed frame (deterministic)."""
    z = unit(z)
    a = np.array([1.0, 0, 0]) if abs(z[0]) < 0.9 else np.array([0, 1.0, 0])
    x = unit(a - z * np.dot(a, z))
    return x, np.cross(z, x)


@dataclass
class Frame:
    """Orthonormal frame; local coordinates q = R (p - o) with rows x, y, z."""
    o: np.ndarray
    x: np.ndarray
    y: np.ndarray
    z: np.ndarray

    @classmethod
    def from_axis(cls, origin, zdir, angle=0.0) -> "Frame":
        x0, y0 = perp_basis(zdir)
        c, s = math.cos(angle), math.sin(angle)
        x = c * x0 + s * y0
        z = unit(zdir)
        return cls(np.asarray(origin, float), x, np.cross(z, x), z)

    def rotated(self, angle) -> "Frame":
        c, s = math.cos(angle), math.sin(angle)
        x = c * self.x + s * self.y
        return Frame(self.o, x, np.cross(self.z, x), self.z)

    def shifted(self, dz) -> "Frame":
        return Frame(self.o + dz * self.z, self.x, self.y, self.z)

    def local(self, p) -> np.ndarray:
        R = np.stack([self.x, self.y, self.z])
        return (np.asarray(p, float) - self.o) @ R.T

    def world(self, q) -> np.ndarray:
        q = np.asarray(q, float)
        return self.o + q[..., :1] * self.x + q[..., 1:2] * self.y + q[..., 2:3] * self.z

    def xf(self) -> np.ndarray:
        return primbuild.frame_xf(self.o, self.z, self.x)


# ---------------------------------------------------------------------------------------------
# topology helpers
# ---------------------------------------------------------------------------------------------
def face_map(shape) -> TopTools_IndexedMapOfShape:
    m = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape, TopAbs_FACE, m)
    return m


def shape_points(shape, per_edge=8) -> np.ndarray:
    """Sample points on all edges of a shape (vertices included) - cheap extent estimate."""
    pts = []
    e = TopExp_Explorer(shape, TopAbs_EDGE)
    while e.More():
        ed = TopoDS.Edge_s(e.Current())
        if not BRep_Tool.Degenerated_s(ed):
            c = BRepAdaptor_Curve(ed)
            a, b = c.FirstParameter(), c.LastParameter()
            for t in np.linspace(a, b, per_edge + 1):
                pts.append(vec(c.Value(t)))
        e.Next()
    return np.asarray(pts, float).reshape(-1, 3)


@dataclass
class FaceInfo:
    """Analytic description of a face's surface (shape-local coordinates)."""
    kind: str                     # plane cyl cone sphere torus rev ext other
    origin: np.ndarray = None     # axis / plane location, sphere centre
    dir: np.ndarray = None        # plane normal / axis direction / extrusion direction
    radius: float = 0.0
    area: float = 0.0


def face_info(face) -> FaceInfo:
    from surfsample import face_area
    a = BRepAdaptor_Surface(face)
    t = a.GetType()
    A = face_area(face)
    if t == GeomAbs_Plane:
        ax = a.Plane().Axis()
        return FaceInfo("plane", vec(ax.Location()), vec(ax.Direction()), 0.0, A)
    if t == GeomAbs_Cylinder:
        g = a.Cylinder()
        return FaceInfo("cyl", vec(g.Axis().Location()), vec(g.Axis().Direction()), g.Radius(), A)
    if t == GeomAbs_Cone:
        g = a.Cone()
        return FaceInfo("cone", vec(g.Axis().Location()), vec(g.Axis().Direction()),
                        g.RefRadius(), A)
    if t == GeomAbs_Sphere:
        g = a.Sphere()
        return FaceInfo("sphere", vec(g.Location()), None, g.Radius(), A)
    if t == GeomAbs_Torus:
        g = a.Torus()
        return FaceInfo("torus", vec(g.Axis().Location()), vec(g.Axis().Direction()),
                        g.MajorRadius(), A)
    if t == GeomAbs_SurfaceOfRevolution:
        ax = a.AxeOfRevolution()
        return FaceInfo("rev", vec(ax.Location()), vec(ax.Direction()), 0.0, A)
    if t == GeomAbs_SurfaceOfExtrusion:
        return FaceInfo("ext", None, vec(a.Direction()), 0.0, A)
    return _canonical_info(face, A)


def _canonical_info(face, area, tol=1e-7) -> FaceInfo:
    """Freeform faces that are exactly (within tol) planes / cylinders / cones / spheres."""
    from OCP.gp import gp_Cone, gp_Cylinder, gp_Sphere
    from OCP.ShapeAnalysis import ShapeAnalysis_CanonicalRecognition
    cr = ShapeAnalysis_CanonicalRecognition(face)
    pl, cy, co, sp = gp_Pln(), gp_Cylinder(), gp_Cone(), gp_Sphere()
    if cr.IsPlane(tol, pl):
        ax = pl.Axis()
        return FaceInfo("plane", vec(ax.Location()), vec(ax.Direction()), 0.0, area)
    if cr.IsCylinder(tol, cy):
        ax = cy.Axis()
        return FaceInfo("cyl", vec(ax.Location()), vec(ax.Direction()), cy.Radius(), area)
    if cr.IsCone(tol, co):
        ax = co.Axis()
        return FaceInfo("cone", vec(ax.Location()), vec(ax.Direction()), co.RefRadius(), area)
    if cr.IsSphere(tol, sp):
        return FaceInfo("sphere", vec(sp.Location()), None, sp.Radius(), area)
    return FaceInfo("other", area=area)


def _cos(a, b) -> float:
    ax, ay, az = a
    bx, by, bz = b
    return (ax * bx + ay * by + az * bz) / math.sqrt((ax * ax + ay * ay + az * az)
                                                       * (bx * bx + by * by + bz * bz))


def parallel(a, b, tol=ANG_TOL) -> bool:
    """|sin(angle)| < tol."""
    c = _cos(a, b)
    return 1.0 - c * c < tol * tol


def perpendicular(a, b, tol=ANG_TOL) -> bool:
    """|cos(angle)| < tol."""
    return abs(_cos(a, b)) < tol


def point_on_line(p, o, d, tol) -> bool:
    v = np.asarray(p, float) - o
    return np.linalg.norm(v - np.dot(v, d) * d) < tol


def revolve_compatible(fi: FaceInfo, o, d, tol) -> bool:
    """True if the surface is a surface of revolution about the axis (o, d)."""
    if fi.kind == "plane":
        return parallel(fi.dir, d)
    if fi.kind in ("cyl", "cone", "torus", "rev"):
        return parallel(fi.dir, d) and point_on_line(fi.origin, o, d, tol)
    if fi.kind == "sphere":
        return point_on_line(fi.origin, o, d, tol)
    return False


def extrude_role(fi: FaceInfo, d) -> str | None:
    """'wall' (contains direction d), 'cap' (plane perpendicular to d) or None."""
    if fi.kind == "plane":
        if parallel(fi.dir, d):
            return "cap"
        if perpendicular(fi.dir, d):
            return "wall"
        return None
    if fi.kind in ("cyl", "ext") and parallel(fi.dir, d):
        return "wall"
    return None


# ---------------------------------------------------------------------------------------------
# 2D segments
# ---------------------------------------------------------------------------------------------
@dataclass
class Seg:
    kind: str                      # 'line' | 'arc' | 'other' (other = sampled polyline)
    p0: np.ndarray
    p1: np.ndarray
    c: np.ndarray | None = None
    r: float = 0.0
    a0: float = 0.0
    da: float = 0.0
    poly: np.ndarray | None = None
    face: int = 0                  # ancestor face index (1-based in the face map), 0 = unknown
    axis: bool = False             # segment lying on the revolve axis (r = 0): emitted as detour
    tags: dict = field(default_factory=dict)

    def rev(self) -> "Seg":
        if self.kind == "arc":
            return replace(self, p0=self.p1, p1=self.p0, a0=self.a0 + self.da, da=-self.da)
        if self.kind == "other":
            return replace(self, p0=self.p1, p1=self.p0, poly=self.poly[::-1])
        return replace(self, p0=self.p1, p1=self.p0)

    def length(self) -> float:
        if self.kind == "arc":
            return abs(self.da) * self.r
        if self.kind == "other":
            return float(np.linalg.norm(np.diff(self.poly, axis=0), axis=1).sum())
        return float(np.linalg.norm(self.p1 - self.p0))

    def tangent(self, at_end: bool) -> np.ndarray:
        """Unit tangent in the direction of travel at the start (False) or end (True)."""
        if self.kind == "line":
            return unit(self.p1 - self.p0)
        if self.kind == "arc":
            a = self.a0 + (self.da if at_end else 0.0)
            t = np.array([-math.sin(a), math.cos(a)]) * (1.0 if self.da > 0 else -1.0)
            return t
        P = self.poly
        return unit(P[-1] - P[-2]) if at_end else unit(P[1] - P[0])

    def polyline(self, n=24) -> np.ndarray:
        if self.kind == "line":
            return np.stack([self.p0, self.p1])
        if self.kind == "arc":
            k = max(2, int(n * abs(self.da) / math.pi) + 2)
            a = self.a0 + self.da * np.linspace(0, 1, k)
            return self.c + self.r * np.stack([np.cos(a), np.sin(a)], 1)
        return self.poly


def line_seg(p0, p1, **kw) -> Seg:
    return Seg("line", np.asarray(p0, float), np.asarray(p1, float), **kw)


def _arc_from_points(c, r, ps, pm, pe, closed) -> tuple[float, float]:
    a_s = math.atan2(ps[1] - c[1], ps[0] - c[0])
    a_m = math.atan2(pm[1] - c[1], pm[0] - c[0])
    a_e = math.atan2(pe[1] - c[1], pe[0] - c[0])
    ccw_m = (a_m - a_s) % TWO_PI
    if closed:
        return a_s, TWO_PI if ccw_m < math.pi else -TWO_PI
    ccw_e = (a_e - a_s) % TWO_PI
    if ccw_m < ccw_e:
        return a_s, ccw_e
    return a_s, ccw_e - TWO_PI


def edge_to_seg(edge, frame: Frame, plane_axes=(0, 1)) -> Seg:
    """Convert a planar section edge to a 2D Seg in the frame coordinates (plane_axes picks the two
    local coordinates spanning the section plane)."""
    i, j = plane_axes
    c = BRepAdaptor_Curve(edge)
    a, b = c.FirstParameter(), c.LastParameter()

    def to2(p3):
        q = frame.local(vec(p3))
        return np.array([q[i], q[j]])

    ps, pe = to2(c.Value(a)), to2(c.Value(b))
    t = c.GetType()
    if t == GeomAbs_Line:
        return Seg("line", ps, pe)
    if t == GeomAbs_Circle:
        circ = c.Circle()
        cc = to2(circ.Location())
        r = circ.Radius()
        pm = to2(c.Value(0.5 * (a + b)))
        closed = np.linalg.norm(ps - pe) < 1e-9 * max(1.0, r) or (b - a) > TWO_PI - 1e-9
        a0, da = _arc_from_points(cc, r, ps, pm, pe, closed)
        if closed:
            pe = ps.copy()
        return Seg("arc", ps, pe, c=cc, r=r, a0=a0, da=da)
    poly = np.array([to2(c.Value(u)) for u in np.linspace(a, b, 33)])
    return _fit_other(ps, pe, poly)


def _fit_other(ps, pe, poly, tol=1e-8) -> Seg:
    """Recognize numerically computed section curves that are exactly straight or circular
    (e.g. a plane through the axis of a shallow cone may come back as a walking line)."""
    L = np.linalg.norm(pe - ps)
    if L > 1e-9:
        t = (pe - ps) / L
        dev = np.abs((poly - ps) @ np.array([-t[1], t[0]]))
        if dev.max() <= tol * max(1.0, L):
            return Seg("line", ps, pe)
    # circle through start, middle, end
    pm = poly[len(poly) // 2]
    A = np.array([pm - ps, pe - pm]) * 2.0
    rhs = np.array([pm @ pm - ps @ ps, pe @ pe - pm @ pm])
    if abs(np.linalg.det(A)) > 1e-12:
        cc = np.linalg.solve(A, rhs)
        r = float(np.linalg.norm(ps - cc))
        if np.abs(np.linalg.norm(poly - cc, axis=1) - r).max() <= tol * max(1.0, r):
            closed = np.linalg.norm(ps - pe) < 1e-9 * max(1.0, r)
            a0, da = _arc_from_points(cc, r, ps, pm, pe, closed)
            return Seg("arc", ps, pe.copy() if not closed else ps.copy(), c=cc, r=r, a0=a0, da=da)
    return Seg("other", ps, pe, poly=poly)


def plane_face(frame: Frame, plane_axes, rect):
    """Rectangular planar face spanned by the frame axes `plane_axes` through frame.o."""
    ax = [frame.x, frame.y, frame.z]
    u, v = ax[plane_axes[0]], ax[plane_axes[1]]
    n = np.cross(u, v)
    pln = gp_Pln(gp_Ax3(gp_Pnt(*frame.o), gp_Dir(*n), gp_Dir(*u)))
    return BRepBuilderAPI_MakeFace(pln, rect[0], rect[1], rect[2], rect[3]).Face()


def section_segments(shape, fmap, frame: Frame, plane_axes, rect) -> list[Seg] | None:
    """Section `shape` with the rectangle `rect`=(u0,u1,v0,v1) of the plane spanned by frame axes
    `plane_axes` (e.g. (0,1) = local xy plane at local z=0; (0,2) = xz half-plane when u0=0).
    Returns 2D segments tagged with their ancestor face index in `fmap` (or None on failure)."""
    pf = plane_face(frame, plane_axes, rect)
    sec = BRepAlgoAPI_Section(shape, pf, False)
    sec.ComputePCurveOn1(False)
    sec.Approximation(False)
    sec.Build()
    if not sec.IsDone():
        return None
    out = []
    e = TopExp_Explorer(sec.Shape(), TopAbs_EDGE)
    while e.More():
        ed = TopoDS.Edge_s(e.Current())
        if not BRep_Tool.Degenerated_s(ed):
            s = edge_to_seg(ed, frame, plane_axes)
            if s.length() > 1e-9:
                f = TopoDS_Shape()
                if sec.HasAncestorFaceOn1(ed, f):
                    s.face = fmap.FindIndex(f)
                out.append(s)
        e.Next()
    return out


# ---------------------------------------------------------------------------------------------
# chaining
# ---------------------------------------------------------------------------------------------
@dataclass
class Chain:
    segs: list
    closed: bool

    @property
    def start(self):
        return self.segs[0].p0

    @property
    def end(self):
        return self.segs[-1].p1

    def rev(self) -> "Chain":
        return Chain([s.rev() for s in reversed(self.segs)], self.closed)


def chain_segments(segs: list[Seg], tol=PT_TOL) -> list[Chain]:
    """Greedy ordering of segments into chains by endpoint matching; shared end points are
    snapped to their midpoint."""
    segs = list(segs)
    used = [False] * len(segs)
    ends = np.array([[*s.p0, *s.p1] for s in segs], float).reshape(-1, 4)

    def find(p):
        """Closest unused segment end within tol: (index, end-matches flag) or (-1, False)."""
        best, bi, flip = tol, -1, False
        for k in range(len(segs)):
            if used[k]:
                continue
            d0 = np.linalg.norm(ends[k, :2] - p)
            d1 = np.linalg.norm(ends[k, 2:] - p)
            if d0 < best:
                best, bi, flip = d0, k, False
            if d1 < best:
                best, bi, flip = d1, k, True
        return bi, flip

    def is_closed(cur):
        return np.linalg.norm(cur[-1].p1 - cur[0].p0) < tol

    chains = []
    for k0 in range(len(segs)):
        if used[k0]:
            continue
        used[k0] = True
        cur = [segs[k0]]
        while not is_closed(cur):                       # grow forward
            k, flip = find(cur[-1].p1)
            if k < 0:
                break
            used[k] = True
            cur.append(segs[k].rev() if flip else segs[k])
        if not is_closed(cur):                           # grow backward
            while True:
                k, flip = find(cur[0].p0)
                if k < 0:
                    break
                used[k] = True
                cur.insert(0, segs[k] if flip else segs[k].rev())
        closed = is_closed(cur)
        pairs = list(zip(cur[:-1], cur[1:])) + ([(cur[-1], cur[0])] if closed else [])
        for sa, sb in pairs:
            m = 0.5 * (sa.p1 + sb.p0)
            sa.p1, sb.p0 = m, m.copy()
        chains.append(Chain(cur, closed))
    return chains


def _merged(p: Seg, s: Seg, tol=1e-6) -> Seg | None:
    """p followed by s as one segment if they are collinear lines of the same face or arcs of the
    same circle turning the same way; else None."""
    if p.axis or s.axis:
        return None
    if p.kind == s.kind == "line" and p.face == s.face:
        d1, d2 = p.p1 - p.p0, s.p1 - s.p0
        cr = abs(d1[0] * d2[1] - d1[1] * d2[0])
        if cr <= tol * np.linalg.norm(d1) * np.linalg.norm(d2) and np.dot(d1, d2) > 0:
            return replace(p, p1=s.p1)
    if (p.kind == s.kind == "arc" and np.linalg.norm(p.c - s.c) < tol and abs(p.r - s.r) < tol
            and p.da * s.da > 0 and abs(p.da) + abs(s.da) <= TWO_PI + 1e-9):
        return replace(p, p1=s.p1, da=p.da + s.da)
    return None


def merge_chain(ch: Chain) -> Chain:
    """Merge consecutive collinear lines and co-circular arcs (section edges split at seams)."""
    out = []
    for s in ch.segs:
        m = _merged(out[-1], s) if out else None
        if m is None:
            out.append(s)
        else:
            out[-1] = m
    if ch.closed and len(out) > 1:                       # wrap-around
        m = _merged(out[-1], out[0])
        if m is not None:
            out[0] = m
            out.pop()
    return Chain(out, ch.closed)


# ---------------------------------------------------------------------------------------------
# parity / distance on raw segments (classification helper)
# ---------------------------------------------------------------------------------------------
def segs_sdf(segs: list[Seg], q) -> np.ndarray:
    """Even-odd signed distance of points q to a set of Segs (lines/arcs exact; 'other' and axis
    segments as polylines; axis segments are kept straight - they never change parity for r>0)."""
    import sdfeval
    recs = []
    for s in segs:
        if s.kind == "arc":
            recs.extend(primbuild.arc(s.c[0], s.c[1], s.r, s.a0, s.da))
        else:
            P = s.polyline()
            for a, b in zip(P[:-1], P[1:]):
                recs.extend(primbuild.line(a[0], a[1], b[0], b[1]))
    if not recs:
        return np.full(len(q), np.inf)
    return sdfeval.sdf2d(np.asarray(recs, float), q)


def interior_samples(segs: list[Seg], n=64, seed=0, margin_frac=0.02) -> np.ndarray:
    """Up to n points strictly inside the even-odd region of `segs` (away from the boundary)."""
    P = np.concatenate([s.polyline() for s in segs])
    lo, hi = P.min(0), P.max(0)
    size = float(np.max(hi - lo))
    if size <= 0:
        return np.zeros((0, 2))
    rng = np.random.default_rng(seed)
    out = []
    for _ in range(6):
        Q = lo + (hi - lo) * rng.random((max(400, 8 * n), 2))
        d = segs_sdf(segs, Q)
        out.append(Q[d < -margin_frac * min(size, 1.0) * 0.5 - 1e-6])
        if sum(len(o) for o in out) >= n:
            break
    out = np.concatenate(out) if out else np.zeros((0, 2))
    return out[:n]


# ---------------------------------------------------------------------------------------------
# extension + closure of open chains inside a box
# ---------------------------------------------------------------------------------------------
def _ray_box_exit(p, t, box) -> float:
    """Distance along unit direction t from p (inside box) to the box boundary."""
    u0, u1, v0, v1 = box
    L = math.inf
    for k, (lo, hi) in enumerate(((u0, u1), (v0, v1))):
        if t[k] > 1e-12:
            L = min(L, (hi - p[k]) / t[k])
        elif t[k] < -1e-12:
            L = min(L, (lo - p[k]) / t[k])
    return max(L, 0.0)


def _perim(p, box) -> float:
    """Counter-clockwise perimeter parameter of a boundary point (start at (u0, v0))."""
    u0, u1, v0, v1 = box
    W, H = u1 - u0, v1 - v0
    du = [abs(p[1] - v0), abs(p[0] - u1), abs(p[1] - v1), abs(p[0] - u0)]
    k = int(np.argmin(du))
    if k == 0:
        return p[0] - u0
    if k == 1:
        return W + (p[1] - v0)
    if k == 2:
        return W + H + (u1 - p[0])
    return 2 * W + H + (v1 - p[1])


def _perim_point(s, box) -> np.ndarray:
    u0, u1, v0, v1 = box
    W, H = u1 - u0, v1 - v0
    s = s % (2 * (W + H))
    if s <= W:
        return np.array([u0 + s, v0])
    if s <= W + H:
        return np.array([u1, v0 + s - W])
    if s <= 2 * W + H:
        return np.array([u1 - (s - W - H), v1])
    return np.array([u0, v1 - (s - 2 * W - H)])


def _boundary_path(pa, pb, box, axis_left) -> list[Seg]:
    """Counter-clockwise path along the box boundary from pa to pb (both on the boundary)."""
    u0, u1, v0, v1 = box
    W, H = u1 - u0, v1 - v0
    per = 2 * (W + H)
    sa, sb = _perim(pa, box), _perim(pb, box)
    span = (sb - sa) % per
    corners = [W, W + H, 2 * W + H, per]
    pts = [pa]
    for cs in sorted(((c - sa) % per, c) for c in corners):
        if 1e-12 < cs[0] < span - 1e-12:
            pts.append(_perim_point(cs[1], box))
    pts.append(pb)
    out = []
    for a, b in zip(pts[:-1], pts[1:]):
        if np.linalg.norm(b - a) < 1e-12:
            continue
        on_axis = axis_left and abs(a[0] - u0) < 1e-12 and abs(b[0] - u0) < 1e-12
        out.append(line_seg(a, b, axis=on_axis, tags={"closure": True}))
    return out


def segments_cross(A: list[Seg], B: list[Seg], skip_touch=1e-7) -> bool:
    """Proper intersection test between two segment lists (via polylines)."""
    def pl(segs):
        return [P for s in segs for P in zip(s.polyline()[:-1], s.polyline()[1:])]
    for a0, a1 in pl(A):
        for b0, b1 in pl(B):
            d1, d2 = a1 - a0, b1 - b0
            den = d1[0] * d2[1] - d1[1] * d2[0]
            if abs(den) < 1e-15:
                continue
            w = b0 - a0
            t = (w[0] * d2[1] - w[1] * d2[0]) / den
            u = (w[0] * d1[1] - w[1] * d1[0]) / den
            if skip_touch < t < 1 - skip_touch and skip_touch < u < 1 - skip_touch:
                return True
    return False


def extend_chain(ch: Chain, box, axis_left, tol=1e-6) -> Chain:
    """Extend both ends of an open chain along their tangents to the box boundary."""
    segs = list(ch.segs)
    u0 = box[0]
    s, e = segs[0].p0, segs[-1].p1
    if not (axis_left and abs(s[0] - u0) < tol):
        t = -segs[0].tangent(False)
        L = _ray_box_exit(s, t, box)
        if L > tol:
            segs.insert(0, line_seg(s + L * t, s, tags={"ext": True}))
    if not (axis_left and abs(e[0] - u0) < tol):
        t = segs[-1].tangent(True)
        L = _ray_box_exit(e, t, box)
        if L > tol:
            segs.append(line_seg(e, e + L * t, tags={"ext": True}))
    # snap ends onto the boundary
    for p in (segs[0].p0, segs[-1].p1):
        _snap_to_box(p, box)
    return Chain(segs, False)


def _snap_to_box(p, box, tol=1e-6):
    u0, u1, v0, v1 = box
    for k, (lo, hi) in enumerate(((u0, u1), (v0, v1))):
        if abs(p[k] - lo) < tol:
            p[k] = lo
        elif abs(p[k] - hi) < tol:
            p[k] = hi


def close_chains(chains: list[Chain], box, axis_left: bool, inside_pts) -> list[Chain] | None:
    """Close open chains (already extended to the box boundary) along the box boundary.

    End points are sorted counter-clockwise along the boundary; both cyclic pairings of
    neighbouring end points are tried, the one whose even-odd region contains the most
    `inside_pts` wins (None unless it contains a strict majority).  Returns ordered closed loops
    (open chains joined by boundary paths) followed by the already closed chains."""
    closed = [c for c in chains if c.closed]
    opn = [c for c in chains if not c.closed]
    if not opn:
        return closed
    ends = []                                  # (perimeter param, chain idx, is_end)
    for i, c in enumerate(opn):
        ends.append((_perim(c.start, box), i, False))
        ends.append((_perim(c.end, box), i, True))
    ends.sort()
    n = len(ends)

    def endpoint(key):
        c = opn[key[0]]
        return c.end if key[1] else c.start

    best, best_score = None, -1
    for off in (0, 1):
        link = {}
        for k in range(off, off + n, 2):
            a, b = ends[k % n][1:], ends[(k + 1) % n][1:]
            path = _boundary_path(endpoint(a), endpoint(b), box, axis_left)
            link[a] = (b, path)
            link[b] = (a, [s.rev() for s in reversed(path)])
        loops, seen = [], set()
        for i in range(len(opn)):
            if i in seen:
                continue
            segs, ci, fwd = [], i, True
            for _ in range(len(opn) + 1):
                seen.add(ci)
                segs.extend(opn[ci].segs if fwd else opn[ci].rev().segs)
                (nci, n_is_end), path = link[(ci, fwd)]
                segs.extend(path)
                ci, fwd = nci, not n_is_end
                if ci == i:
                    break
            loops.append(Chain(segs, True))
        allsegs = [s for L in loops + closed for s in L.segs]
        score = int(np.sum(segs_sdf(allsegs, inside_pts) < 0)) if len(inside_pts) else 0
        if score > best_score:
            best, best_score = loops, score
    if len(inside_pts) and best_score * 2 <= len(inside_pts):
        return None
    return best + closed


# ---------------------------------------------------------------------------------------------
# output: segment records / OCC faces
# ---------------------------------------------------------------------------------------------
def loops_to_records(loops: list[Chain], far: float) -> list | None:
    """Segment records for ordered loops; axis segments become r<0 detours (close_revolve_loop
    semantics). Returns None if a loop contains a non line/arc segment."""
    recs = []
    for L in loops:
        for s in L.segs:
            if s.axis:
                z0, z1 = s.p0[1], s.p1[1]
                recs += (primbuild.line(0.0, z0, -far, z0) + primbuild.line(-far, z0, -far, z1)
                         + primbuild.line(-far, z1, 0.0, z1))
            elif s.kind == "line":
                recs += primbuild.line(s.p0[0], s.p0[1], s.p1[0], s.p1[1])
            elif s.kind == "arc":
                recs += primbuild.arc(s.c[0], s.c[1], s.r, s.a0, s.da)
            else:
                return None
    return recs


def loop_area(L: Chain) -> float:
    P = np.concatenate([s.polyline()[:-1] for s in L.segs])
    x, y = P[:, 0], P[:, 1]
    return 0.5 * float(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1)))


def loop_face(L: Chain, frame: Frame, plane_axes):
    """Planar OCC face bounded by one ordered loop (2D coords mapped through frame/plane_axes)."""
    i, j = plane_axes

    def p3(p2):
        q = np.zeros(3)
        q[i], q[j] = p2[0], p2[1]
        return gp_Pnt(*frame.world(q))

    w = BRepBuilderAPI_MakeWire()
    for s in L.segs:
        if s.kind == "line":
            w.Add(BRepBuilderAPI_MakeEdge(p3(s.p0), p3(s.p1)).Edge())
        elif s.kind == "arc":
            nsub = 2 if abs(s.da) > math.pi else 1
            for k in range(nsub):
                a0 = s.a0 + s.da * k / nsub
                da = s.da / nsub
                pts = [s.c + s.r * np.array([math.cos(a), math.sin(a)])
                       for a in (a0, a0 + 0.5 * da, a0 + da)]
                if k == 0:
                    pts[0] = s.p0
                if k == nsub - 1:
                    pts[2] = s.p1
                arc = GC_MakeArcOfCircle(p3(pts[0]), p3(pts[1]), p3(pts[2])).Value()
                w.Add(BRepBuilderAPI_MakeEdge(arc).Edge())
        else:
            return None
    if not w.IsDone():
        return None
    mf = BRepBuilderAPI_MakeFace(w.Wire(), True)
    return mf.Face() if mf.IsDone() else None
