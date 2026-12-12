#!/usr/bin/env python3
"""Emit a synthetic stepsdf/1 library entry (docs/SPEC.md) into library/_test/.

A fictional ~300 mm "mini machine": cast base on rubber feet, two columns + beam + polycarbonate
window, linear rails, an X slide (saddle with bores, 270-degree guard), a rotary platter nested on the
slide (stepped revolve, 8 slotted bolts, a grid-sampled brass torus knot) and a handwheel on the
slide rotating about X. Covers every primitive type (EXTRUDE w/ holes + CCW/CW arcs, full and
partial REVOLVE, BOX with/without rounding, CYLINDER), the subtract op, non-identity primitive
matrices, instancing with rotated instance transforms, and one grid shape.

Conventions honoured (SPEC + pipeline/sdfeval.py):
  * every ARC is split into y-monotone pieces (break at angles pi/2 + k*pi), so a GPU crossing test
    may treat each arc as one monotone piece;
  * revolve profiles that touch the axis are closed through r < 0 (never a segment on r = 0);
  * group G(value): linear = translate(dir*value), rotary = T(origin) R(dir, value deg) T(-origin);
    G(0) = identity, instance xf places geometry in the as-modelled (all axes 0) pose.

Usage: python3 viewer/tools/make-test-entry.py [--out library/_test] [--h 1.0]
python3 + numpy only.
"""
import argparse
import json
import math
import os

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, "..", ".."))
TWO_PI = 2.0 * math.pi
EXTRUDE, REVOLVE, BOX, CYLINDER = 1, 2, 3, 4
UNION, SUBTRACT = 0, 1


# ------------------------------------------------------------------------------------------------
# transforms (4x4 float64 internally, 3x4 row-major lists in the file)
# ------------------------------------------------------------------------------------------------
def T(x, y, z):
    m = np.eye(4)
    m[:3, 3] = (x, y, z)
    return m


def R_axis(direction, deg):
    d = np.asarray(direction, float)
    d /= np.linalg.norm(d)
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    x, y, z = d
    m = np.eye(4)
    m[:3, :3] = [[c + x * x * (1 - c), x * y * (1 - c) - z * s, x * z * (1 - c) + y * s],
                 [y * x * (1 - c) + z * s, c + y * y * (1 - c), y * z * (1 - c) - x * s],
                 [z * x * (1 - c) - y * s, z * y * (1 - c) + x * s, c + z * z * (1 - c)]]
    return m


def Rz(deg):
    return R_axis((0, 0, 1), deg)


def rows(*r):
    """4x4 from rotation rows + translation: rows([r0..], [r1..], [r2..], t=(..))."""
    m = np.eye(4)
    m[:3, :3] = np.asarray(r, float)
    return m


def inv(m):
    o = np.eye(4)
    o[:3, :3] = m[:3, :3].T
    o[:3, 3] = -m[:3, :3].T @ m[:3, 3]
    return o


def xf12(m):
    return [float(v) for v in np.asarray(m)[:3, :4].reshape(-1)]


def r6(v):
    return float(round(float(v), 6))


# ------------------------------------------------------------------------------------------------
# 2D profiles
# ------------------------------------------------------------------------------------------------
class Loop:
    """Closed 2D loop builder. Arcs given by centre + signed sweep from the current point;
    automatically split into y-monotone pieces."""

    def __init__(self, x, y):
        self.start = (float(x), float(y))
        self.cur = self.start
        self.segs = []

    def line(self, x, y):
        x0, y0 = self.cur
        if math.hypot(x - x0, y - y0) > 1e-12:
            self.segs.append([0, x0, y0, float(x), float(y), 0, 0, 0])
        self.cur = (float(x), float(y))
        return self

    def arc(self, cx, cy, da):
        x0, y0 = self.cur
        r = math.hypot(x0 - cx, y0 - cy)
        a0 = math.atan2(y0 - cy, x0 - cx)
        a1 = a0 + da
        lo, hi = min(a0, a1), max(a0, a1)
        cuts = []
        k = math.ceil((lo - math.pi / 2) / math.pi)
        while True:
            c = math.pi / 2 + k * math.pi
            if c >= hi - 1e-12:
                break
            if c > lo + 1e-12:
                cuts.append(c)
            k += 1
        if da < 0:
            cuts = cuts[::-1]
        bounds = [a0] + cuts + [a1]
        for i in range(len(bounds) - 1):
            self.segs.append([1, cx, cy, r, bounds[i], bounds[i + 1] - bounds[i], 0, 0])
        self.cur = (cx + r * math.cos(a1), cy + r * math.sin(a1))
        return self

    def close(self):
        if math.hypot(self.cur[0] - self.start[0], self.cur[1] - self.start[1]) > 1e-9:
            self.line(*self.start)
        else:
            self.cur = self.start
        return self.segs


def circle(cx, cy, r, ccw=True):
    return Loop(cx + r, cy).arc(cx, cy, TWO_PI if ccw else -TWO_PI).close()


def seg_bounds(segs):
    lo = np.array([np.inf, np.inf])
    hi = -lo
    for s in segs:
        if s[0] == 0:
            pts = [(s[1], s[2]), (s[3], s[4])]
        else:
            cx, cy, r, a0, da = s[1:6]
            angs = [a0, a0 + da]
            a, b = min(angs), max(angs)
            k = math.ceil(a / (math.pi / 2))
            while k * math.pi / 2 <= b:
                angs.append(k * math.pi / 2)
                k += 1
            pts = [(cx + r * math.cos(t), cy + r * math.sin(t)) for t in angs]
        for p in pts:
            lo = np.minimum(lo, p)
            hi = np.maximum(hi, p)
    return lo, hi


# ------------------------------------------------------------------------------------------------
# primitive / shape bookkeeping
# ------------------------------------------------------------------------------------------------
class Builder:
    def __init__(self):
        self.prims = []      # 20-float records
        self.segs = []       # 8-float records
        self.shapes = []     # manifest dicts
        self.prim_bounds = {}  # shape id -> list of (kind, data) bounds in shape-local, union prims only

    def prim(self, M, typ, params, op=UNION, profile=None):
        """M: 4x4 shape-local -> primitive-local. Returns bound in shape-local (for union prims)."""
        first, count = 0, 0
        if profile is not None:
            first = len(self.segs)
            self.segs.extend(profile)
            count = len(profile)
        p = list(params) + [0.0] * (4 - len(params))
        rec = xf12(M) + [typ, first, count] + p + [op]
        assert len(rec) == 20
        self.prims.append(rec)
        Minv = inv(M)
        # bound in primitive-local, then expressed in shape-local
        if typ == EXTRUDE:
            lo, hi = seg_bounds(profile)
            return ("box", Minv, np.array([lo[0], lo[1], -p[0]]), np.array([hi[0], hi[1], p[0]]))
        if typ == REVOLVE:
            lo, hi = seg_bounds(profile)
            rmax = max(abs(hi[0]), 0.0)
            return ("cyl", Minv, rmax, lo[1], hi[1])
        if typ == BOX:
            b = np.array(p[:3])
            return ("box", Minv, -b, b)
        if typ == CYLINDER:
            return ("cyl", Minv, p[0], -p[1], p[1])
        raise ValueError(typ)

    def exact_shape(self, name, prim_specs):
        sid = len(self.shapes)
        start = len(self.prims)
        bounds = []
        nsub = 0
        for spec in prim_specs:
            b = self.prim(**spec)
            if spec.get("op", UNION) == UNION:
                bounds.append(b)
            else:
                nsub += 1
        n = len(self.prims) - start
        lo, hi = bounds_aabb(bounds, np.eye(4))
        self.shapes.append({"id": sid, "kind": "exact", "aabb": [[r6(v) for v in lo], [r6(v) for v in hi]],
                            "prims": [start, n],
                            "stats": {"name": name, "prims": n, "subtract": nsub,
                                      "segs": int(sum(self.prims[start + i][14] for i in range(n)))}})
        self.prim_bounds[sid] = bounds
        return sid


def bounds_aabb(bounds, X):
    """AABB of the union of primitive bounds after applying the 4x4 X (shape-local -> target)."""
    lo = np.full(3, np.inf)
    hi = -lo
    for b in bounds:
        if b[0] == "box":
            _, Minv, blo, bhi = b
            A = X @ Minv
            corners = np.array([[x, y, z] for x in (blo[0], bhi[0]) for y in (blo[1], bhi[1])
                                for z in (blo[2], bhi[2])])
            pts = corners @ A[:3, :3].T + A[:3, 3]
            lo = np.minimum(lo, pts.min(0))
            hi = np.maximum(hi, pts.max(0))
        else:  # cylinder around prim-local z, radius r, z in [z0,z1]
            _, Minv, r, z0, z1 = b
            A = X @ Minv
            ax = A[:3, :3] @ np.array([0, 0, 1.0])
            for z in (z0, z1):
                c = A[:3, :3] @ np.array([0, 0, z]) + A[:3, 3]
                e = r * np.sqrt(np.maximum(0.0, 1.0 - ax * ax))
                lo = np.minimum(lo, c - e)
                hi = np.maximum(hi, c + e)
    return lo, hi


# ------------------------------------------------------------------------------------------------
# torus knot grid shape
# ------------------------------------------------------------------------------------------------
def torus_knot_curve(P, Q, R, a, n):
    t = np.linspace(0.0, TWO_PI, n, endpoint=False)
    r = R + a * np.cos(Q * t)
    return np.stack([r * np.cos(P * t), r * np.sin(P * t), -a * np.sin(Q * t)], 1)


def polyline_tube_sdf(pts, curve, tube, chunk=4096):
    """min distance to a closed polyline's vertices (dense) minus tube radius."""
    out = np.empty(len(pts))
    c2 = (curve * curve).sum(1)
    for i in range(0, len(pts), chunk):
        p = pts[i:i + chunk]
        d2 = (p * p).sum(1)[:, None] + c2[None, :] - 2.0 * p @ curve.T
        out[i:i + chunk] = np.sqrt(np.maximum(d2.min(1), 0.0))
    return out - tube


def build_grid(params, h):
    P, Q, R, a, tube = params["p"], params["q"], params["R"], params["a"], params["tube"]
    curve = torus_knot_curve(P, Q, R, a, int(params["samples"]))
    ext = np.array([R + a + tube, R + a + tube, a + tube])
    aabb = (-ext, ext)
    band = 4.0 * h
    origin = np.floor((aabb[0] - band - h) / h) * h
    nb = np.ceil((aabb[1] + band + h - origin) / (8 * h)).astype(int)
    ns = nb * 8 + 1
    gx = origin[0] + h * np.arange(ns[0])
    gy = origin[1] + h * np.arange(ns[1])
    gz = origin[2] + h * np.arange(ns[2])
    X, Y, Z = np.meshgrid(gx, gy, gz, indexing="ij")
    pts = np.stack([X.ravel(), Y.ravel(), Z.ravel()], 1)
    # only compute exactly near the curve; elsewhere coarse (clamped anyway beyond band)
    coarse = curve[::16]
    dc = polyline_tube_sdf(pts, coarse, tube)
    lat = dc.copy()
    near = dc < band + 4 * h + 2.0
    lat[near] = polyline_tube_sdf(pts[near], curve, tube)
    lat = lat.reshape(ns[0], ns[1], ns[2])           # [x,y,z]

    # coarse cells, x fastest then y then z
    cells = []
    for cz in range(nb[2]):
        for cy in range(nb[1]):
            for cx in range(nb[0]):
                cells.append((cx, cy, cz))
    centers = np.array([origin + (np.array(c) + 0.5) * 8 * h for c in cells])
    cdist = polyline_tube_sdf(centers, curve, tube)
    bmap = np.zeros((len(cells), 2), np.float32)
    bricks = []
    for k, (cx, cy, cz) in enumerate(cells):
        blk = lat[cx * 8:cx * 8 + 9, cy * 8:cy * 8 + 9, cz * 8:cz * 8 + 9]
        if np.abs(blk).min() < band:
            bmap[k] = (len(bricks), cdist[k])
            bricks.append(blk)
        else:
            bmap[k] = (-1, cdist[k])
    nbr = len(bricks)
    W, H = 9 * 32, 9 * 32
    D = 9 * max(1, math.ceil(nbr / 1024))
    atlas = np.zeros((D, H, W), np.uint8)              # [z,y,x], x fastest in memory
    for i, blk in enumerate(bricks):
        bx, by, bz = i % 32, (i // 32) % 32, i // 1024
        q = np.round(np.clip(blk / band, -1.0, 1.0) * 127.5 + 127.5).astype(np.uint8)
        atlas[bz * 9:bz * 9 + 9, by * 9:by * 9 + 9, bx * 9:bx * 9 + 9] = q.transpose(2, 1, 0)
    return dict(aabb=aabb, origin=origin, nb=nb, band=band, bmap=bmap, atlas=atlas, nbricks=nbr,
                lattice=lat, curve=curve)


# ------------------------------------------------------------------------------------------------
# the model
# ------------------------------------------------------------------------------------------------
I4 = np.eye(4)
# shape-local -> prim-local permutation used for "axis along shape-local X": q = (Y, Z, X)
AX_X = rows([0, 1, 0], [0, 0, 1], [1, 0, 0])


def make(out, h):
    B = Builder()

    # --- S0 base plate: EXTRUDE, outer with CCW corner arcs + CW notch, 2 circle holes + slot ---
    outer = (Loop(-135, -100).line(135, -100).arc(135, -85, math.pi / 2).line(150, 85)
             .arc(135, 85, math.pi / 2).line(20, 100).arc(0, 100, -math.pi)       # CW notch
             .line(-135, 100).arc(-135, 85, math.pi / 2).line(-150, -85)
             .arc(-135, -85, math.pi / 2).close())
    slot = (Loop(-40, -72).line(40, -72).arc(40, -80, -math.pi).line(-40, -88)
            .arc(-40, -80, -math.pi).close())
    base_prof = outer + circle(-100, -60, 10, True) + circle(100, -60, 10, False) + slot
    s_base = B.exact_shape("base-plate", [dict(M=I4, typ=EXTRUDE, params=[10.0], profile=base_prof)])

    s_foot = B.exact_shape("foot", [dict(M=I4, typ=CYLINDER, params=[12.0, 5.0])])
    s_rail = B.exact_shape("rail", [dict(M=I4, typ=BOX, params=[140.0, 10.0, 6.0, 2.0])])

    # --- S3 column: L bracket EXTRUDE (concave, CW fillet), prim frame rotated + translated ------
    lprof = (Loop(0, 0).line(40, 0).line(40, 15).line(28, 15).arc(28, 23, -math.pi / 2)
             .line(20, 175).arc(15, 175, math.pi / 2).line(5, 180).arc(5, 175, math.pi / 2).close())
    # q = (-Y, Z + 90, -X): profile x -> shape -Y, profile y -> shape Z (+90 offset), extrude along X
    M_col = rows([0, -1, 0], [0, 0, 1], [-1, 0, 0])
    M_col[:3, 3] = (0, 90, 0)
    s_col = B.exact_shape("column", [dict(M=M_col, typ=EXTRUDE, params=[30.0], profile=lprof)])

    s_beam = B.exact_shape("beam", [dict(M=I4, typ=BOX, params=[80.0, 10.0, 10.0, 0.0])])
    s_window = B.exact_shape("window", [dict(M=I4, typ=BOX, params=[79.5, 2.0, 60.0, 1.0])])
    s_trim = B.exact_shape("trim-strip", [dict(M=I4, typ=BOX, params=[130.0, 1.5, 5.0, 0.5])])

    # --- S7 saddle: rounded box minus 4 vertical bores, an X through-bore and a top keyway -------
    sad = [dict(M=I4, typ=BOX, params=[70.0, 50.0, 15.0, 3.0])]
    for sx in (-55, 55):
        for sy in (-35, 35):
            sad.append(dict(M=T(-sx, -sy, 0), typ=CYLINDER, params=[6.0, 16.0], op=SUBTRACT))
    sad.append(dict(M=AX_X, typ=CYLINDER, params=[8.0, 72.0], op=SUBTRACT))
    sad.append(dict(M=T(0, 0, -15), typ=BOX, params=[72.0, 4.0, 2.0, 0.0], op=SUBTRACT))
    s_saddle = B.exact_shape("saddle", sad)

    # --- S8 platter: full REVOLVE, stepped, CW fillet, chamfer line, CCW boss fillet ------------
    W = 60.0
    pprof = (Loop(-W, 0).line(46, 0).line(46, 5).arc(49, 5, -math.pi / 2).line(60, 8).line(60, 25)
             .line(57, 28).line(15, 28).line(15, 31).arc(12, 31, math.pi / 2).line(-W, 34).close())
    s_platter = B.exact_shape("platter", [dict(M=I4, typ=REVOLVE, params=[TWO_PI], profile=pprof)])

    # --- S9 slotted bolt head: cylinder minus box -------------------------------------------------
    s_bolt = B.exact_shape("bolt", [dict(M=I4, typ=CYLINDER, params=[5.0, 3.0]),
                                    dict(M=T(0, 0, -3), typ=BOX, params=[6.0, 0.8, 1.2, 0.0], op=SUBTRACT)])

    # --- S10 guard: partial REVOLVE 270 deg, rotated so the gap faces -Y --------------------------
    gprof = Loop(66, 0).line(69, 0).line(69, 20).arc(67.5, 20, math.pi).close()
    s_guard = B.exact_shape("guard", [dict(M=Rz(45), typ=REVOLVE, params=[1.5 * math.pi], profile=gprof)])

    # --- S11 handwheel (axis = shape-local X) ------------------------------------------------------
    hw = [dict(M=AX_X, typ=CYLINDER, params=[22.0, 3.0]),
          dict(M=AX_X, typ=CYLINDER, params=[7.0, 8.0])]
    Mpin = AX_X.copy()
    Mpin[:3, 3] = (0, -18, -6)
    hw.append(dict(M=Mpin, typ=CYLINDER, params=[2.5, 8.0]))
    for ang in (30, 150, 270):
        cy, cz = 12 * math.cos(math.radians(ang)), 12 * math.sin(math.radians(ang))
        Mh = AX_X.copy()
        Mh[:3, 3] = (-cy, -cz, 0)
        hw.append(dict(M=Mh, typ=CYLINDER, params=[4.0, 5.0], op=SUBTRACT))
    s_wheel = B.exact_shape("handwheel", hw)

    # --- S12 grid: torus knot -----------------------------------------------------------------------
    kp = {"p": 2, "q": 3, "R": 28.0, "a": 8.0, "tube": 4.5, "samples": 8192}
    g = build_grid(kp, h)
    s_knot = len(B.shapes)
    nb_cells = int(np.prod(g["nb"]))
    B.shapes.append({"id": s_knot, "kind": "grid",
                     "aabb": [[r6(v) for v in g["aabb"][0]], [r6(v) for v in g["aabb"][1]]],
                     "grid": {"h": h, "origin": [r6(v) for v in g["origin"]],
                              "bricks": [int(v) for v in g["nb"]], "bmapOffset": 0, "band": g["band"]},
                     "stats": {"name": "torus-knot", "bricks": g["nbricks"], "cells": nb_cells,
                               "analytic": {"type": "torusKnot", "p": kp["p"], "q": kp["q"], "R": kp["R"],
                                            "a": kp["a"], "tube": kp["tube"]}}})

    # --- materials ------------------------------------------------------------------------------------
    mats = [
        ("gray-paint", "#9a9c9e", 0.0, 0.45, 0.30, 0.0, 0.0),
        ("red-trim", "#b4161e", 0.0, 0.38, 0.50, 0.0, 0.0),
        ("machined-steel", "#c9cbcd", 1.0, 0.22, 0.0, 0.05, 0.0),
        ("black-oxide", "#232427", 0.7, 0.42, 0.0, 0.0, 0.0),
        ("dark-gray-paint", "#45484c", 0.0, 0.50, 0.20, 0.0, 0.0),
        ("cast-iron-raw", "#5e5d5a", 0.6, 0.78, 0.0, 0.35, 0.0),
        ("polycarbonate", "#dfe8ec", 0.0, 0.05, 1.0, 0.0, 0.9),
        ("brass", "#c9a24a", 1.0, 0.30, 0.0, 0.0, 0.0),
        ("rubber", "#1c1c1c", 0.0, 0.90, 0.0, 0.1, 0.0),
    ]
    materials = [{"id": i, "name": n, "baseColor": c, "metalness": m, "roughness": r, "clearcoat": cc,
                  "noise": nz, "transmission": tr} for i, (n, c, m, r, cc, nz, tr) in enumerate(mats)]
    MAT = {m["name"]: m["id"] for m in materials}

    # --- groups ----------------------------------------------------------------------------------------
    groups = [
        {"id": 0, "name": "frame", "parent": -1, "axis": {"type": "fixed"}},
        {"id": 1, "name": "X", "parent": 0,
         "axis": {"type": "linear", "origin": [0, 0, 0], "dir": [1, 0, 0], "range": [-60, 60], "home": 0,
                  "label": "Slide X"}},
        {"id": 2, "name": "C", "parent": 1,
         "axis": {"type": "rotary", "origin": [0, 0, 72], "dir": [0, 0, 1], "range": [-180, 180], "home": 0,
                  "label": "Platter C"}},
        {"id": 3, "name": "W", "parent": 1,
         "axis": {"type": "rotary", "origin": [78, 0, 57], "dir": [1, 0, 0], "range": [-360, 360], "home": 0,
                  "label": "Handwheel W"}},
    ]

    def group_mat(gid, values=None):
        values = values or {}
        gg = groups[gid]
        ax = gg["axis"]
        v = values.get(gid, ax.get("home", 0.0))
        if ax["type"] == "linear":
            m = T(*(np.array(ax["dir"], float) * v))
        elif ax["type"] == "rotary":
            o = ax["origin"]
            m = T(*o) @ R_axis(ax["dir"], v) @ T(-o[0], -o[1], -o[2])
        else:
            m = np.eye(4)
        return m if gg["parent"] < 0 else group_mat(gg["parent"], values) @ m

    # --- instances ---------------------------------------------------------------------------------------
    insts = []

    def add(name, path, shape, group, mat, X):
        insts.append(dict(name=name, path=path, shape=shape, group=group, material=MAT[mat], X=X))

    add("base-plate", "/test/frame/base-plate", s_base, 0, "cast-iron-raw", T(0, 0, 20))
    for i, (x, y) in enumerate([(-130, -80), (130, -80), (130, 80), (-130, 80)]):
        add(f"foot-{i + 1}", f"/test/frame/foot-{i + 1}", s_foot, 0, "rubber", T(x, y, 5))
    for i, y in enumerate((-40, 40)):
        add(f"rail-{i + 1}", f"/test/frame/rail-{i + 1}", s_rail, 0, "machined-steel", T(0, y, 36))
    for i, x in enumerate((-110, 110)):
        add(f"column-{i + 1}", f"/test/frame/column-{i + 1}", s_col, 0, "gray-paint", T(x, 95, 120))
    add("beam", "/test/frame/beam", s_beam, 0, "red-trim", T(0, 85, 200))
    add("window", "/test/frame/window", s_window, 0, "polycarbonate", T(0, 85, 120))
    add("trim-strip", "/test/frame/trim-strip", s_trim, 0, "red-trim", T(0, -101.5, 20))
    add("saddle", "/test/slide/saddle", s_saddle, 1, "gray-paint", T(0, 0, 57))
    add("guard", "/test/slide/guard", s_guard, 1, "dark-gray-paint", T(0, 0, 72))
    add("platter", "/test/slide/platter/platter", s_platter, 2, "machined-steel", T(0, 0, 72))
    for k in range(8):
        ang = 22.5 + 45 * k
        c, s = math.cos(math.radians(ang)), math.sin(math.radians(ang))
        add(f"bolt-{k + 1}", f"/test/slide/platter/bolt-{k + 1}", s_bolt, 2, "black-oxide",
            T(48 * c, 48 * s, 103) @ Rz(ang))
    add("torus-knot", "/test/slide/platter/torus-knot", s_knot, 2, "brass", T(0, 0, 114) @ Rz(10))
    add("handwheel", "/test/slide/handwheel", s_wheel, 3, "machined-steel", T(78, 0, 57))

    instances = []
    blo, bhi = np.full(3, np.inf), np.full(3, -np.inf)
    for i, it in enumerate(insts):
        sid = it["shape"]
        if sid in B.prim_bounds:
            llo, lhi = bounds_aabb(B.prim_bounds[sid], it["X"])
            wlo, whi = bounds_aabb(B.prim_bounds[sid], group_mat(it["group"]) @ it["X"])
        else:
            sh = B.shapes[sid]
            bb = ("box", np.eye(4), np.array(sh["aabb"][0]), np.array(sh["aabb"][1]))
            llo, lhi = bounds_aabb([bb], it["X"])
            wlo, whi = bounds_aabb([bb], group_mat(it["group"]) @ it["X"])
        blo, bhi = np.minimum(blo, wlo), np.maximum(bhi, whi)
        instances.append({"id": i, "name": it["name"], "path": it["path"], "shape": sid, "group": it["group"],
                          "material": it["material"], "xf": [r6(v) for v in xf12(it["X"])],
                          "aabb": [[r6(v) for v in wlo], [r6(v) for v in whi]],
                          "aabbLocal": [[r6(v) for v in llo], [r6(v) for v in lhi]]})

    # --- binary ----------------------------------------------------------------------------------------
    def pad16(b):
        return b + b"\0" * ((-len(b)) % 16)

    prims = np.asarray(B.prims, dtype="<f4")
    segs = np.asarray(B.segs, dtype="<f4")
    bmap = np.asarray(g["bmap"], dtype="<f4")
    atlas = np.ascontiguousarray(g["atlas"])
    blob = b""
    sections = {}
    off = len(blob)
    blob = pad16(blob + prims.tobytes())
    sections["prims"] = {"offset": off, "count": len(prims), "stride": 80}
    off = len(blob)
    blob = pad16(blob + segs.tobytes())
    sections["segs"] = {"offset": off, "count": len(segs), "stride": 32}
    off = len(blob)
    blob = pad16(blob + bmap.tobytes())
    sections["bmap"] = {"offset": off, "count": len(bmap), "stride": 8}
    off = len(blob)
    blob = pad16(blob + atlas.tobytes())
    D, H, Wd = atlas.shape
    sections["atlas"] = {"offset": off, "bytes": int(atlas.size), "dims": [Wd, H, D]}

    manifest = {"schema": "stepsdf/1", "model": "mini-machine", "displayName": "Synthetic test entry",
                "source": {"file": "synthetic", "sha256": ""}, "units": "mm", "upAxis": "Z",
                "bbox": {"min": [r6(v) for v in blo], "max": [r6(v) for v in bhi]},
                "sections": sections, "materials": materials, "groups": groups,
                "shapes": B.shapes, "instances": instances}

    # grid accuracy vs analytic at random points in the band (decoded trilinear vs exact)
    rng = np.random.default_rng(1)
    pts = g["aabb"][0] + (g["aabb"][1] - g["aabb"][0]) * rng.random((40000, 3))
    exact = polyline_tube_sdf(pts, g["curve"], kp["tube"])
    sel = np.abs(exact) < g["band"] * 0.9
    pts, exact = pts[sel][:8000], exact[sel][:8000]
    lat = g["lattice"]
    gq = np.round(np.clip(lat / g["band"], -1, 1) * 127.5 + 127.5)
    gd = (gq - 127.5) / 127.5 * g["band"]
    u = (pts - g["origin"]) / h
    i0 = np.floor(u).astype(int)
    t = u - i0
    acc = np.zeros(len(pts))
    for dx in (0, 1):
        for dy in (0, 1):
            for dz in (0, 1):
                w = (t[:, 0] if dx else 1 - t[:, 0]) * (t[:, 1] if dy else 1 - t[:, 1]) * (t[:, 2] if dz else 1 - t[:, 2])
                acc += w * gd[i0[:, 0] + dx, i0[:, 1] + dy, i0[:, 2] + dz]
    err = np.abs(acc - exact)

    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "sdf.bin"), "wb") as f:
        f.write(blob)
    with open(os.path.join(out, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=1)
    write_kinematics(out, manifest)
    report = {"schema": "stepsdf/1", "model": "mini-machine", "synthetic": True,
              "counts": {"shapes": len(B.shapes), "instances": len(instances), "groups": len(groups),
                         "materials": len(materials), "prims": len(prims), "segs": len(segs),
                         "bmapCells": len(bmap), "bricks": g["nbricks"]},
              "grid": {"h": h, "band": g["band"], "atlasDims": [Wd, H, D], "atlasBytes": int(atlas.size)},
              "accuracy": {"gridDecodeVsAnalytic": {"points": int(len(err)), "maxAbs": float(err.max()),
                                                    "rms": float(np.sqrt((err ** 2).mean()))}},
              "sdfBinBytes": len(blob)}
    with open(os.path.join(out, "report.json"), "w") as f:
        json.dump(report, f, indent=1)
    with open(os.path.join(out, "REPORT.md"), "w") as f:
        f.write("# mini-machine — Synthetic test entry\n\n"
                "Generated by `viewer/tools/make-test-entry.py` (no CAD source).\n\n"
                f"- shapes {len(B.shapes)} (exact {len(B.shapes) - 1}, grid 1), instances {len(instances)}, "
                f"groups {len(groups)}, materials {len(materials)}\n"
                f"- prims {len(prims)}, segs {len(segs)}, bmap cells {len(bmap)}, bricks {g['nbricks']}, "
                f"atlas {Wd}x{H}x{D}\n"
                f"- grid h = {h} mm, band = {g['band']} mm; decoded vs analytic torus knot: "
                f"max {err.max():.3f} mm, rms {np.sqrt((err ** 2).mean()):.3f} mm\n"
                f"- sdf.bin {len(blob)} bytes\n")
    with open(os.path.join(out, "NOTICE.txt"), "w") as f:
        f.write("Synthetic test entry generated by viewer/tools/make-test-entry.py.\n"
                "It contains no manufacturer CAD data and is covered by the repository LICENSE (MIT).\n")
    print(f"wrote {out}: {len(B.shapes)} shapes, {len(instances)} instances, {len(prims)} prims, "
          f"{len(segs)} segs, {len(bmap)} cells, {g['nbricks']} bricks, sdf.bin {len(blob)} B; "
          f"grid decode err max {err.max():.3f} rms {np.sqrt((err ** 2).mean()):.3f}")



def write_kinematics(out, manifest):
    """kinematics.json mirror (SPEC "Kinematics"): links == groups, one joint per non-root group.
    Rotary joints spanning >= 720 deg are 'continuous', other rotary 'revolute', linear 'prismatic'.
    Limits/origin stay in mm/deg (library JSON units)."""
    groups = {g["id"]: g for g in manifest["groups"]}
    links, joints = [], []
    for g in manifest["groups"]:
        parent = groups.get(g["parent"])
        links.append({"name": g["name"], "parent": parent["name"] if parent else None,
                      "instances": [i["id"] for i in manifest["instances"] if i["group"] == g["id"]]})
        ax = g.get("axis", {"type": "fixed"})
        if ax["type"] == "fixed" or parent is None:
            continue
        lo, hi = ax["range"]
        jt = "prismatic" if ax["type"] == "linear" else ("continuous" if hi - lo >= 720 else "revolute")
        joints.append({"name": g["name"], "type": jt, "parent": parent["name"], "child": g["name"],
                       "origin": ax.get("origin", [0, 0, 0]), "axis": ax["dir"],
                       "limit": {"lower": lo, "upper": hi}, "home": ax.get("home", 0),
                       "label": ax.get("label", g["name"]),
                       "fit": {"method": "synthetic (exact by construction)", "residual": 0.0}})
    with open(os.path.join(out, "kinematics.json"), "w") as f:
        json.dump({"schema": "stepsdf-kinematics/1", "model": manifest["model"], "links": links, "joints": joints}, f, indent=1)

if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", default=os.path.join(ROOT, "library", "mini-machine"))
    ap.add_argument("--h", type=float, default=1.0)
    a = ap.parse_args()
    make(a.out, a.h)
