"""Sparse narrow-band grid SDF sampler for `kind "grid"` shapes (docs/SPEC.md).

API
    wall_thickness(shape) -> float
    estimate_bytes(area_mm2, bbox_dims, h) -> int
    choose_h(items, budget_bytes=64 MiB, h_min=0.2) -> (hs, info)
    build_grid(shape, h, log=None, check=True) -> dict(h, band, origin, bricks, bmap, data, stats, check)
    pack_atlas(list_of_data_arrays) -> (atlas (D,H,W) uint8, base_index per input)

Grid layout (SPEC): lattice samples at origin + h*(i,j,k); coarse cell (bx,by,bz) covers samples
8*b .. 8*b+8 on every axis (9^3 samples, corners shared with the neighbours); band = 4h;
q = round(clamp(d/band,-1,1)*127.5+127.5). The bmap row of every cell (x fastest, then y, then z)
is [local brick index or -1, signed distance at the cell centre]. Brick data is (n,9,9,9) uint8
indexed [z,y,x]; the writer offsets local brick indices by pack_atlas's base_index.

Reference distance field (all distances are to a temporary BRepMesh tessellation with linear
deflection h/20 (SPEC: <= h/10; chord error is a systematic inward bias, so it is kept small), welded by surfsample.mesh_shape; everything is computed in lattice units):
  * cell centres: exact unsigned distance from open3d RaycastingScene.compute_distance (needed far
    from the surface, where only a BVH query is efficient);
  * brick samples: exact point-triangle distances rasterised per triangle over the samples within
    band of its plane footprint (numba). Samples farther than band from every triangle are clamped
    anyway, so only their sign matters;
  * sign everywhere: ray parity along the three lattice axes with a 2-of-3 majority vote — the same
    robustness scheme as open3d's compute_signed_distance(nsamples=3), but evaluated exactly on
    lattice lines: each triangle is scan-converted once per axis into sorted per-line crossing
    lists (watertight edge functions evaluated with vertex-index-ordered edges, lines offset by a
    tiny generic epsilon so they never pass through vertices).
  open3d's signed distance runs at ~0.2 M points/s/3 cores here, i.e. ~20 min for the ~2e8 samples
  of a large shape at small h; the rasteriser does the same job in seconds. The open3d signed
  distance (nsamples=3) remains the reference for the round-trip check in build_grid's "check".

Tessellation uses angular deflection 0.5 rad: the linear deflection alone bounds the distance error,
and BRepMesh degenerates on some faces at 0.1 rad (observed on an eccentric elliptic
extrusion: 151k triangles / 65 s at 0.1 rad, 26 triangles / 1 ms at 0.5 rad).

Only cells with |centerDist| < band + 0.866*8h (+0.02h) can contain a sample with |d| < band
(1-Lipschitz), so only those are rasterised; a brick is stored iff any of its 729 samples has
|d| < band. Candidates are processed in z-slabs of at most SLAB_BRICKS bricks to bound memory.

Concurrency: numba kernels run in parallel (prange) on the numba thread pool and open3d uses all
cores, so call build_grid for one shape at a time in the main process (set NUMBA_NUM_THREADS / CPU
affinity to limit it). Running it in a multiprocessing Pool is possible but gains little.

wall_thickness: area-uniform random points on a fine tessellation, each casting a ray along the
inward triangle normal (open3d cast_rays); the hit distance is the local wall thickness. The result
is the WALL_PERCENTILE-th percentile of the hits (rays that escape are ignored), falling back to
2V/A when fewer than 20% of the rays hit (open/defective meshes).
"""
from __future__ import annotations

import math
import time

import numba as nb
import numpy as np
import open3d as o3d
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps

import sdfeval
import surfsample

BRICK = 8
BRICK_S = 9
BRICK_BYTES = BRICK_S ** 3
ATLAS_BW = 32
ATLAS_PER_LAYER = ATLAS_BW * ATLAS_BW
BAND_VOX = 4.0                      # band = 4h
HALF_DIAG = 0.866 * BRICK           # coarse-cell half diagonal in voxels (SPEC uses 0.866*8h)
SLAB_BRICKS = 60000                 # max candidate bricks rasterised at once (~175 MB float32)
TASK_Z = 4                          # sample z layers per parallel rasterisation task
CHUNK = 1 << 21                     # open3d query chunk
LINE_EPS = (1.2345e-5, 2.7183e-5)   # generic offsets of the parity lines (lattice units)
DEFL_FRAC = 0.05                    # tessellation linear deflection = h/20 (SPEC: <= h/10)
ANGULAR = 0.5                       # BRepMesh angular deflection (rad), see module docstring
WALL_PERCENTILE = 3.0
WALL_RAYS = 20000
EST_C = 2.05                        # bricks ~= EST_C * area / (8h)^2 (fit on 18 builds, thick parts)


# ----------------------------------------------------------------------------------------------
# numba kernels (lattice units: sample (i,j,k) sits at integer coordinates)
# ----------------------------------------------------------------------------------------------
@nb.njit(cache=True, inline="always")
def _edge(i, j, pu, pv, qu, qv):
    """2D edge function of edge (i,j) at q, evaluated with index-ordered vertices so that both
    triangles sharing the edge get bit-identical magnitudes (watertight scan conversion)."""
    if i < j:
        a, b, s = i, j, 1.0
    else:
        a, b, s = j, i, -1.0
    return s * ((pu[b] - pu[a]) * (qv - pv[a]) - (pv[b] - pv[a]) * (qu - pu[a]))


@nb.njit(cache=True)
def _crossings(V, F, axis, nu, nv):
    """Crossings of the lattice lines parallel to `axis` with the mesh.

    Lines are indexed iu*nv + iv over the two other axes ((axis+1)%3, (axis+2)%3). Returns CSR
    (offs (nu*nv+1,), w (M,)) with the crossing coordinates of every line sorted ascending.
    """
    ua, va = (axis + 1) % 3, (axis + 2) % 3
    pu, pv, pw = V[:, ua].copy(), V[:, va].copy(), V[:, axis].copy()
    du, dv = LINE_EPS[0], LINE_EPS[1]
    offs = np.zeros(nu * nv + 1, np.int64)
    fill = np.zeros(nu * nv, np.int64)
    w = np.empty(0, np.float64)
    for pas in range(2):
        if pas == 1:
            for i in range(nu * nv):
                offs[i + 1] += offs[i]
            w = np.empty(offs[-1], np.float64)
            fill[:] = offs[:-1]
        for t in range(F.shape[0]):
            i0, i1, i2 = F[t, 0], F[t, 1], F[t, 2]
            u0 = max(int(math.ceil(min(pu[i0], pu[i1], pu[i2]) - du)), 0)
            u1 = min(int(math.floor(max(pu[i0], pu[i1], pu[i2]) - du)), nu - 1)
            v0 = max(int(math.ceil(min(pv[i0], pv[i1], pv[i2]) - dv)), 0)
            v1 = min(int(math.floor(max(pv[i0], pv[i1], pv[i2]) - dv)), nv - 1)
            for iu in range(u0, u1 + 1):
                qu = iu + du
                for iv in range(v0, v1 + 1):
                    qv = iv + dv
                    e0 = _edge(i1, i2, pu, pv, qu, qv)
                    e1 = _edge(i2, i0, pu, pv, qu, qv)
                    e2 = _edge(i0, i1, pu, pv, qu, qv)
                    if not ((e0 > 0 and e1 > 0 and e2 > 0) or (e0 < 0 and e1 < 0 and e2 < 0)):
                        continue
                    line = iu * nv + iv
                    if pas == 0:
                        offs[line + 1] += 1
                    else:
                        w[fill[line]] = (e0 * pw[i0] + e1 * pw[i1] + e2 * pw[i2]) / (e0 + e1 + e2)
                        fill[line] += 1
    for line in range(nu * nv):
        a, b = offs[line], offs[line + 1]
        if b - a > 1:
            w[a:b] = np.sort(w[a:b])
    return offs, w


@nb.njit(cache=True, inline="always")
def _odd_above(offs, w, line, x):
    """True when an odd number of crossings on `line` lie above coordinate x."""
    a, b = offs[line], offs[line + 1]
    if a == b:
        return False
    k = np.searchsorted(w[a:b], x, side="right")
    return ((b - a - k) & 1) == 1


@nb.njit(cache=True, inline="always")
def _inside(ix, iy, iz, n, ox, wx, oy, wy, oz, wz):
    """2-of-3 parity vote for lattice point (ix,iy,iz); n = lattice sample counts per axis."""
    votes = 0
    if _odd_above(ox, wx, iy * n[2] + iz, ix):      # x lines indexed (y, z)
        votes += 1
    if _odd_above(oy, wy, iz * n[0] + ix, iy):      # y lines indexed (z, x)
        votes += 1
    if votes == 1:
        if _odd_above(oz, wz, ix * n[1] + iy, iz):  # z lines indexed (x, y)
            votes += 1
    return votes >= 2


@nb.njit(cache=True, parallel=True)
def _inside_points(P, n, ox, wx, oy, wy, oz, wz):
    out = np.empty(P.shape[0], np.bool_)
    for i in nb.prange(P.shape[0]):
        out[i] = _inside(P[i, 0], P[i, 1], P[i, 2], n, ox, wx, oy, wy, oz, wz)
    return out


@nb.njit(cache=True, parallel=True)
def _inside_bricks(cells, n, ox, wx, oy, wy, oz, wz):
    """Inside flags (nb,9,9,9) [z,y,x] for all samples of the given coarse cells (nb,3) xyz."""
    out = np.empty((cells.shape[0], BRICK_S, BRICK_S, BRICK_S), np.bool_)
    for b in nb.prange(cells.shape[0]):
        x0, y0, z0 = cells[b, 0] * BRICK, cells[b, 1] * BRICK, cells[b, 2] * BRICK
        for k in range(BRICK_S):
            for j in range(BRICK_S):
                for i in range(BRICK_S):
                    out[b, k, j, i] = _inside(x0 + i, y0 + j, z0 + k, n, ox, wx, oy, wy, oz, wz)
    return out


@nb.njit(cache=True, inline="always")
def _pt_tri_d2(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz):
    """Squared distance point-triangle (Ericson, Real-Time Collision Detection 5.1.5)."""
    abx, aby, abz = bx - ax, by - ay, bz - az
    acx, acy, acz = cx - ax, cy - ay, cz - az
    apx, apy, apz = px - ax, py - ay, pz - az
    d1 = abx * apx + aby * apy + abz * apz
    d2 = acx * apx + acy * apy + acz * apz
    if d1 <= 0.0 and d2 <= 0.0:
        return apx * apx + apy * apy + apz * apz
    bpx, bpy, bpz = px - bx, py - by, pz - bz
    d3 = abx * bpx + aby * bpy + abz * bpz
    d4 = acx * bpx + acy * bpy + acz * bpz
    if d3 >= 0.0 and d4 <= d3:
        return bpx * bpx + bpy * bpy + bpz * bpz
    vc = d1 * d4 - d3 * d2
    if vc <= 0.0 and d1 >= 0.0 and d3 <= 0.0:
        t = d1 / (d1 - d3)
        qx, qy, qz = apx - t * abx, apy - t * aby, apz - t * abz
        return qx * qx + qy * qy + qz * qz
    cpx, cpy, cpz = px - cx, py - cy, pz - cz
    d5 = abx * cpx + aby * cpy + abz * cpz
    d6 = acx * cpx + acy * cpy + acz * cpz
    if d6 >= 0.0 and d5 <= d6:
        return cpx * cpx + cpy * cpy + cpz * cpz
    vb = d5 * d2 - d1 * d6
    if vb <= 0.0 and d2 >= 0.0 and d6 <= 0.0:
        t = d2 / (d2 - d6)
        qx, qy, qz = apx - t * acx, apy - t * acy, apz - t * acz
        return qx * qx + qy * qy + qz * qz
    va = d3 * d6 - d5 * d4
    if va <= 0.0 and (d4 - d3) >= 0.0 and (d5 - d6) >= 0.0:
        t = (d4 - d3) / ((d4 - d3) + (d5 - d6))
        qx, qy, qz = bpx - t * (cx - bx), bpy - t * (cy - by), bpz - t * (cz - bz)
        return qx * qx + qy * qy + qz * qz
    den = 1.0 / (va + vb + vc)
    v = vb * den
    w = vc * den
    qx = apx - abx * v - acx * w
    qy = apy - aby * v - acy * w
    qz = apz - abz * v - acz * w
    return qx * qx + qy * qy + qz * qz


@nb.njit(cache=True, inline="always")
def _owners(c, nbk, b_out, l_out):
    """Bricks (and local sample index) along one axis that contain lattice coordinate c."""
    b = c // BRICK
    l = c - b * BRICK
    m = 0
    if b < nbk:
        b_out[m] = b
        l_out[m] = l
        m += 1
    if l == 0 and b > 0:
        b_out[m] = b - 1
        l_out[m] = BRICK
        m += 1
    return m


@nb.njit(cache=True)
def _raster_task(V, F, tris, zlo, zhi, slot, z0, nbx, nby, nzs, dist, band):
    """Min-update `dist` (unsigned, lattice units) for the samples with z in [zlo, zhi] that lie
    within `band` of the given triangles. slot[bz-z0, by, bx] -> row of dist or -1 (the slab
    holds brick layers z0 .. z0+nzs-1). Returns the number of point-triangle evaluations."""
    lo = np.array([0, 0, zlo], np.int64)
    hi = np.array([BRICK * nbx, BRICK * nby, zhi], np.int64)
    nbk = np.array([nbx, nby, z0 + nzs], np.int64)
    p = np.empty(3, np.int64)
    bo = np.empty((3, 2), np.int64)
    lo_ = np.empty((3, 2), np.int64)
    cnt = np.empty(3, np.int64)
    nvec = np.empty(3)
    b2 = band * band
    evals = 0
    for t in tris:
        a, b, c = V[F[t, 0]], V[F[t, 1]], V[F[t, 2]]
        nvec[0] = (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1])
        nvec[1] = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2])
        nvec[2] = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        nn = math.sqrt(nvec[0] ** 2 + nvec[1] ** 2 + nvec[2] ** 2)
        if nn == 0.0:
            continue                       # degenerate: covered by its neighbours' edges
        wa = np.argmax(np.abs(nvec))
        ua, va = (wa + 1) % 3, (wa + 2) % 3
        # triangle in permuted (u, v, w) coordinates (distances are permutation invariant)
        au, av, aw = a[ua], a[va], a[wa]
        bu, bv, bw = b[ua], b[va], b[wa]
        cu, cv, cw = c[ua], c[va], c[wa]
        nu_, nv_, nw = nvec[ua], nvec[va], nvec[wa]
        u0 = max(int(math.ceil(min(au, bu, cu) - band)), lo[ua])
        u1 = min(int(math.floor(max(au, bu, cu) + band)), hi[ua])
        v0 = max(int(math.ceil(min(av, bv, cv) - band)), lo[va])
        v1 = min(int(math.floor(max(av, bv, cv) + band)), hi[va])
        wmin = max(min(aw, bw, cw) - band, lo[wa])
        wmax = min(max(aw, bw, cw) + band, hi[wa])
        hw = band * nn / abs(nw)
        for iu in range(u0, u1 + 1):
            for iv in range(v0, v1 + 1):
                w0 = aw - (nu_ * (iu - au) + nv_ * (iv - av)) / nw
                w_lo = int(math.ceil(max(w0 - hw, wmin)))
                w_hi = int(math.floor(min(w0 + hw, wmax)))
                for iw in range(w_lo, w_hi + 1):
                    evals += 1
                    d2 = _pt_tri_d2(iu, iv, iw, au, av, aw, bu, bv, bw, cu, cv, cw)
                    if d2 >= b2:
                        continue
                    d = np.float32(math.sqrt(d2))
                    p[ua] = iu
                    p[va] = iv
                    p[wa] = iw
                    for k in range(3):
                        cnt[k] = _owners(p[k], nbk[k], bo[k], lo_[k])
                    for kz in range(cnt[2]):
                        bz = bo[2, kz] - z0
                        if bz < 0 or bz >= nzs:
                            continue
                        for ky in range(cnt[1]):
                            for kx in range(cnt[0]):
                                s = slot[bz, bo[1, ky], bo[0, kx]]
                                if s >= 0 and d < dist[s, lo_[2, kz], lo_[1, ky], lo_[0, kx]]:
                                    dist[s, lo_[2, kz], lo_[1, ky], lo_[0, kx]] = d
    return evals


@nb.njit(cache=True, parallel=True)
def _raster(V, F, toffs, tlist, zlo, zhi, slot, z0, nbx, nby, nzs, dist, band):
    """Parallel rasterisation: task k owns the sample z range [zlo[k], zhi[k]] (disjoint, so no
    write races) and processes the triangles tlist[toffs[k]:toffs[k+1]]."""
    ev = np.zeros(len(zlo), np.int64)
    for k in nb.prange(len(zlo)):
        ev[k] = _raster_task(V, F, tlist[toffs[k]:toffs[k + 1]], zlo[k], zhi[k], slot, z0,
                             nbx, nby, nzs, dist, band)
    return ev.sum()


# ----------------------------------------------------------------------------------------------
# helpers
# ----------------------------------------------------------------------------------------------
def _scene(V, F):
    sc = o3d.t.geometry.RaycastingScene()
    sc.add_triangles(o3d.core.Tensor(np.ascontiguousarray(V, np.float32)),
                     o3d.core.Tensor(np.ascontiguousarray(F, np.uint32)))
    return sc


def _chunked(fn, P, **kw):
    out = np.empty(len(P), np.float64)
    for a in range(0, len(P), CHUNK):
        out[a:a + CHUNK] = fn(o3d.core.Tensor(np.ascontiguousarray(P[a:a + CHUNK], np.float32)),
                              **kw).numpy()
    return out


def _tri_normals(V, F):
    n = np.cross(V[F[:, 1]] - V[F[:, 0]], V[F[:, 2]] - V[F[:, 0]])
    a2 = np.linalg.norm(n, axis=1)
    return n / np.maximum(a2, 1e-300)[:, None], 0.5 * a2


def _inward_thickness(V, F, P, N, eps):
    """Distance from surface points P along -N (outward unit normals) to the next mesh hit."""
    c = V.mean(0)
    sc = _scene(V - c, F)
    rays = np.concatenate([P - c - N * eps, -N], 1).astype(np.float32)
    t = np.empty(len(P))
    for a in range(0, len(P), CHUNK):
        t[a:a + CHUNK] = sc.cast_rays(o3d.core.Tensor(rays[a:a + CHUNK]))["t_hit"].numpy()
    return t + eps


def _encode_bricks(d, ins, h, band):
    """== sdfeval.encode_q(np.where(ins, -dd, dd), band) with dd = np.minimum(d, BAND_VOX) * h, bit for
    bit (same float32 operations in the same order), but in place on `d` (a fresh copy from fancy
    indexing): the slab arrays hold tens of millions of samples, and the five temporaries of the
    expression dominated build_grid's numpy time."""
    if d.dtype != np.float32 or type(h) is not float or type(band) is not float:
        dd = np.minimum(d, BAND_VOX) * h       # other dtypes promote differently: original expression
        return sdfeval.encode_q(np.where(ins, -dd, dd), band)
    np.minimum(d, BAND_VOX, out=d)
    d *= h
    np.negative(d, out=d, where=ins)
    d /= band
    np.clip(d, -1.0, 1.0, out=d)
    d *= 127.5
    d += 127.5
    np.round(d, out=d)
    return d.astype(np.uint8)


def _props(shape):
    g = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, g)
    a = GProp_GProps()
    BRepGProp.SurfaceProperties_s(shape, a)
    return abs(g.Mass()), a.Mass()


# ----------------------------------------------------------------------------------------------
# public API
# ----------------------------------------------------------------------------------------------
def wall_thickness(shape, n_rays: int = WALL_RAYS, percentile: float = WALL_PERCENTILE,
                   seed: int = 0, full: bool = False):
    """Robust minimum wall thickness (mm): low percentile of inward normal-ray hit distances.

    full=True returns a dict with the percentiles, hit fraction and 2V/A instead of the float.
    """
    vol, area = _props(shape)
    t2va = 2.0 * vol / area if area > 0 else 0.0
    defl = float(np.clip(t2va / 20.0, 0.002, 0.1))
    V, F = surfsample.mesh_shape(shape, defl, ANGULAR)
    res = {"t2va": t2va, "deflection": defl, "hit_frac": 0.0, "method": "2V/A"}
    t = t2va
    if len(F):
        N, A = _tri_normals(V, F)
        rng = np.random.default_rng(seed)
        tri = rng.choice(len(F), n_rays, p=A / A.sum())
        r1, r2 = rng.random(n_rays), rng.random(n_rays)
        s = np.sqrt(r1)
        P = (V[F[tri, 0]] * (1 - s)[:, None] + V[F[tri, 1]] * (s * (1 - r2))[:, None]
             + V[F[tri, 2]] * (s * r2)[:, None])
        th = _inward_thickness(V, F, P, N[tri], eps=max(1e-4, defl * 0.05))
        hit = np.isfinite(th)
        res["hit_frac"] = float(hit.mean())
        if res["hit_frac"] >= 0.2:
            th = th[hit]
            res.update({f"p{q:g}": float(np.percentile(th, q)) for q in (1, 2, 3, 5, 10, 50)})
            t = float(np.percentile(th, percentile))
            res["method"] = f"inward rays p{percentile:g}"
    res["t"] = t
    return res if full else t


def _grid_dims(dims, h):
    """Coarse cell counts for a bbox of size dims (5h margin per side, +h for origin alignment)."""
    return np.ceil((np.asarray(dims, float) + 2 * (BAND_VOX + 1) * h + h) / (BRICK * h)).astype(np.int64)


def _est_bricks(area_mm2, bbox_dims, h, t_mean=None):
    """Predicted brick count and cell count (see estimate_bytes)."""
    cells = int(np.prod(_grid_dims(bbox_dims, h)))
    c = EST_C
    if t_mean is not None:
        # both sides of a sheet of thickness t share bricks: band slabs (16h each incl. brick
        # extent) overlap to 16h + t instead of 32h
        c *= min(1.0, (16 * h + t_mean) / (32 * h))
    return min(c * area_mm2 / (BRICK * h) ** 2, cells), cells


def estimate_bytes(area_mm2: float, bbox_dims, h: float, t_mean: float | None = None) -> int:
    """Predicted atlas + bmap bytes of one grid shape at voxel size h.

    bricks ~= EST_C * area / (8h)^2 (every brick within band of the surface is stored; a surface
    sweeps 1 + |nx|+|ny|+|nz| brick layers per brick footprint, i.e. ~2.5, less where both sides of
    a wall share bricks), capped by the number of coarse cells. t_mean (optional, e.g. 2V/A)
    applies the sheet sharing factor min(1, (16h + t)/(32h)). bmap = 8 bytes per coarse cell.
    """
    bricks, cells = _est_bricks(area_mm2, bbox_dims, h, t_mean)
    return int(bricks * BRICK_BYTES + cells * 8)


def choose_h(items, budget_bytes: int = 64 * 2 ** 20, h_min: float = 0.2):
    """Per-shape voxel sizes h_i = min(max(h_global, h_min), t_wall_i/2.2).

    items: dicts with area (mm^2), dims (3,), t_wall (mm) and optional t_mean (2V/A, sharpens the
    estimate for sheet parts). Instances share their shape's grid, so counts do not matter.
    h_global is the smallest value (geometric bisection) whose predicted total (bricks + bmaps +
    atlas padding to a multiple of 1024 bricks) fits budget_bytes; with few/small shapes this is
    h_min. The wall cap is hard: if even the caps exceed the budget they are kept and
    info["over_budget"] is True. Returns (hs, info).
    """
    if not items:
        return [], {"h_global": None, "total_bytes": 0, "budget": int(budget_bytes),
                    "over_budget": False, "per_item_bytes": [], "wall_capped": []}
    caps = np.array([it["t_wall"] / 2.2 for it in items], float)

    def hs_for(hg):
        return np.minimum(max(hg, h_min), caps)

    def total(hs):
        est = [_est_bricks(it["area"], it["dims"], h, it.get("t_mean")) for it, h in zip(items, hs)]
        per = [int(b * BRICK_BYTES + c * 8) for b, c in est]
        pad = (-int(math.ceil(sum(b for b, _ in est))) % ATLAS_PER_LAYER) * BRICK_BYTES
        return sum(per) + pad, per

    hi = max(float(caps.max()), h_min)
    if total(hs_for(h_min))[0] <= budget_bytes:
        hg = h_min
    elif total(hs_for(hi))[0] > budget_bytes:
        hg = hi
    else:
        lo = h_min
        while hi / lo > 1.0005:
            mid = math.sqrt(lo * hi)
            if total(hs_for(mid))[0] <= budget_bytes:
                hi = mid
            else:
                lo = mid
        hg = hi
    hs = hs_for(hg)
    tot, per = total(hs)
    info = {"h_global": float(hg), "total_bytes": int(tot), "budget": int(budget_bytes),
            "over_budget": bool(tot > budget_bytes), "per_item_bytes": per,
            "wall_capped": [bool(c < max(hg, h_min)) for c in caps]}
    return [float(h) for h in hs], info


def pack_atlas(datas):
    """Concatenate brick arrays (n_i,9,9,9) into the SPEC atlas (D,H,W); returns (atlas, bases)."""
    bases, n = [], 0
    for d in datas:
        bases.append(n)
        n += len(d)
    layers = -(-n // ATLAS_PER_LAYER)
    allb = np.full((layers * ATLAS_PER_LAYER, BRICK_S, BRICK_S, BRICK_S), 255, np.uint8)
    if n:
        allb[:n] = np.concatenate([np.asarray(d, np.uint8).reshape(-1, BRICK_S, BRICK_S, BRICK_S)
                                   for d in datas])
    # brick i -> (bz, by, bx) = (i/1024, (i/32)%32, i%32); voxel (z,y,x) -> atlas[bz*9+z, by*9+y, bx*9+x]
    atlas = (allb.reshape(layers, ATLAS_BW, ATLAS_BW, BRICK_S, BRICK_S, BRICK_S)
             .transpose(0, 3, 1, 4, 2, 5)
             .reshape(layers * BRICK_S, ATLAS_BW * BRICK_S, ATLAS_BW * BRICK_S))
    return np.ascontiguousarray(atlas), bases


def build_grid(shape, h: float, log=None, check: bool = True, n_check: int = 4000) -> dict:
    """Sample `shape` (shape-local frame, mm) into a sparse narrow-band grid with voxel size h."""
    say = log or (lambda *a: None)
    if h <= 0:
        raise ValueError("h must be positive")
    t0 = time.time()
    st = {}
    defl = h * DEFL_FRAC
    V, F = surfsample.mesh_shape(shape, defl, ANGULAR)
    if len(F) == 0:
        raise ValueError("empty tessellation")
    st["mesh_verts"], st["mesh_tris"] = int(len(V)), int(len(F))
    st["t_mesh"] = time.time() - t0
    band = BAND_VOX * h
    lo, hi = V.min(0), V.max(0)
    origin = np.floor((lo - (BAND_VOX + 1) * h) / h) * h
    nbx, nby, nbz = (int(v) for v in np.ceil((hi + (BAND_VOX + 1) * h - origin) / (BRICK * h)))
    ncell = nbx * nby * nbz
    n = np.array([BRICK * nbx + 1, BRICK * nby + 1, BRICK * nbz + 1], np.int64)
    Vl = (V - origin) / h
    Fi = F.astype(np.int64)

    t1 = time.time()
    ox, wx = _crossings(Vl, Fi, 0, n[1], n[2])
    oy, wy = _crossings(Vl, Fi, 1, n[2], n[0])
    oz, wz = _crossings(Vl, Fi, 2, n[0], n[1])
    par = (n, ox, wx, oy, wy, oz, wz)
    st["crossings"] = int(len(wx) + len(wy) + len(wz))
    st["t_crossings"] = time.time() - t1

    # --- signed distance at every coarse-cell centre ---------------------------------------
    t1 = time.time()
    sc = _scene(Vl, F)
    cd = np.empty(ncell, np.float32)
    per_layer = nbx * nby
    jj, ii = np.mgrid[0:nby, 0:nbx]
    layer_xy = np.stack([ii.ravel(), jj.ravel()], 1).astype(np.int64)
    zstep = max(1, CHUNK // per_layer)
    for z0 in range(0, nbz, zstep):
        zs = np.arange(z0, min(z0 + zstep, nbz))
        cells = np.concatenate([np.column_stack([layer_xy, np.full(per_layer, z)]) for z in zs])
        P = cells * BRICK + BRICK // 2
        d = _chunked(sc.compute_distance, P.astype(np.float64))
        ins = _inside_points(P, *par)
        cd[z0 * per_layer:(z0 + len(zs)) * per_layer] = np.where(ins, -d, d) * h
    st["cells"] = ncell
    st["t_centers"] = time.time() - t1

    # --- candidate bricks, rasterised slab by slab -----------------------------------------
    t1 = time.time()
    cand = np.flatnonzero(np.abs(cd) < band + (HALF_DIAG + 0.02) * h)
    cz = cand // per_layer
    st["candidates"] = int(len(cand))
    tri_z = Vl[F][:, :, 2]
    tz_lo, tz_hi = tri_z.min(1) - BAND_VOX, tri_z.max(1) + BAND_VOX
    keep_lin, datas, evals = [], [], 0
    zc = np.bincount(cz, minlength=nbz)
    z0 = 0
    while z0 < nbz:
        z1, acc = z0, 0
        while z1 < nbz and (z1 == z0 or acc + zc[z1] <= SLAB_BRICKS):
            acc += zc[z1]
            z1 += 1
        sel = cand[(cz >= z0) & (cz < z1)]
        if len(sel):
            nzs = z1 - z0
            slot = np.full((nzs, nby, nbx), -1, np.int32)
            rel = sel - z0 * per_layer
            slot.reshape(-1)[rel] = np.arange(len(sel), dtype=np.int32)
            # tasks of TASK_Z sample layers each; triangles listed in every task they reach
            zlo = np.arange(BRICK * z0, BRICK * z1 + 1, TASK_Z, dtype=np.int64)
            zhi = np.minimum(zlo + TASK_Z - 1, BRICK * z1)
            k0 = np.clip(np.floor((tz_lo - BRICK * z0) / TASK_Z), 0, len(zlo) - 1).astype(np.int64)
            k1 = np.clip(np.floor((tz_hi - BRICK * z0) / TASK_Z), -1, len(zlo) - 1).astype(np.int64)
            ok = (tz_hi >= BRICK * z0) & (tz_lo <= BRICK * z1)
            k0, k1, tid = k0[ok], k1[ok], np.flatnonzero(ok)
            reps = k1 - k0 + 1
            task = np.repeat(k0, reps) + (np.arange(reps.sum()) - np.repeat(np.cumsum(reps) - reps, reps))
            order = np.argsort(task, kind="stable")
            tlist = np.repeat(tid, reps)[order].astype(np.int64)
            toffs = np.concatenate([[0], np.cumsum(np.bincount(task, minlength=len(zlo)))]).astype(np.int64)
            dist = np.full((len(sel), BRICK_S, BRICK_S, BRICK_S), np.inf, np.float32)
            evals += _raster(Vl, Fi, toffs, tlist, zlo, zhi, slot, z0, nbx, nby, nzs, dist, BAND_VOX)
            used = dist.reshape(len(sel), -1).min(1) < BAND_VOX
            if used.any():
                lin = sel[used]
                cells = np.column_stack([lin % nbx, (lin // nbx) % nby, lin // per_layer]).astype(np.int64)
                ins = _inside_bricks(cells, *par)
                datas.append(_encode_bricks(dist[used], ins, h, band))
                keep_lin.append(lin)
        z0 = z1
    keep = np.concatenate(keep_lin) if keep_lin else np.zeros(0, np.int64)
    data = (np.concatenate(datas) if datas
            else np.zeros((0, BRICK_S, BRICK_S, BRICK_S), np.uint8))
    bmap = np.empty((ncell, 2), np.float32)
    bmap[:, 0] = -1
    bmap[keep, 0] = np.arange(len(keep), dtype=np.float32)
    bmap[:, 1] = cd
    st["sample_evals"] = int(evals)
    st["t_bricks"] = time.time() - t1
    st["bricks"] = int(len(keep))
    st["bytes"] = int(len(keep) * BRICK_BYTES + ncell * 8)
    st["t_total"] = time.time() - t0
    out = {"h": float(h), "band": float(band), "origin": [float(v) for v in origin],
           "bricks": [nbx, nby, nbz], "bmap": bmap, "data": data, "stats": st}
    say(f"grid h={h:.3f} cells={ncell} cand={len(cand)} bricks={len(keep)} "
        f"bytes={st['bytes'] / 2**20:.2f}MB tris={len(F)} t={st['t_total']:.1f}s")
    if check:
        t1 = time.time()
        out["check"] = check_grid(shape, out, V, F, n=n_check)
        st["t_check"] = time.time() - t1
        say("check " + ", ".join(f"{k}={v:.4g}" if isinstance(v, float) else f"{k}={v}"
                                 for k, v in out["check"].items()))
    return out


def grid_eval(g, p):
    """Evaluate a build_grid result at shape-local points p (N,3) through sdfeval.grid_shape_sdf."""
    atlas, _ = pack_atlas([g["data"]])
    spec = {"h": g["h"], "band": g["band"], "origin": g["origin"], "bricks": g["bricks"],
            "bmapOffset": 0}
    return sdfeval.grid_shape_sdf(spec, g["bmap"], atlas, p)


def check_grid(shape, g, V, F, n: int = 4000, seed: int = 1) -> dict:
    """Accuracy / thin-wall / round-trip verification of an encoded grid (all via sdfeval).

    surf_*  |grid sdf| on true-surface points (surfsample.sample_surface: mesh nodes + UV samples);
            surf_uv_* only the UV samples (face interiors; mesh nodes sit mostly on edges, where
            trilinear interpolation rounds the corner by up to ~h/2)
    wall_*  UV samples (face interiors) stepped inward by min(t_local/2, h) along the inward
            normal (t_local = inward ray thickness): fraction with grid sdf < 0, over all points
            (wall_neg_frac) and over points that are truly >= h/4 deep (open3d reference,
            wall_neg_frac_deep; excludes points that landed next to an edge or in a sliver) and
            over deep points whose t_local >= 2.2h (wall_neg_frac_thick: the h <= t/2.2 guarantee)
    rt_*    random points within 0.9*band of the surface: |grid - open3d signed distance|,
            rt_sign_bad = sign disagreements where |reference| > h/4
    """
    h, band = g["h"], g["band"]
    rng = np.random.default_rng(seed)
    P, src = surfsample.sample_surface(shape, n_uv=n, deflection=max(h / 2, 0.01), max_mesh=n,
                                       seed=seed, angular=ANGULAR)
    c = V.mean(0)
    sc = _scene(V - c, F)
    ds = grid_eval(g, P)
    # thin-wall survival
    U = P[src == 1]
    cp = sc.compute_closest_points(o3d.core.Tensor((U - c).astype(np.float32)))
    N = cp["primitive_normals"].numpy().astype(np.float64)
    N /= np.maximum(np.linalg.norm(N, axis=1), 1e-12)[:, None]
    tl = _inward_thickness(V, F, cp["points"].numpy() + c, N, eps=1e-3 * h)   # from the mesh
    step = np.where(np.isfinite(tl), np.minimum(tl / 2, h), h)
    W = U - N * step[:, None]
    dw = grid_eval(g, W)
    deep = _chunked(sc.compute_signed_distance, W - c, nsamples=3) <= -0.25 * h
    thick = deep & np.isfinite(tl) & (tl >= 2.2 * h)
    du = np.abs(ds[src == 1])
    # round trip near the surface
    Q = P + rng.normal(size=P.shape) * (0.5 * band)
    ref = _chunked(sc.compute_signed_distance, Q - c, nsamples=3)
    m = np.abs(ref) < 0.9 * band
    dq = grid_eval(g, Q[m])
    err = np.abs(dq - ref[m])
    far = np.abs(ref[m]) > 0.25 * h
    return {
        "n_surf": int(len(P)),
        "surf_max": float(np.abs(ds).max()), "surf_rms": float(np.sqrt(np.mean(ds ** 2))),
        "surf_p99": float(np.percentile(np.abs(ds), 99)),
        "surf_uv_max": float(du.max()) if len(du) else 0.0,
        "surf_uv_p99": float(np.percentile(du, 99)) if len(du) else 0.0,
        "wall_n": int(len(U)), "wall_neg_frac": float((dw < 0).mean()) if len(U) else 1.0,
        "wall_n_deep": int(deep.sum()),
        "wall_neg_frac_deep": float((dw[deep] < 0).mean()) if deep.any() else 1.0,
        "wall_n_thick": int(thick.sum()),
        "wall_neg_frac_thick": float((dw[thick] < 0).mean()) if thick.any() else 1.0,
        "wall_tlocal_p1": float(np.percentile(tl[np.isfinite(tl)], 1)) if np.isfinite(tl).any() else 0.0,
        "rt_n": int(m.sum()), "rt_max": float(err.max()) if len(err) else 0.0,
        "rt_rms": float(np.sqrt(np.mean(err ** 2))) if len(err) else 0.0,
        "rt_p99": float(np.percentile(err, 99)) if len(err) else 0.0,
        "rt_sign_bad": float((np.sign(dq[far]) != np.sign(ref[m][far])).mean()) if far.any() else 0.0,
    }
