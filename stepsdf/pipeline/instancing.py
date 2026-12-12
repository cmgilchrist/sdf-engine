"""Instancing: identical solids (any rigid placement) share one shape.

1. Solids referring to the same XCAF label + solid index (SolidRec.proto) are identical by
   construction: same shape, instance transform = the occurrence placement.
2. Remaining prototypes are compared by a signature (face-type histogram, volume, area, central
   inertia eigenvalues; 1e-6 relative). For candidate pairs we recover the rigid transform from the
   principal axes (or, for (near-)degenerate inertia, from matched characteristic vertices) and
   verify it on the vertex + edge-midpoint sets. On failure they stay separate shapes.

group_instances(recs) -> (shapes, inst)
    shapes: list of dict(rep=<rec index of the representative>, members=[rec idx...])
    inst  : list (per rec) of dict(shape=<shape id>, xf=<4x4 shape-local -> model>)
Shape-local frame = the representative's part frame (STEP part frame for XCAF prototypes).
"""
from __future__ import annotations

import collections
import itertools

import numpy as np
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopTools import TopTools_IndexedMapOfShape
from OCP.TopoDS import TopoDS
from scipy.spatial import cKDTree

REL_TOL = 1e-6


def signature(shape) -> dict:
    vp = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, vp)
    sp = GProp_GProps()
    BRepGProp.SurfaceProperties_s(shape, sp)
    c = vp.CentreOfMass()
    m = vp.MatrixOfInertia()
    I = np.array([[m.Value(i, j) for j in (1, 2, 3)] for i in (1, 2, 3)])
    w, E = np.linalg.eigh(I)
    hist = collections.Counter()
    fm = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape, TopAbs_FACE, fm)
    for i in range(1, fm.Size() + 1):
        hist[str(BRepAdaptor_Surface(TopoDS.Face_s(fm.FindKey(i))).GetType()).split("_")[-1]] += 1
    return dict(vol=vp.Mass(), area=sp.Mass(), centroid=np.array([c.X(), c.Y(), c.Z()]),
                eig=w, axes=E, hist=tuple(sorted(hist.items())))


def char_points(shape) -> np.ndarray:
    """Vertices + edge midpoints (characteristic point set used to verify transforms)."""
    pts = []
    vm = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape, TopAbs_VERTEX, vm)
    for i in range(1, vm.Size() + 1):
        p = BRep_Tool.Pnt_s(TopoDS.Vertex_s(vm.FindKey(i)))
        pts.append((p.X(), p.Y(), p.Z()))
    em = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape, TopAbs_EDGE, em)
    for i in range(1, em.Size() + 1):
        e = TopoDS.Edge_s(em.FindKey(i))
        if BRep_Tool.Degenerated_s(e):
            continue
        c = BRepAdaptor_Curve(e)
        for t in (0.37, 0.71):
            p = c.Value(c.FirstParameter() + t * (c.LastParameter() - c.FirstParameter()))
            pts.append((p.X(), p.Y(), p.Z()))
    return np.asarray(pts, float).reshape(-1, 3)


def _close(a, b, tol=REL_TOL) -> bool:
    return abs(a - b) <= tol * max(abs(a), abs(b), 1e-12)


def same_signature(sa, sb) -> bool:
    if sa["hist"] != sb["hist"]:
        return False
    if not (_close(sa["vol"], sb["vol"]) and _close(sa["area"], sb["area"])):
        return False
    scale = max(abs(sa["eig"]).max(), 1e-12)
    return bool(np.all(np.abs(sa["eig"] - sb["eig"]) <= REL_TOL * scale * 10))


def _verify(R, t, PA, treeB, tol) -> bool:
    Q = PA @ R.T + t
    d, _ = treeB.query(Q, distance_upper_bound=tol * 10)
    return bool(np.all(d <= tol))


def find_transform(sa, sb, PA, PB, size) -> np.ndarray | None:
    """Rigid 4x4 T with T(A) = B, or None."""
    if len(PA) != len(PB):
        return None
    tol = max(1e-6 * size, 1e-4)
    treeB = cKDTree(PB)
    ca, cb = sa["centroid"], sb["centroid"]
    cands = []
    w = sa["eig"]
    gaps = np.abs(np.diff(w)) / max(abs(w).max(), 1e-12)
    if np.all(gaps > 1e-4):
        for sx, sy in itertools.product((1, -1), (1, -1)):
            S = np.diag([sx, sy, sx * sy * np.linalg.det(sa["axes"]) * np.linalg.det(sb["axes"])])
            cands.append(sb["axes"] @ S @ sa["axes"].T)
    for R in cands:
        t = cb - R @ ca
        if _verify(R, t, PA, treeB, tol):
            return _mk(R, t)
    # degenerate inertia (or principal axes failed): match characteristic point triples
    ra = np.linalg.norm(PA - ca, axis=1)
    rb = np.linalg.norm(PB - cb, axis=1)
    i1 = int(np.argmax(ra))
    u = PA[i1] - ca
    if np.linalg.norm(u) < 1e-9:
        return None
    un = u / np.linalg.norm(u)
    perp = np.linalg.norm(np.cross(PA - ca, un), axis=1)
    i2 = int(np.argmax(perp))
    if perp[i2] < 1e-6 * size:
        return None
    fa = _frame(ca, PA[i1], PA[i2])
    q1s = np.where(np.abs(rb - ra[i1]) <= tol)[0][:200]
    q2s = np.where(np.abs(rb - ra[i2]) <= tol)[0][:200]
    d12 = np.linalg.norm(PA[i2] - PA[i1])
    for j1 in q1s:
        for j2 in q2s:
            if abs(np.linalg.norm(PB[j2] - PB[j1]) - d12) > tol:
                continue
            fb = _frame(cb, PB[j1], PB[j2])
            if fb is None:
                continue
            R = fb @ fa.T
            t = cb - R @ ca
            if _verify(R, t, PA, treeB, tol):
                return _mk(R, t)
    return None


def _frame(c, p1, p2):
    a = p1 - c
    a = a / np.linalg.norm(a)
    b = (p2 - c) - a * np.dot(p2 - c, a)
    nb = np.linalg.norm(b)
    if nb < 1e-12:
        return None
    b /= nb
    return np.stack([a, b, np.cross(a, b)], 1)


def _mk(R, t):
    T = np.eye(4)
    T[:3, :3] = R
    T[:3, 3] = t
    return T


def group_instances(recs, log=print):
    # 1. XCAF prototypes
    protos = collections.OrderedDict()
    for r in recs:
        protos.setdefault(r.proto, []).append(r.idx)
    keys = list(protos)
    reps = [protos[k][0] for k in keys]
    sigs = {i: signature(recs[i].local) for i in reps}
    # 2. geometric matching between prototypes
    shapes = []        # dict(rep, protos=[(rep_idx, T_rep_to_member_local)])
    for i in reps:
        s = sigs[i]
        placed = False
        for sh in shapes:
            j = sh["rep"]
            if not same_signature(sigs[j], s):
                continue
            sh.setdefault("_pts", char_points(recs[j].local))
            Pi = char_points(recs[i].local)
            size = np.cbrt(max(s["vol"], 1e-9)) * 4
            T = find_transform(sigs[j], s, sh["_pts"], Pi, size)
            if T is not None:
                sh["protos"].append((i, T))
                placed = True
                break
        if not placed:
            shapes.append(dict(rep=i, protos=[(i, np.eye(4))]))
    # 3. instances
    inst = [None] * len(recs)
    out = []
    for sid, sh in enumerate(shapes):
        members = []
        for (pi, T) in sh["protos"]:
            for ridx in protos[recs[pi].proto]:
                inst[ridx] = dict(shape=sid, xf=recs[ridx].xf @ T)
                members.append(ridx)
        out.append(dict(rep=sh["rep"], members=members, sig=sigs[sh["rep"]]))
    nmerged = sum(len(sh["protos"]) - 1 for sh in shapes)
    log(f"instancing: {len(recs)} solids, {len(keys)} XCAF prototypes, {len(out)} shapes "
        f"({nmerged} prototypes merged geometrically)")
    return out, inst
