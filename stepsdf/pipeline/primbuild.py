"""Builders for exact-shape records + the single acceptance test every recognizer must pass.

Conventions enforced here (see sdfeval.py docstring):
  * arcs are emitted y-monotone (split at angles pi/2 + k*pi)
  * revolve profiles that touch the axis are closed through r < 0 (`close_revolve_loop`),
    never by a segment lying on r = 0
  * partial revolves must use profiles with r > 0 everywhere

Segment indices inside prim records built here are LOCAL to the segs list passed along with them
(0-based); the library writer offsets them globally.

verify_exact(shape, prims, segs, tol=0.02) -> dict(ok, max_err, rms_err, n_surf, sign_bad, ...)
    max |sdf| over true-surface samples (tessellation vertices at 0.005 mm deflection + UV samples)
    must be <= tol, and the sign at random volume points (classified against a fine reference mesh,
    ignoring points within a safety band of the surface) must agree -> no phantom/missing material
    away from the sampled surface.
"""
from __future__ import annotations

import math

import numpy as np

import sdfeval
from sdfeval import SEG_ARC, SEG_LINE, T_BOX, T_CYLINDER, T_EXTRUDE, T_REVOLVE

TWO_PI = 2 * math.pi


# ---------------------------------------------------------------------------------------------
# segments
# ---------------------------------------------------------------------------------------------
def line(x0, y0, x1, y1) -> list:
    return [[SEG_LINE, x0, y0, x1, y1, 0.0, 0.0, 0.0]]


def arc(cx, cy, r, a0, da) -> list:
    """Arc from angle a0 sweeping da (signed, radians), split into y-monotone pieces."""
    out = []
    for lo, hi in sdfeval._monotone_pieces(a0, da):
        if hi - lo < 1e-12:
            continue
        if da >= 0:
            out.append([SEG_ARC, cx, cy, r, lo, hi - lo, 0.0, 0.0])
        else:
            out.append([SEG_ARC, cx, cy, r, hi, -(hi - lo), 0.0, 0.0])
    if da < 0:
        out.reverse()
    return out


def circle(cx, cy, r) -> list:
    return arc(cx, cy, r, -math.pi / 2, TWO_PI)


def close_revolve_loop(loop_segs: list, z_lo: float, z_hi: float, far: float) -> list:
    """Close a revolve profile loop that touches the axis along [z_lo, z_hi] through r<0.

    `loop_segs` is the open chain from (0, z_hi) ... to (0, z_lo) (or reverse) lying in r>=0.
    Adds (0,z_lo)->(-far,z_lo)->(-far,z_hi)->(0,z_hi). `far` should be >= 2x the profile diagonal.
    """
    return (list(loop_segs) + line(0.0, z_lo, -far, z_lo) + line(-far, z_lo, -far, z_hi)
            + line(-far, z_hi, 0.0, z_hi))


# ---------------------------------------------------------------------------------------------
# primitives
# ---------------------------------------------------------------------------------------------
def frame_xf(origin, zdir, xdir=None) -> np.ndarray:
    """3x4 M mapping shape-local -> primitive-local for a primitive frame with given origin,
    local z axis `zdir` and (optional) local x axis `xdir` (all in shape-local coordinates)."""
    z = np.asarray(zdir, float)
    z = z / np.linalg.norm(z)
    if xdir is None:
        a = np.array([1.0, 0, 0]) if abs(z[0]) < 0.9 else np.array([0, 1.0, 0])
        xdir = a - z * np.dot(a, z)
    x = np.asarray(xdir, float)
    x = x - z * np.dot(x, z)
    x /= np.linalg.norm(x)
    y = np.cross(z, x)
    R = np.stack([x, y, z], 0)           # rows: prim axes in shape coords => q = R (p - o)
    o = np.asarray(origin, float)
    return np.concatenate([R, (-R @ o)[:, None]], 1)


def prim(M, typ, seg0=0, nseg=0, params=(0, 0, 0, 0), op=0) -> np.ndarray:
    r = np.zeros(20)
    r[:12] = np.asarray(M, float).reshape(-1)
    r[12] = typ
    r[13] = seg0
    r[14] = nseg
    r[15:19] = (list(params) + [0, 0, 0, 0])[:4]
    r[19] = op
    return r


class ShapeBuilder:
    """Accumulates prims + segs for one exact shape (segment indices local)."""

    def __init__(self):
        self.prims: list = []
        self.segs: list = []

    def extrude(self, M, segs, half_h, op=0):
        self.prims.append(prim(M, T_EXTRUDE, len(self.segs), len(segs), (half_h,), op))
        self.segs.extend(segs)

    def revolve(self, M, segs, sweep=TWO_PI, op=0):
        self.prims.append(prim(M, T_REVOLVE, len(self.segs), len(segs), (sweep,), op))
        self.segs.extend(segs)

    def box(self, M, half, rounding=0.0, op=0):
        self.prims.append(prim(M, T_BOX, 0, 0, (half[0], half[1], half[2], rounding), op))

    def cylinder(self, M, radius, half_h, op=0):
        self.prims.append(prim(M, T_CYLINDER, 0, 0, (radius, half_h), op))

    def arrays(self):
        P = np.asarray(self.prims, float).reshape(-1, 20)
        S = np.asarray(self.segs, float).reshape(-1, 8)
        return P, S

    def sdf(self, p):
        P, S = self.arrays()
        return sdfeval.exact_shape_sdf(P, S, p)


# ---------------------------------------------------------------------------------------------
# verification
# ---------------------------------------------------------------------------------------------
_cache: dict = {}


def _cached(kind, shape, n, compute):
    """Per-process cache keyed by shape identity. The entry keeps a reference to the shape, so its
    hash cannot be recycled by a new shape while cached; IsSame() guards against collisions."""
    key = (kind, hash(shape), n)
    hit = _cache.get(key)
    if hit is not None and hit[0].IsSame(shape):
        return hit[1]
    if len(_cache) > 64:
        _cache.clear()
    val = compute()
    _cache[key] = (shape, val)
    return val


def surface_points(shape, n_uv=2000, seed=0):
    """Cached true-surface samples (key: shape hash)."""
    from surfsample import sample_surface
    return _cached("surf", shape, n_uv,
                   lambda: sample_surface(shape, n_uv=n_uv, deflection=0.005, seed=seed)[0])


def volume_probe(shape, n=4000, seed=1):
    """Random points in the (expanded) bbox with reference signed distance from a fine mesh.
    Returns (P, dref, band) — compare signs only where |dref| > band."""
    return _cached("vol", shape, n, lambda: _volume_probe(shape, n, seed))


def _volume_probe(shape, n, seed):
    import open3d as o3d
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib
    from surfsample import mesh_shape
    b = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape, b, False, False)
    x0, y0, z0, x1, y1, z1 = b.Get()
    lo, hi = np.array([x0, y0, z0]), np.array([x1, y1, z1])
    diag = float(np.linalg.norm(hi - lo))
    defl = max(diag * 2e-4, 0.002)
    V, F = mesh_shape(shape, defl, 0.1)
    sc = o3d.t.geometry.RaycastingScene()
    sc.add_triangles(o3d.core.Tensor(V.astype(np.float32)), o3d.core.Tensor(F.astype(np.uint32)))
    rng = np.random.default_rng(seed)
    pad = 0.05 * (hi - lo) + 0.5
    P = lo - pad + (hi - lo + 2 * pad) * rng.random((n, 3))
    d = sc.compute_signed_distance(o3d.core.Tensor(P.astype(np.float32)), nsamples=3).numpy()
    band = 4 * defl + 0.05
    return P, d.astype(np.float64), band


def verify_exact(shape, prims, segs, tol=0.02, n_uv=2000, surf=None, sign_check=True) -> dict:
    P = surface_points(shape, n_uv) if surf is None else surf
    d = np.abs(sdfeval.exact_shape_sdf(prims, segs, P))
    res = dict(n_surf=int(len(P)), max_err=float(d.max()) if len(d) else float("inf"),
               rms_err=float(np.sqrt(np.mean(d * d))) if len(d) else float("inf"))
    res["ok"] = bool(len(d) >= 2000 and res["max_err"] <= tol)
    if res["ok"] and sign_check:
        Q, dref, band = volume_probe(shape)
        m = np.abs(dref) > band
        dq = sdfeval.exact_shape_sdf(prims, segs, Q[m])
        bad = int(np.sum(np.sign(dq) != np.sign(dref[m])))
        res["sign_bad"] = bad
        res["n_vol"] = int(m.sum())
        res["ok"] = bad == 0
    return res
