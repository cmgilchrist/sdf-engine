"""True-surface sample points of a B-rep solid (for exactness verification).

sample_surface(shape, n_uv=2000, deflection=0.005, max_mesh=20000, seed=0) -> (P (N,3), src (N,) int8)
    src 0 = tessellation vertex (BRepMesh nodes lie on the exact surface),
    src 1 = random point on a face via UV sampling + trimming classification (area weighted).
Points are in the frame of `shape` (face locations applied).

mesh_shape(shape, deflection, angular) -> (V (n,3) float64, F (m,3) int32)   watertight-ish triangle soup
    merged per face (used for reference SDF in the grid sampler and for verification).
"""
from __future__ import annotations

import numpy as np
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepGProp import BRepGProp
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.BRepTools import BRepTools
from OCP.BRepTopAdaptor import BRepTopAdaptor_FClass2d
from OCP.GProp import GProp_GProps
from OCP.TopAbs import TopAbs_FACE, TopAbs_IN, TopAbs_ON, TopAbs_REVERSED
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt2d


def faces(shape):
    out = []
    e = TopExp_Explorer(shape, TopAbs_FACE)
    while e.More():
        out.append(TopoDS.Face_s(e.Current()))
        e.Next()
    return out


def mesh_shape(shape, deflection: float, angular: float = 0.1, relative: bool = False):
    """Triangulate (BRepMesh) and return V, F with consistent outward orientation.

    Note: BRepMesh results are cached on the shape's faces; we always remesh by first cleaning.
    """
    BRepTools.Clean_s(shape)
    BRepMesh_IncrementalMesh(shape, deflection, relative, angular, True)
    vs, fs = [], []
    nv = 0
    for f in faces(shape):
        loc = TopLoc_Location()
        tri = BRep_Tool.Triangulation_s(f, loc)
        if tri is None:
            continue
        tr = loc.Transformation()
        n = tri.NbNodes()
        V = np.empty((n, 3))
        for i in range(1, n + 1):
            p = tri.Node(i).Transformed(tr)
            V[i - 1] = (p.X(), p.Y(), p.Z())
        m = tri.NbTriangles()
        F = np.empty((m, 3), np.int64)
        for i in range(1, m + 1):
            a, b, c = tri.Triangle(i).Get()
            F[i - 1] = (a - 1, b - 1, c - 1)
        if f.Orientation() == TopAbs_REVERSED:
            F = F[:, ::-1]
        vs.append(V)
        fs.append(F + nv)
        nv += n
    if not vs:
        return np.zeros((0, 3)), np.zeros((0, 3), np.int32)
    V = np.concatenate(vs)
    F = np.concatenate(fs)
    # weld coincident vertices across faces (helps parity/winding robustness)
    q = np.round(V / max(deflection * 1e-3, 1e-7)).astype(np.int64)
    uq, idx, inv = np.unique(q, axis=0, return_index=True, return_inverse=True)
    V = V[idx]
    F = inv.reshape(-1)[F]
    keep = (F[:, 0] != F[:, 1]) & (F[:, 1] != F[:, 2]) & (F[:, 0] != F[:, 2])
    return V, F[keep].astype(np.int32)


def face_area(f) -> float:
    g = GProp_GProps()
    BRepGProp.SurfaceProperties_s(f, g)
    return g.Mass()


def uv_sample_face(f, n: int, rng) -> np.ndarray:
    """n random points on the trimmed face (rejection sampling in UV; not exactly area-uniform)."""
    if n <= 0:
        return np.zeros((0, 3))
    umin, umax, vmin, vmax = BRepTools.UVBounds_s(f)
    surf = BRepAdaptor_Surface(f)          # includes face location
    cls = BRepTopAdaptor_FClass2d(f, 1e-9)
    out = []
    tries = 0
    while len(out) < n and tries < 40 * n + 200:
        k = max(n - len(out), 16) * 2
        us = umin + (umax - umin) * rng.random(k)
        vs = vmin + (vmax - vmin) * rng.random(k)
        for u, v in zip(us, vs):
            tries += 1
            st = cls.Perform(gp_Pnt2d(u, v))
            if st == TopAbs_IN:
                p = surf.Value(u, v)
                out.append((p.X(), p.Y(), p.Z()))
                if len(out) >= n:
                    break
    return np.asarray(out, dtype=np.float64).reshape(-1, 3)


def sample_surface(shape, n_uv: int = 2000, deflection: float = 0.005, max_mesh: int = 20000,
                   seed: int = 0, angular: float = 0.1):
    rng = np.random.default_rng(seed)
    V, _ = mesh_shape(shape, deflection, angular)
    if len(V) > max_mesh:
        V = V[rng.choice(len(V), max_mesh, replace=False)]
    fl = faces(shape)
    areas = np.array([face_area(f) for f in fl])
    tot = areas.sum()
    pts = []
    if tot > 0 and n_uv > 0:
        # area-weighted counts, at least 2 points per face so that every face is probed
        cnt = np.maximum(np.round(areas / tot * n_uv).astype(int), 2)
        for f, c in zip(fl, cnt):
            pts.append(uv_sample_face(f, int(c), rng))
    U = np.concatenate(pts) if pts else np.zeros((0, 3))
    P = np.concatenate([V, U])
    src = np.concatenate([np.zeros(len(V), np.int8), np.ones(len(U), np.int8)])
    return P, src
