#!/usr/bin/env python3
"""Validate a stepsdf/1 library entry (docs/SPEC.md) and sanity-check its SDFs on the CPU.

Usage: python3 viewer/tools/check-entry.py library/<id> [--points 3000] [--max-shapes 400]
                                           [--seed 0] [--xcheck] [--quiet]

Structure checks: manifest keys, section offsets/sizes/alignment, prim records (type, op, rigid M,
segment ranges), segment loops closed (chained, tol 1e-4), arcs y-monotone (GPU assumption),
revolve profiles without segments on r=0, shape/grid bookkeeping (bmap range, atlas indices,
origin alignment, grid box covers aabb), groups (parents, unit dirs), instances (ids, rigid xf,
aabbLocal/aabb consistent with shape aabb + group transform at home).
SDF checks (vectorised numpy reference of the SPEC formulas): per shape inside-fraction in its
aabb, no solid outside its aabb, Lipschitz ratio, projection test p - d*grad(d) lands on the surface
(exactness); grid shapes: shared brick faces identical, empty-cell sign continuity, centerDist vs
decoded, and decoded vs analytic when shape.stats.analytic is present (synthetic entries).
--xcheck additionally compares against pipeline/sdfeval.py if it can be imported.
Exit code 1 if any ERROR was reported.
"""
import argparse
import json
import math
import os
import sys

import numpy as np

TWO_PI = 2.0 * math.pi
ERRORS = []
BROKEN_PRIMS = set()   # prim indices with structural errors
BROKEN_SHAPES = set()  # shape ids that cannot be evaluated safely
WARNS = []
QUIET = False


def err(msg):
    ERRORS.append(msg)
    print("ERROR:", msg)


def warn(msg):
    WARNS.append(msg)
    if not QUIET or len(WARNS) <= 20:
        print("warn: ", msg)


def info(msg):
    print(msg)


# ------------------------------------------------------------------------------------------------
# reference evaluator
# ------------------------------------------------------------------------------------------------
def apply(m34, p):
    m = np.asarray(m34, np.float64).reshape(3, 4)
    return p @ m[:, :3].T + m[:, 3]


def mat4(m34):
    m = np.eye(4)
    m[:3, :4] = np.asarray(m34, np.float64).reshape(3, 4)
    return m


def inv4(m):
    o = np.eye(4)
    o[:3, :3] = m[:3, :3].T
    o[:3, 3] = -m[:3, :3].T @ m[:3, 3]
    return o


def rot4(origin, d, deg):
    d = np.asarray(d, float)
    d = d / np.linalg.norm(d)
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    x, y, z = d
    r = np.array([[c + x * x * (1 - c), x * y * (1 - c) - z * s, x * z * (1 - c) + y * s],
                  [y * x * (1 - c) + z * s, c + y * y * (1 - c), y * z * (1 - c) - x * s],
                  [z * x * (1 - c) - y * s, z * y * (1 - c) + x * s, c + z * z * (1 - c)]])
    m = np.eye(4)
    m[:3, :3] = r
    o = np.asarray(origin, float)
    m[:3, 3] = o - r @ o
    return m


class Profile:
    """Pre-split segment arrays for vectorised 2D signed distance."""

    def __init__(self, segs):
        segs = np.asarray(segs, np.float64).reshape(-1, 8)
        L = segs[np.round(segs[:, 0]) == 0]
        A = segs[np.round(segs[:, 0]) == 1]
        self.L = L[:, 1:5]
        self.A = A[:, 1:6]
        # y-monotone pieces of arcs for the crossing test: (cx, cy, r, lo, hi)
        pcs = []
        for cx, cy, r, a0, da in self.A:
            lo, hi = (a0, a0 + da) if da >= 0 else (a0 + da, a0)
            k = math.ceil((lo - math.pi / 2) / math.pi)
            b = [lo]
            while True:
                c = math.pi / 2 + k * math.pi
                if c >= hi:
                    break
                if c > lo:
                    b.append(c)
                k += 1
            b.append(hi)
            for i in range(len(b) - 1):
                pcs.append((cx, cy, r, b[i], b[i + 1]))
        self.P = np.array(pcs, np.float64).reshape(-1, 5)

    def sdf(self, q, chunk=1 << 21):
        n = len(q)
        out = np.empty(n)
        ns = max(1, len(self.L) + len(self.A) + len(self.P))
        step = max(1, chunk // ns)
        for i in range(0, n, step):
            out[i:i + step] = self._sdf(q[i:i + step])
        return out

    def _sdf(self, q):
        px, py = q[:, 0:1], q[:, 1:2]
        dmin = np.full(len(q), np.inf)
        cross = np.zeros(len(q), np.int64)
        if len(self.L):
            x0, y0, x1, y1 = (self.L[:, i][None, :] for i in range(4))
            ex, ey = x1 - x0, y1 - y0
            l2 = ex * ex + ey * ey
            t = np.clip(((px - x0) * ex + (py - y0) * ey) / np.where(l2 > 0, l2, 1.0), 0, 1)
            d = np.hypot(px - (x0 + t * ex), py - (y0 + t * ey))
            dmin = np.minimum(dmin, d.min(1))
            ylo, yhi = np.minimum(y0, y1), np.maximum(y0, y1)
            with np.errstate(divide="ignore", invalid="ignore"):
                xi = x0 + (py - y0) * ex / ey
            m = (yhi > ylo) & (py >= ylo) & (py < yhi) & (xi > px)
            cross += m.sum(1)
        if len(self.A):
            cx, cy, r, a0, da = (self.A[:, i][None, :] for i in range(5))
            vx, vy = px - cx, py - cy
            rr = np.hypot(vx, vy)
            ang = np.arctan2(vy, vx)
            s0 = np.where(da < 0, a0 + da, a0)
            on = np.mod(ang - s0, TWO_PI) <= np.abs(da) + 1e-12
            e0x, e0y = cx + r * np.cos(a0), cy + r * np.sin(a0)
            e1x, e1y = cx + r * np.cos(a0 + da), cy + r * np.sin(a0 + da)
            dend = np.minimum(np.hypot(px - e0x, py - e0y), np.hypot(px - e1x, py - e1y))
            dmin = np.minimum(dmin, np.where(on, np.abs(rr - r), dend).min(1))
        if len(self.P):
            cx, cy, r, lo, hi = (self.P[:, i][None, :] for i in range(5))
            ya, yb = cy + r * np.sin(lo), cy + r * np.sin(hi)
            ylo, yhi = np.minimum(ya, yb), np.maximum(ya, yb)
            side = np.cos(0.5 * (lo + hi))
            hh = np.sqrt(np.maximum(r * r - (py - cy) ** 2, 0))
            xi = cx + np.where(side >= 0, hh, -hh)
            m = (yhi > ylo) & (py >= ylo) & (py < yhi) & (xi > px)
            cross += m.sum(1)
        return np.where(cross & 1, -dmin, dmin)


class Entry:
    def __init__(self, path):
        self.path = path
        with open(os.path.join(path, "manifest.json")) as f:
            self.m = json.load(f)
        with open(os.path.join(path, "sdf.bin"), "rb") as f:
            self.blob = f.read()
        self.profiles = {}

    def load_arrays(self):
        sec = self.m["sections"]
        n = len(self.blob)

        def arr(name, stride_b):
            s = sec.get(name)
            if not s or s.get("count", 0) == 0:
                return np.zeros((0, stride_b // 4), np.float32)
            if s.get("stride", stride_b) != stride_b:
                err(f"section {name}: stride {s.get('stride')} != {stride_b}")
            end = s["offset"] + s["count"] * stride_b
            if s["offset"] < 0 or end > n:
                err(f"section {name}: [{s['offset']},{end}) outside sdf.bin ({n} bytes)")
                return np.zeros((0, stride_b // 4), np.float32)
            if s["offset"] % 16:
                warn(f"section {name}: offset {s['offset']} not 16-byte aligned")
            return np.frombuffer(self.blob, "<f4", s["count"] * stride_b // 4, s["offset"]).reshape(-1, stride_b // 4)

        self.prims = arr("prims", 80)
        self.segs = arr("segs", 32)
        self.bmap = arr("bmap", 8)
        a = sec.get("atlas")
        self.atlas = np.zeros((0, 0, 0), np.uint8)
        if a and a.get("bytes", 0) > 0:
            W, H, D = a["dims"]
            if W != 288 or H != 288 or D % 9:
                err(f"atlas dims {a['dims']} (expect 288 x 288 x 9k)")
            if W * H * D != a["bytes"]:
                err(f"atlas bytes {a['bytes']} != W*H*D {W * H * D}")
            if a["offset"] + W * H * D > n:
                err("atlas section outside sdf.bin")
            else:
                if a["offset"] % 16:
                    warn("atlas offset not 16-byte aligned")
                self.atlas = np.frombuffer(self.blob, np.uint8, W * H * D, a["offset"]).reshape(D, H, W)
        # overlap check between sections
        spans = []
        for k, s in sec.items():
            size = s.get("bytes") if k == "atlas" else s.get("count", 0) * s.get("stride", 0)
            if size:
                spans.append((s["offset"], s["offset"] + size, k))
        spans.sort()
        for (a0, a1, ka), (b0, b1, kb) in zip(spans, spans[1:]):
            if b0 < a1:
                err(f"sections {ka} and {kb} overlap")

    # --- SDF ----------------------------------------------------------------------------------------
    def profile(self, first, count):
        key = (first, count)
        if key not in self.profiles:
            self.profiles[key] = Profile(self.segs[first:first + count])
        return self.profiles[key]

    def prim_sdf(self, pr, p):
        pr = pr.astype(np.float64)
        q = apply(pr[:12], p)
        t = int(round(pr[12]))
        x, y, z = q[:, 0], q[:, 1], q[:, 2]
        if t == 1:
            d = self.profile(int(pr[13]), int(pr[14])).sdf(q[:, :2])
            w = np.abs(z) - pr[15]
            return np.minimum(np.maximum(d, w), 0) + np.hypot(np.maximum(d, 0), np.maximum(w, 0))
        if t == 2:
            prof = self.profile(int(pr[13]), int(pr[14]))
            s = pr[15]
            d2 = prof.sdf(np.stack([np.hypot(x, y), z], 1))
            if s >= TWO_PI - 1e-6:
                return d2
            th = np.mod(np.arctan2(y, x), TWO_PI)
            inw = th <= s
            dps, douts = [], []
            for ca in (0.0, s):
                ex, ey = math.cos(ca), math.sin(ca)
                rp = x * ex + y * ey
                dp = np.abs(-x * ey + y * ex)
                dc = prof.sdf(np.stack([rp, z], 1))
                dps.append(dp)
                douts.append(np.sqrt(np.maximum(dc, 0) ** 2 + dp * dp))
            dout = np.minimum(*douts)
            dcap = np.minimum(*dps)
            din = np.where(d2 < 0, np.maximum(d2, -dcap), d2)
            return np.where(inw, din, dout)
        if t == 3:
            b = pr[15:18]
            rad = pr[18]
            qq = np.abs(q) - b + rad
            return np.linalg.norm(np.maximum(qq, 0), axis=1) + np.minimum(qq.max(1), 0) - rad
        if t == 4:
            dx = np.hypot(x, y) - pr[15]
            dy = np.abs(z) - pr[16]
            return np.minimum(np.maximum(dx, dy), 0) + np.hypot(np.maximum(dx, 0), np.maximum(dy, 0))
        return np.full(len(p), np.inf)

    def exact_sdf(self, start, count, p):
        du = np.full(len(p), np.inf)
        ds = np.full(len(p), np.inf)
        for pr in self.prims[start:start + count]:
            d = self.prim_sdf(pr, p)
            if int(round(pr[19])) == 1:
                ds = np.minimum(ds, d)
            else:
                du = np.minimum(du, d)
        return np.maximum(du, -ds)

    def grid_sdf(self, g, p):
        h, band = float(g["h"]), float(g["band"])
        org = np.asarray(g["origin"], np.float64)
        nb = np.asarray(g["bricks"], np.int64)
        off = int(g["bmapOffset"])
        u = (p - org) / h
        ext = nb * 8
        out = np.empty(len(p))
        ins = np.all((u >= 0) & (u <= ext), 1)
        if (~ins).any():
            c = org + 0.5 * ext * h
            qq = np.abs(p[~ins] - c) - 0.5 * ext * h
            out[~ins] = np.maximum(np.linalg.norm(np.maximum(qq, 0), axis=1), band)
        if ins.any():
            ui = u[ins]
            cell = np.minimum(np.floor(ui / 8).astype(np.int64), nb - 1)
            lin = off + cell[:, 0] + nb[0] * (cell[:, 1] + nb[1] * cell[:, 2])
            idx = self.bmap[lin, 0].astype(np.int64)
            res = self.bmap[lin, 1].astype(np.float64)
            f = idx >= 0
            if f.any():
                i = idx[f]
                loc = ui[f] - cell[f] * 8
                base = np.stack([i % 32, (i // 32) % 32, i // 1024], 1) * 9
                f0 = np.minimum(np.floor(loc).astype(np.int64), 7)
                t = loc - f0
                acc = np.zeros(len(i))
                for dz in (0, 1):
                    for dy in (0, 1):
                        for dx in (0, 1):
                            w = ((t[:, 0] if dx else 1 - t[:, 0]) * (t[:, 1] if dy else 1 - t[:, 1])
                                 * (t[:, 2] if dz else 1 - t[:, 2]))
                            v = self.atlas[base[:, 2] + f0[:, 2] + dz, base[:, 1] + f0[:, 1] + dy,
                                           base[:, 0] + f0[:, 0] + dx]
                            acc += w * (v.astype(np.float64) - 127.5) / 127.5 * band
                res[f] = acc
            out[ins] = res
        return out

    def shape_sdf(self, s, p):
        if s["kind"] == "exact":
            return self.exact_sdf(s["prims"][0], s["prims"][1], p)
        return self.grid_sdf(s["grid"], p)


# ------------------------------------------------------------------------------------------------
# structure validation
# ------------------------------------------------------------------------------------------------
def is_rigid(m34, tol=1e-4):
    r = np.asarray(m34, np.float64).reshape(3, 4)[:, :3]
    return np.abs(r @ r.T - np.eye(3)).max() < tol and np.linalg.det(r) > 0


def seg_ends(s):
    if int(round(s[0])) == 0:
        return np.array(s[1:3], np.float64), np.array(s[3:5], np.float64)
    cx, cy, r, a0, da = (float(v) for v in s[1:6])
    return (np.array([cx + r * math.cos(a0), cy + r * math.sin(a0)]),
            np.array([cx + r * math.cos(a0 + da), cy + r * math.sin(a0 + da)]))


def check_loops(segs, tag, tol=1e-4):
    """Segments must chain end->start; a loop closes when an end returns to the loop start."""
    if len(segs) == 0:
        err(f"{tag}: no segments")
        return 0
    loops = 0
    start = None
    prev_end = None
    worst = 0.0
    for k, s in enumerate(segs):
        a, b = seg_ends(s)
        if start is None:
            start = a
        else:
            gap = float(np.linalg.norm(a - prev_end))
            worst = max(worst, gap)
            if gap > tol:
                err(f"{tag}: segment {k} does not start where segment {k - 1} ends (gap {gap:.2e})")
                return loops
        prev_end = b
        if np.linalg.norm(b - start) <= tol:
            loops += 1
            start = None
    if start is not None:
        err(f"{tag}: last loop not closed (end {prev_end} vs start {start})")
    return loops


def validate(e, max_rep=10):
    m = e.m
    for k in ("schema", "model", "displayName", "source", "units", "upAxis", "bbox", "sections",
              "materials", "groups", "shapes", "instances"):
        if k not in m:
            err(f"manifest missing key '{k}'")
    if m.get("schema") != "stepsdf/1":
        err(f"schema {m.get('schema')!r}")
    if m.get("upAxis") not in ("Z", "Y"):
        err(f"upAxis {m.get('upAxis')!r}")
    e.load_arrays()
    nseg, nprim, ncell = len(e.segs), len(e.prims), len(e.bmap)
    natlas_cap = (e.atlas.shape[0] // 9) * 1024 if e.atlas.size else 0

    # prims
    used_seg = np.zeros(nseg, bool)
    bad = 0
    nonmono = 0
    axis_seg = 0
    nloops = 0
    for i, pr in enumerate(e.prims):
        t = int(round(pr[12]))
        tag = f"prim {i}"
        if t not in (1, 2, 3, 4) or int(round(pr[19])) not in (0, 1) or not np.isfinite(pr).all():
            err(f"{tag}: bad type/op/nonfinite ({t}, {pr[19]})")
            BROKEN_PRIMS.add(i)
            bad += 1
            continue
        if not is_rigid(pr[:12]):
            err(f"{tag}: M not rigid")
        if t in (1, 2):
            a, n = int(round(pr[13])), int(round(pr[14]))
            if a < 0 or n <= 0 or a + n > nseg:
                err(f"{tag}: segment range [{a},{a + n}) outside segs ({nseg})")
                BROKEN_PRIMS.add(i)
                continue
            used_seg[a:a + n] = True
            ss = e.segs[a:a + n].astype(np.float64)
            nloops += check_loops(ss, tag)
            for s in ss:
                st = int(round(s[0]))
                if st == 1:
                    lo, hi = sorted((s[4], s[4] + s[5]))
                    k = math.ceil((lo - math.pi / 2) / math.pi)
                    c = math.pi / 2 + k * math.pi
                    if lo + 1e-6 < c < hi - 1e-6:
                        nonmono += 1
                    if s[3] <= 0:
                        err(f"{tag}: arc with radius {s[3]}")
                elif st != 0:
                    err(f"{tag}: unknown segment type {s[0]}")
                if t == 2 and st == 0 and abs(s[1]) < 1e-9 and abs(s[3]) < 1e-9 and s[2] != s[4]:
                    axis_seg += 1
            if pr[15] <= 0:
                err(f"{tag}: param p/sweep {pr[15]} <= 0")
        elif t == 3:
            if (pr[15:18] <= 0).any() or pr[18] < 0 or pr[18] > pr[15:18].min() + 1e-6:
                err(f"{tag}: bad box params {pr[15:19]}")
        elif t == 4 and (pr[15] <= 0 or pr[16] <= 0):
            err(f"{tag}: bad cylinder params {pr[15:17]}")
    if nonmono:
        warn(f"{nonmono} arcs are not y-monotone (GPU crossing test may assume monotone arcs)")
    if axis_seg:
        warn(f"{axis_seg} revolve profile segments lie on r=0 (SPEC/sdfeval: close through r<0)")
    if nseg and not used_seg.all():
        warn(f"{int((~used_seg).sum())} segments not referenced by any prim")

    # shapes
    shapes = m.get("shapes", [])
    ids = [s["id"] for s in shapes]
    if ids != list(range(len(shapes))):
        warn("shape ids are not 0..N-1 in order")
    used_prims = np.zeros(nprim, bool)
    cells_used = np.zeros(ncell, np.int32)
    for s in shapes:
        tag = f"shape {s['id']}"
        lo, hi = np.asarray(s["aabb"][0]), np.asarray(s["aabb"][1])
        if not (lo <= hi).all():
            err(f"{tag}: aabb min > max")
        if s["kind"] == "exact":
            a, n = s["prims"]
            if a < 0 or n <= 0 or a + n > nprim:
                err(f"{tag}: prims [{a},{a + n}) outside ({nprim})")
                BROKEN_SHAPES.add(s["id"])
                continue
            used_prims[a:a + n] = True
            if any(j in BROKEN_PRIMS for j in range(a, a + n)):
                BROKEN_SHAPES.add(s["id"])
            if all(int(round(pr[19])) == 1 for pr in e.prims[a:a + n]):
                err(f"{tag}: only subtract prims")
        elif s["kind"] == "grid":
            g = s["grid"]
            nb = np.asarray(g["bricks"], int)
            h, band = float(g["h"]), float(g["band"])
            k0 = int(g["bmapOffset"])
            K = int(np.prod(nb))
            if k0 < 0 or k0 + K > ncell:
                err(f"{tag}: bmap [{k0},{k0 + K}) outside ({ncell})")
                BROKEN_SHAPES.add(s["id"])
                continue
            cells_used[k0:k0 + K] += 1
            idx = e.bmap[k0:k0 + K, 0]
            if ((idx >= 0) & (idx >= natlas_cap)).any():
                err(f"{tag}: atlas index beyond atlas capacity {natlas_cap}")
                BROKEN_SHAPES.add(s["id"])
            if (idx != np.round(idx)).any() or ((idx < 0) & (idx != -1)).any():
                err(f"{tag}: non-integer / invalid atlas indices")
            if abs(band - 4 * h) > 1e-6 * max(1, h):
                warn(f"{tag}: band {band} != 4h ({4 * h})")
            org = np.asarray(g["origin"], float)
            if np.abs(org / h - np.round(org / h)).max() > 1e-3:
                warn(f"{tag}: grid origin not aligned to h")
            gmax = org + nb * 8 * h
            if (org > lo + 1e-6).any() or (gmax < hi - 1e-6).any():
                err(f"{tag}: grid box {org}..{gmax} does not cover aabb {lo}..{hi}")
            elif (org > lo - band + 1e-6).any() or (gmax < hi + band - 1e-6).any():
                warn(f"{tag}: grid box margin around aabb smaller than band")
        else:
            err(f"{tag}: unknown kind {s['kind']}")
    if nprim and not used_prims.all():
        warn(f"{int((~used_prims).sum())} prims not referenced by a shape")
    if (cells_used > 1).any():
        err("bmap cell ranges of grid shapes overlap")
    allidx = e.bmap[:, 0][e.bmap[:, 0] >= 0].astype(np.int64)
    if len(np.unique(allidx)) != len(allidx):
        err("an atlas brick is referenced by more than one cell")

    # groups
    groups = {g["id"]: g for g in m.get("groups", [])}
    if 0 not in groups or groups[0].get("axis", {}).get("type") != "fixed" or groups[0].get("parent", -1) != -1:
        err("group 0 must be the fixed root 'frame' with parent -1")
    for g in groups.values():
        ax = g.get("axis", {})
        t = ax.get("type")
        if t not in ("fixed", "linear", "rotary"):
            err(f"group {g['id']}: axis type {t}")
        if g["id"] != 0:
            seen = set()
            p = g["id"]
            while p != -1 and p is not None:
                if p in seen or p not in groups:
                    err(f"group {g['id']}: broken/cyclic parent chain")
                    break
                seen.add(p)
                p = groups[p].get("parent", -1)
        if t in ("linear", "rotary"):
            for k in ("dir", "range", "home") + (("origin",) if t == "rotary" else ()):
                if k not in ax:
                    err(f"group {g['id']}: axis missing '{k}'")
            if "dir" in ax and abs(np.linalg.norm(ax["dir"]) - 1) > 1e-4:
                err(f"group {g['id']}: dir not unit")
            if "range" in ax and "home" in ax and not (ax["range"][0] <= ax["home"] <= ax["range"][1]):
                warn(f"group {g['id']}: home outside range")

    def gmat(gid, values=None):
        values = values or {}
        g = groups[gid]
        ax = g.get("axis", {"type": "fixed"})
        v = values.get(gid, ax.get("home", 0.0))
        if ax["type"] == "linear":
            l = np.eye(4)
            l[:3, 3] = np.asarray(ax["dir"], float) * v
        elif ax["type"] == "rotary":
            l = rot4(ax.get("origin", [0, 0, 0]), ax["dir"], v)
        else:
            l = np.eye(4)
        par = g.get("parent", -1)
        return l if par is None or par < 0 else gmat(par, values) @ l

    e.gmat = gmat
    e.m_groups = groups

    # materials
    mids = {mt["id"] for mt in m.get("materials", [])}
    for mt in m.get("materials", []):
        for k in ("name", "baseColor", "metalness", "roughness", "clearcoat", "noise", "transmission"):
            if k not in mt:
                warn(f"material {mt.get('id')}: missing '{k}'")

    # instances
    sh = {s["id"]: s for s in shapes}
    blo, bhi = np.full(3, np.inf), np.full(3, -np.inf)
    nrep = 0
    for it in m.get("instances", []):
        tag = f"instance {it['id']} ({it.get('name')})"
        for k in ("name", "path", "shape", "group", "material", "xf", "aabb", "aabbLocal"):
            if k not in it:
                err(f"{tag}: missing '{k}'")
        if it.get("shape") not in sh or it.get("group") not in groups or it.get("material") not in mids:
            err(f"{tag}: dangling shape/group/material id")
            continue
        if len(it["xf"]) != 12 or not is_rigid(it["xf"]):
            err(f"{tag}: xf not a rigid 3x4")
            continue
        s = sh[it["shape"]]
        lo, hi = np.asarray(s["aabb"][0], float), np.asarray(s["aabb"][1], float)
        corners = np.array([[x, y, z] for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])])
        X = mat4(it["xf"])
        for key, A in (("aabbLocal", X), ("aabb", gmat(it["group"]) @ X)):
            if key not in it:
                continue
            pc = corners @ A[:3, :3].T + A[:3, 3]
            clo, chi = pc.min(0), pc.max(0)
            glo, ghi = np.asarray(it[key][0], float), np.asarray(it[key][1], float)
            tol = 1e-3 + 1e-5 * np.abs(pc).max()
            if (glo < clo - tol).any() or (ghi > chi + tol).any():
                if nrep < max_rep:
                    warn(f"{tag}: {key} extends beyond transformed shape aabb (loose)")
                nrep += 1
            if (glo > ghi).any():
                err(f"{tag}: {key} min > max")
            if key == "aabb":
                blo, bhi = np.minimum(blo, glo), np.maximum(bhi, ghi)
    if "bbox" in m and len(m.get("instances", [])):
        mlo, mhi = np.asarray(m["bbox"]["min"]), np.asarray(m["bbox"]["max"])
        if (mlo > blo + 1e-3).any() or (mhi < bhi - 1e-3).any():
            err(f"manifest bbox {mlo}..{mhi} does not contain instance aabbs {blo}..{bhi}")
        elif (mlo < blo - 1).any() or (mhi > bhi + 1).any():
            warn("manifest bbox looser than union of instance aabbs by > 1 mm")
    info(f"structure: {len(shapes)} shapes ({sum(s['kind'] == 'grid' for s in shapes)} grid), "
         f"{len(m.get('instances', []))} instances, {len(groups)} groups, {len(mids)} materials, "
         f"{nprim} prims, {nseg} segs in {nloops} loops, {ncell} bmap cells, "
         f"{len(allidx)} bricks, atlas {list(e.atlas.shape[::-1])}, sdf.bin {len(e.blob)} B")


# ------------------------------------------------------------------------------------------------
# SDF sanity
# ------------------------------------------------------------------------------------------------
def torus_knot_sdf(a, p, n=8192, chunk=2048):
    t = np.linspace(0, TWO_PI, n, endpoint=False)
    r = a["R"] + a["a"] * np.cos(a["q"] * t)
    c = np.stack([r * np.cos(a["p"] * t), r * np.sin(a["p"] * t), -a["a"] * np.sin(a["q"] * t)], 1)
    c2 = (c * c).sum(1)
    out = np.empty(len(p))
    for i in range(0, len(p), chunk):
        q = p[i:i + chunk]
        d2 = (q * q).sum(1)[:, None] + c2[None] - 2 * q @ c.T
        out[i:i + chunk] = np.sqrt(np.maximum(d2.min(1), 0))
    return out - a["tube"]


def grid_consistency(e, s, rng, max_bricks=3000):
    g = s["grid"]
    nb = np.asarray(g["bricks"], int)
    band, h = float(g["band"]), float(g["h"])
    k0 = int(g["bmapOffset"])
    K = int(np.prod(nb))
    bm = e.bmap[k0:k0 + K]
    idx = bm[:, 0].astype(np.int64).reshape(nb[2], nb[1], nb[0])     # [z,y,x]
    cd = bm[:, 1].astype(np.float64).reshape(nb[2], nb[1], nb[0])
    alloc = idx >= 0
    msgs = []

    def brick(i):
        return np.stack([i % 32, (i // 32) % 32, i // 1024], -1) * 9

    LZ, LY, LX = np.meshgrid(np.arange(9), np.arange(9), np.arange(9), indexing="ij")

    def face(b, axis, at):
        """(N,9,9) samples of the bricks with atlas base b (N,3 xyz) on face local[axis]==at
        (axis in [z,y,x] array order)."""
        sl = [slice(None)] * 3
        sl[axis] = at
        sl = tuple(sl)
        return e.atlas[b[:, 2][:, None, None] + LZ[sl], b[:, 1][:, None, None] + LY[sl],
                       b[:, 0][:, None, None] + LX[sl]]

    # shared faces between neighbouring allocated bricks + sign continuity to empty neighbours
    face_bad = 0
    sign_bad = 0
    pairs = 0
    for axis in range(3):          # axis in [z,y,x] array order
        sl0 = [slice(None)] * 3
        sl1 = [slice(None)] * 3
        sl0[axis] = slice(0, -1)
        sl1[axis] = slice(1, None)
        a0, a1 = idx[tuple(sl0)], idx[tuple(sl1)]
        both = (a0 >= 0) & (a1 >= 0)
        i0, i1 = a0[both], a1[both]
        if len(i0) > max_bricks:
            sel = rng.choice(len(i0), max_bricks, replace=False)
            i0, i1 = i0[sel], i1[sel]
        pairs += len(i0)
        if len(i0):
            b0, b1 = brick(i0), brick(i1)
            f0, f1 = face(b0, axis, 8), face(b1, axis, 0)
            face_bad += int((f0 != f1).any(axis=(1, 2)).sum())
        # empty cell next to an allocated one: the brick face must be all on the cell's sign side
        for empty_side in (0, 1):
            ae, af = (a0, a1) if empty_side == 0 else (a1, a0)
            ce = (cd[tuple(sl0)] if empty_side == 0 else cd[tuple(sl1)])
            mm = (ae < 0) & (af >= 0)
            ib, sgn = af[mm], np.sign(ce[mm])
            if len(ib) > max_bricks:
                sel = rng.choice(len(ib), max_bricks, replace=False)
                ib, sgn = ib[sel], sgn[sel]
            if len(ib):
                b = brick(ib)
                # empty cell is the lower one (side 0) -> brick face at local 0, else local 8
                at = 0 if empty_side == 0 else 8
                v = (face(b, axis, at).astype(np.float64) - 127.5) / 127.5 * band
                wrong = (np.sign(v) * sgn[:, None, None] < 0) & (np.abs(v) > 1.5 * h)
                sign_bad += int(wrong.any(axis=(1, 2)).sum())
    msgs.append(f"faces {pairs - face_bad}/{pairs} identical")
    if face_bad:
        err(f"shape {s['id']}: {face_bad} shared brick faces differ")
    if sign_bad:
        warn(f"shape {s['id']}: {sign_bad} empty-cell/brick sign discontinuities")
    # empty cells should be at least ~band away from the surface
    empty_cd = np.abs(cd[~alloc])
    if empty_cd.size:
        tooclose = int((empty_cd < band - 1e-3).sum())
        msgs.append(f"empty cells {empty_cd.size}, min|centerDist| {empty_cd.min():.2f}")
        if tooclose:
            warn(f"shape {s['id']}: {tooclose} empty cells with |centerDist| < band")
    # centerDist vs decoded brick centre
    ib = idx[alloc]
    if len(ib):
        sel = rng.choice(len(ib), min(len(ib), max_bricks), replace=False)
        b = brick(ib[sel])
        v = (e.atlas[b[:, 2] + 4, b[:, 1] + 4, b[:, 0] + 4].astype(np.float64) - 127.5) / 127.5 * band
        c = cd[alloc][sel]
        unclamped = np.abs(v) < band * 0.99
        if unclamped.any():
            dev = np.abs(v[unclamped] - c[unclamped])
            msgs.append(f"centerDist vs decoded centre: max {dev.max():.3f} mm")
            if dev.max() > 0.25 * band + h:
                warn(f"shape {s['id']}: centerDist disagrees with decoded brick centre (max {dev.max():.3f})")
        sgn_bad = int(((np.sign(v) * np.sign(c)) < 0)[np.abs(v) > h].sum())
        if sgn_bad:
            warn(f"shape {s['id']}: {sgn_bad} bricks whose centerDist sign differs from decoded centre")
        # neighbour Lipschitz inside bricks (decoded samples one voxel apart differ by <= h + quant)
        bb = b[:min(len(b), 400)]
        blk = np.stack([e.atlas[z:z + 9, y:y + 9, x:x + 9] for x, y, z in bb]).astype(np.float64)
        blk = (blk - 127.5) / 127.5 * band
        q = band / 127.5
        lip = max(np.abs(np.diff(blk, axis=ax)).max() for ax in (1, 2, 3))
        msgs.append(f"max neighbour step {lip / h:.2f} h")
        if lip > h * 1.05 + q:
            warn(f"shape {s['id']}: neighbouring samples differ by {lip:.3f} > h ({h})")
    return "; ".join(msgs)


def sdf_checks(e, n, max_shapes, rng, xcheck):
    shapes = e.m["shapes"]
    if len(shapes) > max_shapes:
        pick = sorted(rng.choice(len(shapes), max_shapes, replace=False))
        info(f"sampling {max_shapes} of {len(shapes)} shapes")
    else:
        pick = range(len(shapes))
    ref = None
    reflib = None
    if xcheck:
        try:
            sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "pipeline"))
            import sdfeval as ref  # noqa
            reflib = ref.Library.load(e.path)
        except Exception as ex:  # noqa
            warn(f"xcheck: cannot use pipeline/sdfeval.py ({ex})")
            ref = None
    rows = []
    for k in pick:
        s = shapes[k]
        if s["id"] in BROKEN_SHAPES:
            info(f"shape {s['id']:>4}: skipped (structural errors)")
            continue
        try:
            row = check_one_shape(e, s, n, rng, ref, reflib if ref is not None else None)
        except Exception as ex:  # noqa
            err(f"shape {s['id']}: evaluation failed: {ex!r}")
            continue
        if row:
            rows.append(row)
    return rows


def check_one_shape(e, s, n, rng, ref, reflib):
    if True:
        lo, hi = np.asarray(s["aabb"][0], float), np.asarray(s["aabb"][1], float)
        size = np.maximum(hi - lo, 1e-6)
        diag = float(np.linalg.norm(size))
        p = lo + size * rng.random((n, 3))
        d = e.shape_sdf(s, p)
        tag = f"shape {s['id']:>4} {s['kind']:5}"
        name = s.get("stats", {}).get("name", "")
        if not np.isfinite(d).all():
            err(f"{tag}: non-finite SDF values")
            return None
        inside = float((d < 0).mean())
        if inside == 0:
            err(f"{tag} {name}: no solid inside its aabb ({n} samples)")
        # solid outside aabb? sample a shell around the aabb
        pad = 0.15 * size + 1.0
        po = (lo - pad) + (size + 2 * pad) * rng.random((n, 3))
        outside = np.any((po < lo) | (po > hi), 1)
        po = po[outside]
        dout = e.shape_sdf(s, po)
        tol = (0.5 * float(s["grid"]["h"])) if s["kind"] == "grid" else 1e-3
        leak = int((dout < -tol).sum())
        if leak:
            err(f"{tag} {name}: {leak} sample points outside aabb are inside the solid "
                f"(min d {dout.min():.3f})")
        # aabb tightness: how close the solid gets to each aabb face (sampled inside points)
        pin = p[d < 0]
        slack = (np.max(np.r_[np.zeros((1, 3)), lo - pin.min(0)[None]], 0) if len(pin) else None)
        # Lipschitz: random pairs
        a = p[: n // 2]
        b = a + rng.normal(size=a.shape) * (0.02 * diag + 0.1)
        da, db = d[: n // 2], e.shape_sdf(s, b)
        ratio = np.abs(da - db) / np.maximum(np.linalg.norm(a - b, axis=1), 1e-9)
        if s["kind"] == "grid":
            # empty cells return a constant centerDist (by design): only test inside the band
            gb = float(s["grid"]["band"])
            ratio = ratio[(np.abs(da) < 0.9 * gb) & (np.abs(db) < 0.9 * gb)]
            if not len(ratio):
                ratio = np.zeros(1)
        lip = float(np.percentile(ratio, 99.9))
        quant = s["kind"] == "grid"
        if lip > (1.25 if quant else 1.01):
            warn(f"{tag} {name}: Lipschitz ratio p99.9 {lip:.3f} > 1")
        # projection test on points near the surface (outside, d < 0.1 diag)
        sel = (d > 0) & (d < 0.1 * diag)
        if quant:
            sel &= d < 0.9 * float(s["grid"]["band"])
        pp, dp = p[sel][:1000], d[sel][:1000]
        proj = np.nan
        if len(pp):
            eps = 1e-3 * max(diag, 1.0) if not quant else 0.25 * float(s["grid"]["h"])
            gr = np.zeros_like(pp)
            for ax in range(3):
                dd = np.zeros(3)
                dd[ax] = eps
                gr[:, ax] = (e.shape_sdf(s, pp + dd) - e.shape_sdf(s, pp - dd)) / (2 * eps)
            gn = np.linalg.norm(gr, axis=1)
            ok = gn > 1e-6
            q = pp[ok] - (dp[ok] / gn[ok])[:, None] * gr[ok]
            resid = np.abs(e.shape_sdf(s, q))
            proj = float(np.percentile(resid / np.maximum(dp[ok], 1e-9), 95)) if ok.any() else np.nan
        extra = ""
        an = s.get("stats", {}).get("analytic")
        if s["kind"] == "grid":
            extra = grid_consistency(e, s, rng)
            if an and an.get("type") == "torusKnot":
                ex = torus_knot_sdf(an, p)
                band = float(s["grid"]["band"])
                nb = np.abs(ex) < 0.9 * band
                dev = np.abs(d[nb] - ex[nb])
                sgn = float((np.sign(d) == np.sign(ex))[np.abs(ex) > float(s["grid"]["h"])].mean())
                extra += (f"; vs analytic (|d|<0.9band, {int(nb.sum())} pts): max {dev.max():.3f} "
                          f"rms {np.sqrt((dev ** 2).mean()):.3f} mm, sign agreement {sgn * 100:.2f}%")
                if dev.max() > 0.5 * band:
                    err(f"{tag}: decoded grid deviates from analytic by {dev.max():.3f} mm")
        if ref is not None:
            try:
                dr = reflib.shape_sdf(s["id"], p[:500])
                xd = float(np.abs(dr - d[:500]).max())
                extra += ("; " if extra else "") + f"xcheck sdfeval max|diff| {xd:.2e}"
                if xd > 1e-3:
                    warn(f"{tag}: differs from pipeline/sdfeval.py by {xd:.3e}")
            except Exception as ex:  # noqa
                extra += ("; " if extra else "") + f"xcheck failed ({ex})"
        info(f"{tag} {name[:22]:22} inside {inside * 100:5.1f}%  lip {lip:5.3f}  "
             f"proj95 {proj:6.3f}" + (f"  | {extra}" if extra else ""))
        return (s["id"], s["kind"], name, inside, lip, proj, extra)


def scene_checks(e, n, rng):
    """World-space check: sample points in manifest bbox, report the scene inside fraction and verify
    each instance's world aabb contains its solid (at home)."""
    m = e.m
    sh = {s["id"]: s for s in m["shapes"]}
    insts = m["instances"]
    bad = 0
    for it in insts[: min(len(insts), 2000)]:
        s = sh.get(it.get("shape"))
        if s is None or s["id"] in BROKEN_SHAPES or it.get("group") not in e.m_groups:
            continue
        lo, hi = np.asarray(s["aabb"][0], float), np.asarray(s["aabb"][1], float)
        p = lo + (hi - lo) * rng.random((max(64, n // 20), 3))
        d = e.shape_sdf(s, p)
        p = p[d < 0]
        if not len(p):
            continue
        A = e.gmat(it["group"]) @ mat4(it["xf"])
        X = mat4(it["xf"])
        for key, M in (("aabb", A), ("aabbLocal", X)):
            pw = p @ M[:3, :3].T + M[:3, 3]
            glo, ghi = np.asarray(it[key][0], float), np.asarray(it[key][1], float)
            if (pw < glo - 1e-2).any() or (pw > ghi + 1e-2).any():
                bad += 1
                if bad <= 10:
                    err(f"instance {it['id']} ({it['name']}): solid points outside its {key}")
    info(f"instances: {len(insts)} checked for aabb containment, {bad} failures")
    if insts:
        lo, hi = np.asarray(m["bbox"]["min"]), np.asarray(m["bbox"]["max"])
        info(f"model bbox {np.round(lo, 2).tolist()} .. {np.round(hi, 2).tolist()} "
             f"(size {np.round(hi - lo, 1).tolist()} mm)")
        # moving the axes to their range ends must keep transforms rigid & finite
        vals = {}
        for g in m["groups"]:
            ax = g.get("axis", {})
            if ax.get("type") in ("linear", "rotary"):
                vals[g["id"]] = ax["range"][1]
        for gid in vals:
            M = e.gmat(gid, vals)
            if not np.isfinite(M).all() or not is_rigid(M[:3, :4].reshape(-1)):
                err(f"group {gid}: non-rigid transform at range end")


def main():
    global QUIET
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("entry")
    ap.add_argument("--points", type=int, default=3000)
    ap.add_argument("--max-shapes", type=int, default=400)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--xcheck", action="store_true", help="compare with pipeline/sdfeval.py")
    ap.add_argument("--quiet", action="store_true")
    a = ap.parse_args()
    QUIET = a.quiet
    rng = np.random.default_rng(a.seed)
    e = Entry(a.entry)
    info(f"== {e.m.get('model')} — {e.m.get('displayName')} ({a.entry})")
    validate(e)
    if ERRORS:
        info("structure errors: skipping SDF checks that depend on them" if len(ERRORS) > 20 else "")
    sdf_checks(e, a.points, a.max_shapes, rng, a.xcheck)
    scene_checks(e, a.points, rng)
    info(f"== {len(ERRORS)} errors, {len(WARNS)} warnings")
    sys.exit(1 if ERRORS else 0)


if __name__ == "__main__":
    main()
