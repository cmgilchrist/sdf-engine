"""Reference (numpy) evaluator for the stepsdf/1 library format (docs/SPEC.md).

This module is the ground truth for the converter's verification and for the viewer team.
It deliberately mirrors the SPEC formulas one-to-one and favours clarity over speed.

Usage as a library:
    lib = Library.load("library/mini-machine")
    d = lib.shape_sdf(shape_id, pts_local)          # (N,) shape-local signed distance
    d = lib.instance_sdf(inst_id, pts_world)        # world points at axis home values
    d = lib.scene_sdf(pts_world, axis_values={})    # min over all instances

Low-level helpers (also used by the converter while building shapes):
    sdf2d(segs, q)                    profile signed distance (segs: (S,8) records, q: (N,2))
    prim_sdf(prim, segs, p)           one primitive (20-float record), p in shape-local frame
    exact_shape_sdf(prims, segs, p)   max(min unions, -min subtracts)

CLI:  python3 sdfeval.py library/<id> [--points N]   prints a self-check summary.

Conventions (match SPEC):
  * transforms are 3x4 row-major [R|t]; M maps shape-local -> primitive-local: q = R p + t.
  * segment records: LINE [0,x0,y0,x1,y1,0,0,0]; ARC [1,cx,cy,r,a0,da,0,0].
  * 2D inside test: even-odd crossing count of a ray towards +x over all segments; half-open rule
    in y (a crossing counts when min(y0,y1) <= y < max(y0,y1) on each y-monotone piece). Arcs are
    split at their y-extrema (angles pi/2 + k*pi) into y-monotone pieces for this test. The converter
    only emits arcs that are already y-monotone, so a GPU implementation may treat every arc as one
    monotone piece.
  * REVOLVE profiles live in (r, z), r >= 0. Profiles that touch the axis are closed through r < 0
    (never with a segment on r = 0), so no special casing is needed in the evaluator.
  * Partial REVOLVE (sweep s < 2pi): inside the wedge theta=atan2(y,x) in [0,s] the value is the
    profile distance d2(r,z), clamped for interior points by the distance to the two cap half-planes
    (max(d2, -dcap)); outside the wedge it is min over both caps of sqrt(max(d2(q'),0)^2 + dperp^2)
    where q' = (signed in-plane radial coordinate, z), dperp = distance to the cap plane.
"""
from __future__ import annotations

import json
import math
import os
import sys

import numpy as np

TWO_PI = 2.0 * math.pi
PRIM_STRIDE = 20
SEG_STRIDE = 8
T_EXTRUDE, T_REVOLVE, T_BOX, T_CYLINDER = 1, 2, 3, 4
SEG_LINE, SEG_ARC = 0, 1
BRICK = 8          # voxels per brick edge
BRICK_S = 9        # samples per brick edge
ATLAS_BW = 32      # bricks per atlas row / column


# ----------------------------------------------------------------------------------------------
# transforms
# ----------------------------------------------------------------------------------------------
def xf_to_mat4(xf) -> np.ndarray:
    m = np.eye(4)
    m[:3, :4] = np.asarray(xf, dtype=np.float64).reshape(3, 4)
    return m


def mat4_to_xf(m) -> list:
    return [float(v) for v in np.asarray(m, dtype=np.float64)[:3, :4].reshape(-1)]


def apply_xf(xf, p) -> np.ndarray:
    m = np.asarray(xf, dtype=np.float64).reshape(3, 4)
    return p @ m[:, :3].T + m[:, 3]


def inv_mat4(m) -> np.ndarray:
    """Inverse of a rigid 4x4."""
    r = m[:3, :3]
    out = np.eye(4)
    out[:3, :3] = r.T
    out[:3, 3] = -r.T @ m[:3, 3]
    return out


def axis_angle_mat4(origin, direction, angle_rad) -> np.ndarray:
    d = np.asarray(direction, float)
    d = d / np.linalg.norm(d)
    c, s = math.cos(angle_rad), math.sin(angle_rad)
    x, y, z = d
    r = np.array([[c + x * x * (1 - c), x * y * (1 - c) - z * s, x * z * (1 - c) + y * s],
                  [y * x * (1 - c) + z * s, c + y * y * (1 - c), y * z * (1 - c) - x * s],
                  [z * x * (1 - c) - y * s, z * y * (1 - c) + x * s, c + z * z * (1 - c)]])
    o = np.asarray(origin, float)
    m = np.eye(4)
    m[:3, :3] = r
    m[:3, 3] = o - r @ o
    return m


# ----------------------------------------------------------------------------------------------
# 2D profile distance
# ----------------------------------------------------------------------------------------------
def _in_arc(ang, a0, da):
    """True where angle `ang` lies on the arc starting at a0 sweeping da (signed)."""
    if da < 0:
        a0, da = a0 + da, -da
    t = np.mod(ang - a0, TWO_PI)
    return t <= da + 1e-12


def _monotone_pieces(a0, da):
    """Split an arc (a0, da) into angle intervals [lo, hi] (lo<hi) that are monotone in y."""
    lo, hi = (a0, a0 + da) if da >= 0 else (a0 + da, a0)
    cuts = []
    k = math.ceil((lo - math.pi / 2) / math.pi)
    while True:
        c = math.pi / 2 + k * math.pi
        if c >= hi:
            break
        if c > lo:
            cuts.append(c)
        k += 1
    bounds = [lo] + cuts + [hi]
    return [(bounds[i], bounds[i + 1]) for i in range(len(bounds) - 1)]


def sdf2d(segs, q) -> np.ndarray:
    """Signed distance of 2D points q (N,2) to the profile given by segment records (S,8)."""
    segs = np.asarray(segs, dtype=np.float64).reshape(-1, SEG_STRIDE)
    q = np.asarray(q, dtype=np.float64).reshape(-1, 2)
    px, py = q[:, 0], q[:, 1]
    dmin = np.full(len(q), np.inf)
    cross = np.zeros(len(q), dtype=np.int64)
    for s in segs:
        if int(round(s[0])) == SEG_LINE:
            x0, y0, x1, y1 = s[1:5]
            ex, ey = x1 - x0, y1 - y0
            l2 = ex * ex + ey * ey
            if l2 > 0:
                t = np.clip(((px - x0) * ex + (py - y0) * ey) / l2, 0.0, 1.0)
            else:
                t = np.zeros_like(px)
            dx, dy = px - (x0 + t * ex), py - (y0 + t * ey)
            dmin = np.minimum(dmin, np.sqrt(dx * dx + dy * dy))
            ylo, yhi = min(y0, y1), max(y0, y1)
            if yhi > ylo:
                m = (py >= ylo) & (py < yhi)
                xi = x0 + (py - y0) * ex / ey
                cross += (m & (xi > px)).astype(np.int64)
        else:
            cx, cy, r, a0, da = s[1:6]
            vx, vy = px - cx, py - cy
            rr = np.sqrt(vx * vx + vy * vy)
            ang = np.arctan2(vy, vx)
            on = _in_arc(ang, a0, da)
            e0 = (cx + r * math.cos(a0), cy + r * math.sin(a0))
            e1 = (cx + r * math.cos(a0 + da), cy + r * math.sin(a0 + da))
            dend = np.minimum(np.hypot(px - e0[0], py - e0[1]), np.hypot(px - e1[0], py - e1[1]))
            dmin = np.minimum(dmin, np.where(on, np.abs(rr - r), dend))
            for lo, hi in _monotone_pieces(a0, da):
                ya, yb = cy + r * math.sin(lo), cy + r * math.sin(hi)
                ylo, yhi = min(ya, yb), max(ya, yb)
                if yhi <= ylo:
                    continue
                m = (py >= ylo) & (py < yhi)
                side = math.cos(0.5 * (lo + hi))            # right (+) or left (-) half
                h = np.sqrt(np.maximum(r * r - (py - cy) ** 2, 0.0))
                xi = cx + (h if side >= 0 else -h)
                cross += (m & (xi > px)).astype(np.int64)
    inside = (cross & 1) == 1
    return np.where(inside, -dmin, dmin)


# ----------------------------------------------------------------------------------------------
# primitives
# ----------------------------------------------------------------------------------------------
def _seg_slice(prim, segs):
    a, n = int(round(prim[13])), int(round(prim[14]))
    return np.asarray(segs).reshape(-1, SEG_STRIDE)[a:a + n]


def prim_sdf(prim, segs, p) -> np.ndarray:
    """Signed distance of one primitive record; p (N,3) in shape-local coordinates."""
    prim = np.asarray(prim, dtype=np.float64)
    q = apply_xf(prim[:12], np.asarray(p, dtype=np.float64))
    typ = int(round(prim[12]))
    x, y, z = q[:, 0], q[:, 1], q[:, 2]
    if typ == T_EXTRUDE:
        d = sdf2d(_seg_slice(prim, segs), q[:, :2])
        wy = np.abs(z) - prim[15]
        return np.minimum(np.maximum(d, wy), 0.0) + np.hypot(np.maximum(d, 0.0), np.maximum(wy, 0.0))
    if typ == T_REVOLVE:
        ps = _seg_slice(prim, segs)
        s = prim[15]
        r = np.hypot(x, y)
        d2 = sdf2d(ps, np.stack([r, z], 1))
        if s >= TWO_PI - 1e-6:
            return d2
        th = np.mod(np.arctan2(y, x), TWO_PI)
        inw = th <= s
        # cap planes: angle 0 (direction (1,0)) and angle s (direction (cos s, sin s))
        caps = []
        for ca in (0.0, s):
            e = np.array([math.cos(ca), math.sin(ca)])
            nrm = np.array([-math.sin(ca), math.cos(ca)])
            rp = x * e[0] + y * e[1]
            dp = np.abs(x * nrm[0] + y * nrm[1])
            dc = sdf2d(ps, np.stack([rp, z], 1))
            caps.append((dp, np.sqrt(np.maximum(dc, 0.0) ** 2 + dp * dp)))
        dout = np.minimum(caps[0][1], caps[1][1])
        dcap = np.minimum(caps[0][0], caps[1][0])
        din = np.where(d2 < 0, np.maximum(d2, -dcap), d2)
        return np.where(inw, din, dout)
    if typ == T_BOX:
        b = prim[15:18]
        rad = prim[18]
        qq = np.abs(q) - b + rad
        return (np.linalg.norm(np.maximum(qq, 0.0), axis=1)
                + np.minimum(qq.max(axis=1), 0.0) - rad)
    if typ == T_CYLINDER:
        dx = np.hypot(x, y) - prim[15]
        dy = np.abs(z) - prim[16]
        return np.minimum(np.maximum(dx, dy), 0.0) + np.hypot(np.maximum(dx, 0.0), np.maximum(dy, 0.0))
    raise ValueError(f"unknown primitive type {typ}")


def exact_shape_sdf(prims, segs, p) -> np.ndarray:
    """SPEC: max(min_{union} d_i, -min_{subtract} d_j); just the min without subtract prims."""
    prims = np.asarray(prims, dtype=np.float64).reshape(-1, PRIM_STRIDE)
    p = np.asarray(p, dtype=np.float64).reshape(-1, 3)
    du = np.full(len(p), np.inf)
    ds = np.full(len(p), np.inf)
    for pr in prims:
        d = prim_sdf(pr, segs, p)
        if int(round(pr[19])) == 1:
            ds = np.minimum(ds, d)
        else:
            du = np.minimum(du, d)
    return np.maximum(du, -ds)


# ----------------------------------------------------------------------------------------------
# grid shapes
# ----------------------------------------------------------------------------------------------
def encode_q(d, band) -> np.ndarray:
    return np.round(np.clip(np.asarray(d) / band, -1.0, 1.0) * 127.5 + 127.5).astype(np.uint8)


def decode_q(q, band) -> np.ndarray:
    return (np.asarray(q, dtype=np.float64) - 127.5) / 127.5 * band


def grid_shape_sdf(grid, bmap, atlas, p) -> np.ndarray:
    """Trilinear lookup of a grid shape.

    grid : manifest shape["grid"] dict (h, origin, bricks, bmapOffset, band)
    bmap : (K,2) float array for the whole model
    atlas: uint8 array shaped (D, H, W) (x fastest in the file)
    Empty coarse cells return their centerDist; points outside the grid return the distance to the
    grid box (a lower bound) maximised with the band.
    """
    h = float(grid["h"])
    band = float(grid["band"])
    org = np.asarray(grid["origin"], dtype=np.float64)
    nb = np.asarray(grid["bricks"], dtype=np.int64)
    off = int(grid["bmapOffset"])
    p = np.asarray(p, dtype=np.float64).reshape(-1, 3)
    g = (p - org) / h
    ext = nb * BRICK
    out = np.empty(len(p))
    inside = np.all((g >= 0) & (g <= ext), axis=1)
    # outside the grid box
    if (~inside).any():
        lo = org
        hi = org + ext * h
        c = 0.5 * (lo + hi)
        hb = 0.5 * (hi - lo)
        qq = np.abs(p[~inside] - c) - hb
        out[~inside] = np.maximum(np.linalg.norm(np.maximum(qq, 0), axis=1), band)
    if inside.any():
        gi = g[inside]
        cell = np.minimum(np.floor(gi / BRICK).astype(np.int64), nb - 1)
        lin = off + cell[:, 0] + nb[0] * (cell[:, 1] + nb[1] * cell[:, 2])
        idx = bmap[lin, 0].astype(np.int64)
        cd = bmap[lin, 1].astype(np.float64)
        res = cd.copy()
        full = idx >= 0
        if full.any():
            i = idx[full]
            loc = gi[full] - cell[full] * BRICK                 # in [0,8]
            base = np.stack([i % ATLAS_BW, (i // ATLAS_BW) % ATLAS_BW, i // (ATLAS_BW * ATLAS_BW)], 1) * BRICK_S
            f0 = np.minimum(np.floor(loc).astype(np.int64), BRICK - 1)
            t = loc - f0
            acc = np.zeros(len(i))
            for dz in (0, 1):
                for dy in (0, 1):
                    for dx in (0, 1):
                        w = ((t[:, 0] if dx else 1 - t[:, 0]) * (t[:, 1] if dy else 1 - t[:, 1])
                             * (t[:, 2] if dz else 1 - t[:, 2]))
                        X = base[:, 0] + f0[:, 0] + dx
                        Y = base[:, 1] + f0[:, 1] + dy
                        Z = base[:, 2] + f0[:, 2] + dz
                        acc += w * decode_q(atlas[Z, Y, X], band)
            res[full] = acc
        out[inside] = res
    return out


# ----------------------------------------------------------------------------------------------
# library
# ----------------------------------------------------------------------------------------------
class Library:
    def __init__(self, manifest: dict, blob: bytes):
        self.m = manifest
        sec = manifest["sections"]

        def arr(name, stride_floats):
            s = sec.get(name)
            if not s or s.get("count", 0) == 0:
                return np.zeros((0, stride_floats), np.float32)
            return np.frombuffer(blob, dtype="<f4", count=s["count"] * stride_floats,
                                 offset=s["offset"]).reshape(-1, stride_floats)

        self.prims = arr("prims", PRIM_STRIDE)
        self.segs = arr("segs", SEG_STRIDE)
        self.bmap = arr("bmap", 2)
        a = sec.get("atlas")
        if a and a.get("bytes", 0) > 0:
            W, H, D = a["dims"]
            self.atlas = np.frombuffer(blob, dtype=np.uint8, count=W * H * D,
                                       offset=a["offset"]).reshape(D, H, W)
        else:
            self.atlas = np.zeros((0, 0, 0), np.uint8)
        self.groups = {g["id"]: g for g in manifest["groups"]}
        self.shapes = {s["id"]: s for s in manifest["shapes"]}
        self.instances = {i["id"]: i for i in manifest["instances"]}

    @classmethod
    def load(cls, path: str) -> "Library":
        with open(os.path.join(path, "manifest.json")) as f:
            m = json.load(f)
        with open(os.path.join(path, "sdf.bin"), "rb") as f:
            blob = f.read()
        return cls(m, blob)

    # --- shapes -----------------------------------------------------------------------------
    def shape_sdf(self, sid: int, p) -> np.ndarray:
        s = self.shapes[sid]
        if s["kind"] == "exact":
            a, n = s["prims"]
            return exact_shape_sdf(self.prims[a:a + n], self.segs, p)
        return grid_shape_sdf(s["grid"], self.bmap, self.atlas, p)

    # --- groups -----------------------------------------------------------------------------
    def group_mat4(self, gid: int, axis_values: dict | None = None) -> np.ndarray:
        """Group-local -> world. axis_values maps group id or name -> value (default: home)."""
        axis_values = axis_values or {}
        g = self.groups[gid]
        ax = g.get("axis", {"type": "fixed"})
        v = axis_values.get(gid, axis_values.get(g["name"], ax.get("home", 0.0)))
        if ax["type"] == "rotary":
            local = axis_angle_mat4(ax["origin"], ax["dir"], math.radians(v))
        elif ax["type"] == "linear":
            local = np.eye(4)
            local[:3, 3] = np.asarray(ax["dir"], float) * v
        else:
            local = np.eye(4)
        if g.get("parent", -1) is None or g.get("parent", -1) < 0:
            return local
        return self.group_mat4(g["parent"], axis_values) @ local

    def instance_mat4(self, iid: int, axis_values: dict | None = None) -> np.ndarray:
        inst = self.instances[iid]
        return self.group_mat4(inst["group"], axis_values) @ xf_to_mat4(inst["xf"])

    def instance_sdf(self, iid: int, pw, axis_values: dict | None = None) -> np.ndarray:
        inv = inv_mat4(self.instance_mat4(iid, axis_values))
        pl = np.asarray(pw, dtype=np.float64) @ inv[:3, :3].T + inv[:3, 3]
        return self.shape_sdf(self.instances[iid]["shape"], pl)

    def scene_sdf(self, pw, axis_values: dict | None = None) -> np.ndarray:
        pw = np.asarray(pw, dtype=np.float64).reshape(-1, 3)
        d = np.full(len(pw), np.inf)
        for iid in self.instances:
            d = np.minimum(d, self.instance_sdf(iid, pw, axis_values))
        return d


def _selfcheck(path: str, n: int = 2000) -> None:
    lib = Library.load(path)
    rng = np.random.default_rng(0)
    print(f"{lib.m['model']}: {len(lib.shapes)} shapes, {len(lib.instances)} instances, "
          f"{len(lib.prims)} prims, {len(lib.segs)} segs, {len(lib.bmap)} bmap cells, "
          f"atlas {lib.atlas.shape[::-1]}")
    bad = 0
    for sid, s in lib.shapes.items():
        lo, hi = np.asarray(s["aabb"][0]), np.asarray(s["aabb"][1])
        p = lo + (hi - lo) * rng.random((n, 3))
        d = lib.shape_sdf(sid, p)
        frac = float((d < 0).mean())
        if not np.isfinite(d).all() or frac == 0.0:
            bad += 1
            print(f"  shape {sid} ({s['kind']}): suspicious, inside fraction {frac:.3f}")
    print("ok" if bad == 0 else f"{bad} suspicious shapes")


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("library")
    ap.add_argument("--points", type=int, default=2000)
    a = ap.parse_args()
    _selfcheck(a.library, a.points)
