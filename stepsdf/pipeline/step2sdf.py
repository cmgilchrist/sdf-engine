#!/usr/bin/env python3
"""STEP -> SDF library converter (docs/SPEC.md).

    python3 pipeline/step2sdf.py <step file> --model <id> [--config configs/<id>.json]

Stages (timed individually, see REPORT.md):
  read      XCAF read: names, colors (incl. sub-shape colors), assembly paths, placements; flatten
  instance  identical solids share one shape (XCAF prototypes + geometric matching)
  groups    kinematic groups from the config, rotary axes refined from the B-rep
  exact     exact recognizers per shape in parallel (recognize.py: box/cylinder/revolve/extrude/CSG,
            sheetmetal.py: plates + bends); every result verified to <= 0.02 mm on true-surface points
  grid      remaining shapes: wall thickness, global voxel size within the 64 MB budget, narrow-band
            sampling against a fine tessellation (gridsdf.py)
  write     manifest.json + sdf.bin + NOTICE.txt
  verify    re-load the written library with sdfeval.py and measure |sdf| on >= 2000 true-surface
            points per shape, instance transforms, model / part bounding boxes -> report.json, REPORT.md
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import pickle
import sys
import time

import numpy as np

os.environ.setdefault("NUMBA_THREADING_LAYER", "omp")   # TBB here is too old (noisy warning)
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

from OCP.Bnd import Bnd_Box  # noqa: E402
from OCP.BRepBndLib import BRepBndLib  # noqa: E402
from OCP.BRepTools import BRepTools  # noqa: E402

import groups as groups_mod  # noqa: E402
import kinematics as kin_mod  # noqa: E402
import materials as materials_mod  # noqa: E402
import report as report_mod  # noqa: E402
import sdfeval  # noqa: E402
from instancing import char_points, group_instances  # noqa: E402
from libwriter import write_library  # noqa: E402
from par import run_parallel  # noqa: E402
from stepread import assign_solid_indices, read_step, world_solid  # noqa: E402

TOL = 0.02                      # exactness tolerance (mm) — never relaxed
SHEET_T2VA = 4.5                # 2V/A below this: sheet-metal recognizer is worth trying
CODE_FILES = ("recognize.py", "sheetmetal.py", "primbuild.py", "sdfeval.py", "surfsample.py",
              "profiles.py", "patches.py")

# globals shared with forked workers
RECS: list = []
INST: list = []
GRID_H: dict = {}
SHAPES: list = []
INFO: list = []
LIB = None
WBOX: list = []                 # optimal world bbox per RECS index (computed once, reused by extent_job)
LOGF = None
WORK = ""


def log(*a):
    msg = " ".join(str(x) for x in a)
    line = f"[{time.strftime('%H:%M:%S')}] {msg}"
    print(line, flush=True)
    if LOGF:
        LOGF.write(line + "\n")
        LOGF.flush()


def bbox_of(shape, optimal=True):
    b = Bnd_Box()
    if optimal:
        BRepBndLib.AddOptimal_s(shape, b, False, False)
    else:
        BRepBndLib.Add_s(shape, b, False)
    x0, y0, z0, x1, y1, z1 = b.Get()
    return np.array([x0, y0, z0]), np.array([x1, y1, z1])


ROUTING_VERSION = "2"           # bump when exact_job's recognizer routing changes (cache key)


def code_hash(files=CODE_FILES) -> str:
    h = hashlib.sha1(ROUTING_VERSION.encode())
    for f in files:
        p = os.path.join(HERE, f)
        if os.path.exists(p):
            with open(p, "rb") as fh:
                h.update(fh.read())
    return h.hexdigest()[:12]


def shape_key(solid) -> str:
    """Content hash of the solid's geometry: BREP text without triangulation and without the
    TShape state-flag lines (meshing other stages do flips the 'checked'/'modified' bits)."""
    import io
    import re as _re
    from OCP.TopTools import TopTools_FormatVersion
    buf = io.BytesIO()
    BRepTools.Write_s(solid, buf, False, False, TopTools_FormatVersion.TopTools_FormatVersion_VERSION_1)
    txt = _re.sub(rb"(?m)^[01]{7}\r?$", b"", buf.getvalue())
    return hashlib.sha1(txt).hexdigest()[:16]


def sha256_file(path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for blk in iter(lambda: f.read(1 << 20), b""):
            h.update(blk)
    return h.hexdigest()


# ---------------------------------------------------------------------------------------------
# per-shape jobs (run in forked children)
# ---------------------------------------------------------------------------------------------
def _sheet(solid):
    from sheetmetal import recognize_sheet
    return recognize_sheet(solid, tol=TOL, time_budget=ARGS.recog_budget)


def _general(solid):
    from recognize import recognize
    return recognize(solid, tol=TOL, time_budget=ARGS.recog_budget)


def exact_job(sid):
    """Sheet-metal recognizer first (rejects unsupported shapes instantly and solves plain plates
    in seconds), then the general recognizer. Each runs in its own forked child with a hard time
    limit, because the recognizers' time budgets are only soft (OCC calls cannot be interrupted)."""
    solid = RECS[SHAPES[sid]["rep"]].local
    t0 = time.time()
    tried = []
    res = None
    for which, fn, limit in (("sheet", _sheet, ARGS.recog_budget + 60),
                             ("general", _general, 2 * ARGS.recog_budget)):
        t1 = time.time()
        r = run_parallel(lambda _: fn(solid), [0], nproc=1, timeout=limit, log=lambda *a: None)[0]
        if isinstance(r, TimeoutError):
            tried.append(f"{which}: timeout ({limit:.0f}s)")
        elif isinstance(r, Exception):       # a recognizer crash must not kill the run
            tried.append(f"{which}: error {str(r).splitlines()[0][:120]}")
        else:
            res = r
            tried.append(f"{which}: {'ok' if res else 'no'} ({time.time() - t1:.1f}s)")
        if res is not None:
            break
    if res is not None:
        v = res.get("verify", {})
        assert v.get("ok") and v.get("max_err", 1e9) <= TOL, "recognizer returned unverified result"
    return dict(res=res, time=time.time() - t0, tried=tried)


def hybrid_job(sid):
    """Exact sheet pieces + grid patches (patches.py); the patch B-rep is handed back as a file."""
    from patches import hybrid_sheet
    t0 = time.time()
    r = hybrid_sheet(RECS[SHAPES[sid]["rep"]].local, tol=TOL, time_budget=ARGS.hybrid_budget)
    if r is None:
        return dict(res=None, time=time.time() - t0)
    path = os.path.join(WORK, "cache", f"patch_{sid}_{os.getpid()}.brep")
    BRepTools.Write_s(r.pop("patch"), path)
    r["patchFile"] = path
    return dict(res=r, time=time.time() - t0)


def wall_job(sid):
    from gridsdf import wall_thickness
    return wall_thickness(RECS[SHAPES[sid]["rep"]].local)


def grid_job(args):
    sid, h = args
    from gridsdf import build_grid
    t0 = time.time()
    g = build_grid(RECS[SHAPES[sid]["rep"]].local, h)
    g["time"] = time.time() - t0
    return g


def verify_job(sid):
    """Accuracy of the WRITTEN library for one shape + instance transform check."""
    from surfsample import sample_surface
    rep = SHAPES[sid]["rep"]
    solid = RECS[rep].local
    t0 = time.time()
    # tessellation vertices lie exactly on the surface at any deflection; 0.005 mm on multi-metre
    # shells would need GBs, so the deflection grows with the part (UV samples are unaffected)
    defl = max(0.005, 1e-5 * INFO[sid]["diag"])
    P, src = sample_surface(solid, n_uv=ARGS.verify_points, deflection=defl, max_mesh=20000, seed=7,
                            angular=0.5)           # 0.1 rad degenerates on some eccentric extrusions
    hyb = SHAPES[sid].get("hybrid")
    keep = np.ones(len(P), bool)
    out = {}
    if hyb:
        # exact part: judged outside its grid patches; the union of both instances on everything
        from patches import in_boxes
        from primbuild import volume_probe
        keep = ~in_boxes(P, hyb["boxes"])
        du = np.abs(np.minimum(LIB.shape_sdf(sid, P), LIB.shape_sdf(hyb["patchShape"], P)))
        Q, dref, band = volume_probe(solid)
        m = np.abs(dref) > max(band, 2.0 * GRID_H.get(hyb["patchShape"], 0.0))
        dq = np.minimum(LIB.shape_sdf(sid, Q[m]), LIB.shape_sdf(hyb["patchShape"], Q[m]))
        out.update(unionMax=float(du.max()), unionRms=float(np.sqrt(np.mean(du * du))),
                   unionSignBad=int(np.sum(np.sign(dq) != np.sign(dref[m]))), unionVolProbes=int(m.sum()),
                   exactSurfaceFrac=float(keep.mean()))
        P, src = P[keep], src[keep]
    d = np.abs(LIB.shape_sdf(sid, P))
    out.update(n=int(len(P)), n_uv=int((src == 1).sum()), max=float(d.max()),
               rms=float(np.sqrt(np.mean(d * d))), p99=float(np.percentile(d, 99)),
               max_vertex=float(d[src == 0].max()) if (src == 0).any() else 0.0,
               max_uv=float(d[src == 1].max()) if (src == 1).any() else 0.0)
    # instance transforms: characteristic points of every placed solid against the library
    worst = 0.0
    for iid in SHAPES[sid]["members"]:
        Q = char_points(world_solid(RECS[iid]))
        if hyb and len(Q):
            from patches import in_boxes
            inv = sdfeval.inv_mat4(INST[iid]["xf"])
            Q = Q[~in_boxes(Q @ inv[:3, :3].T + inv[:3, 3], hyb["boxes"])]
        if len(Q):
            worst = max(worst, float(np.abs(LIB.instance_sdf(iid, Q)).max()))
    out["inst_max"] = worst
    out["deflection"] = defl
    out["time"] = time.time() - t0
    return out


def extent_job(args):
    """Exact B-rep extreme along +-axis vs. the library's surface along the same line."""
    iid, axis, sgn = args
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.gp import gp_Dir, gp_Pln, gp_Pnt
    solid = world_solid(RECS[iid])
    lo, hi = WBOX[iid]                                # == bbox_of(solid), computed in the write stage
    e = np.zeros(3)
    e[axis] = sgn
    L = float(np.linalg.norm(hi - lo)) * 2 + 10
    c = (lo + hi) / 2
    o = c + e * (L / 2)
    pln = gp_Pln(gp_Pnt(*o), gp_Dir(*e))
    face = BRepBuilderAPI_MakeFace(pln, -L, L, -L, L).Face()
    ext = BRepExtrema_DistShapeShape(solid, face)
    p = ext.PointOnShape1(1)
    p = np.array([p.X(), p.Y(), p.Z()])
    step_val = float(hi[axis] if sgn > 0 else lo[axis])
    # the extreme point may be a corner/edge (flat extreme faces): probe a patch of parallel lines
    # around it and take the outermost library surface crossing
    u, w = np.eye(3)[(axis + 1) % 3], np.eye(3)[(axis + 2) % 3]
    ts = np.linspace(-3.0, 3.0, 601)
    best = None                                       # (refined root t, line point q)
    center, half = p, 1.5
    for _level in range(4):               # coarse-to-fine patch search (narrow lands / edges)
        g = np.linspace(-half, half, 9)
        Q = np.array([center + a_ * u + b_ * w for a_ in g for b_ in g])
        F = LIB.instance_sdf(iid, (Q[:, None, :] + ts[None, :, None] * e).reshape(-1, 3)).reshape(len(Q), -1)
        lo_t, hi_t, rows = [], [], []
        for r in range(len(Q)):
            idx = np.where((F[r, :-1] <= 0) & (F[r, 1:] > 0))[0]
            if len(idx):
                rows.append(r)
                lo_t.append(ts[idx[-1]])
                hi_t.append(ts[idx[-1] + 1])
        if not rows:
            break
        lo_t, hi_t, Qr = np.array(lo_t), np.array(hi_t), Q[rows]
        for _ in range(40):                           # batched bisection of every line's root
            m = 0.5 * (lo_t + hi_t)
            inside = LIB.instance_sdf(iid, Qr + m[:, None] * e) <= 0
            lo_t, hi_t = np.where(inside, m, lo_t), np.where(inside, hi_t, m)
        k = int(np.argmax(lo_t))
        if best is None or lo_t[k] > best[0]:
            best = (float(lo_t[k]), Qr[k])
        center, half = best[1], half / 4
    if best is None:
        return dict(step=step_val, lib=None, err=None)
    t, q = best
    libv = float(q[axis] + sgn * t)
    return dict(step=step_val, lib=libv, err=float(sgn * (libv - step_val)), point=p.tolist())


# ---------------------------------------------------------------------------------------------
def main():
    global RECS, SHAPES, INFO, LIB, LOGF, ARGS, INST, WBOX
    ap = argparse.ArgumentParser(description="STEP -> SDF library converter")
    ap.add_argument("step_path", metavar="step")
    ap.add_argument("--model", required=True)
    ap.add_argument("--config")
    ap.add_argument("--out", help="output dir (default library/<model>)")
    ap.add_argument("--jobs", type=int, default=os.cpu_count() or 8)
    ap.add_argument("--budget-mb", type=float, default=64.0)
    ap.add_argument("--recog-timeout", type=float, default=1200.0,
                    help="hard limit per shape for all recognizers together (s)")
    ap.add_argument("--recog-budget", type=float, default=300.0,
                    help="recognizer time budget (s): soft for the recognizer, hard limit "
                         "budget+60 s for sheet metal and 2x budget for the general recognizer")
    ap.add_argument("--hybrid-budget", type=float, default=1200.0,
                    help="sheet analysis time budget for exact+patch hybrids")
    ap.add_argument("--no-hybrid", action="store_true", help="never split shapes into exact + patches")
    ap.add_argument("--verify-points", type=int, default=3000, help="UV surface samples per shape")
    ap.add_argument("--no-cache", action="store_true", help="ignore cached recognition results")
    ap.add_argument("--no-exact", action="store_true", help="debug: send everything to the grid")
    ARGS = ap.parse_args()
    args = ARGS
    out = args.out or os.path.join(ROOT, "library", args.model)
    work = os.path.join(ROOT, "work", args.model)
    global WORK
    WORK = work
    os.makedirs(out, exist_ok=True)
    os.makedirs(os.path.join(work, "cache"), exist_ok=True)
    LOGF = open(os.path.join(work, "build.log"), "w")
    cfg = {}
    if args.config:
        with open(args.config) as f:
            cfg = json.load(f)          # (modified in place by splits/fits; the file is never written)
    T = {}
    t_all = time.time()

    # 1. read --------------------------------------------------------------------------------
    t = time.time()
    RECS, _doc, _st = read_step(args.step_path, log=log)
    if '"solidIndex"' in json.dumps(cfg):
        assign_solid_indices(args.step_path, RECS, log=log)
    excl = set(cfg.get("excludeSolids") or [])    # option variants / accessories left out of the library entry
    if excl:
        n0 = len(RECS)
        RECS[:] = [r for r in RECS if r.solid_index not in excl]
        for k_, r_ in enumerate(RECS):
            r_.idx = k_
        log(f"excludeSolids: dropped {n0 - len(RECS)} of {n0} solids")
    parts = cfg.get("parts") or {}
    for rec in RECS:                       # config "parts": human names keyed by solidIndex
        if str(rec.solid_index) in parts:
            rec.name = f"{parts[str(rec.solid_index)]} [solid {rec.solid_index}]"
    split_rep, split_fits = groups_mod.apply_splits(cfg, RECS, log=log)
    from placement import apply_placement   # config "placement": Z-up, mounting face on z=0
    apply_placement(cfg, RECS, log=log)
    T["read"] = time.time() - t

    # 2. instancing --------------------------------------------------------------------------
    t = time.time()
    SHAPES, inst = group_instances(RECS, log=log)
    INFO = []
    for sh in SHAPES:
        s = sh["sig"]
        lo, hi = bbox_of(RECS[sh["rep"]].local)
        hist = dict(s["hist"])
        nf = sum(hist.values())
        rev = sum(hist.get(k, 0) for k in ("Cylinder", "Cone", "Torus", "Sphere"))
        INFO.append(dict(volume=s["vol"], area=s["area"], t2va=2 * s["vol"] / s["area"],
                         lo=lo, hi=hi, dims=(hi - lo), diag=float(np.linalg.norm(hi - lo)),
                         hist=hist, revfrac=rev / max(nf, 1),
                         name=RECS[sh["rep"]].name, count=len(sh["members"])))
    T["instance"] = time.time() - t

    # 3. groups ------------------------------------------------------------------------------
    t = time.time()
    groups, gid = groups_mod.build_groups(cfg, RECS, inst, log=log)
    wsolids = [world_solid(r) for r in RECS]
    wbox = [bbox_of(w) for w in wsolids]
    cpts = [char_points(w) for w in wsolids]
    by_sidx = {r.solid_index: r for r in RECS}
    # provisional joint fit (axes for envelopes / coaxiality), link assignment, final fit
    import copy
    prov = copy.deepcopy(groups)
    kin_mod.fit_joints(prov, cfg.get("groups", []), gid, RECS, wsolids, by_sidx,
                       copy.deepcopy([{k: v for k, v in f.items() if k != "_solid"} for f in split_fits]),
                       log=lambda *a: None)
    link_rep = kin_mod.assign_links(prov, gid, RECS, wsolids, wbox, cpts, nproc=args.jobs, log=log)
    joint_fits = kin_mod.fit_joints(groups, cfg.get("groups", []), gid, RECS, wsolids, by_sidx,
                                    split_fits, log=log)
    for g in groups:
        g["instances"] = sum(1 for x in gid if x == g["id"])
    T["groups"] = time.time() - t

    # 4. exact recognition -------------------------------------------------------------------
    t = time.time()
    chash = code_hash(tuple(f for f in CODE_FILES if f != "patches.py"))   # exact recognizers
    hhash = code_hash()                                                     # + hybrid patches
    exact = {}
    todo = []
    keys = {}
    for sid in range(len(SHAPES)):
        if args.no_exact:
            exact[sid] = dict(res=None, time=0.0, tried=["disabled"])
            continue
        keys[sid] = shape_key(RECS[SHAPES[sid]["rep"]].local)
        cp = os.path.join(work, "cache", f"exact_{keys[sid]}_{chash}.pkl")
        if not args.no_cache and os.path.exists(cp):
            with open(cp, "rb") as f:
                exact[sid] = pickle.load(f)
            exact[sid]["cached"] = True
            if any("failed" in x or "timeout" in x for x in exact[sid]["tried"]):
                del exact[sid]            # killed runs are retried, not cached
        if sid not in exact:
            todo.append(sid)
    log(f"exact: {len(todo)} shapes to recognize ({len(exact)} cached), {args.jobs} workers")
    # biggest first for better load balancing
    todo.sort(key=lambda s: -INFO[s]["hist"].__len__() - sum(INFO[s]["hist"].values()))
    res = run_parallel(exact_job, todo, nproc=args.jobs, timeout=args.recog_timeout, log=log,
                       label="exact shape")
    for sid in todo:
        r = res[sid]
        if isinstance(r, Exception):
            r = dict(res=None, time=args.recog_timeout, tried=[f"failed: {str(r).splitlines()[0]}"])
        exact[sid] = r
        with open(os.path.join(work, "cache", f"exact_{keys[sid]}_{chash}.pkl"), "wb") as f:
            pickle.dump(r, f)
    for sid in range(len(SHAPES)):
        r = exact[sid]
        if r["res"]:
            v = r["res"]["verify"]
            log(f"  shape {sid:3d} {INFO[sid]['name'][:32]:32s} EXACT {r['res']['method']:18s} "
                f"prims {len(r['res']['prims']):4d} segs {len(r['res']['segs']):5d} "
                f"max {v['max_err']:.2e} ({r['time']:.1f}s{' cached' if r.get('cached') else ''})")
        else:
            log(f"  shape {sid:3d} {INFO[sid]['name'][:32]:32s} grid  ({'; '.join(r['tried'])})")
    T["exact"] = time.time() - t

    # 4b. hybrids: sheet-metal shapes rejected for a few unsupported faces -> exact part + grid patches
    t = time.time()
    hyb_sids = [] if args.no_hybrid else [
        s_ for s_ in range(len(SHAPES)) if not exact[s_]["res"] and INFO[s_]["t2va"] <= SHEET_T2VA
        and INFO[s_]["diag"] > 150]
    hyb, todo = {}, []
    for s_ in hyb_sids:
        cp = os.path.join(work, "cache", f"hybrid_{keys[s_]}_{hhash}.pkl")
        if not args.no_cache and os.path.exists(cp):
            with open(cp, "rb") as f:
                hyb[s_] = pickle.load(f)
            if hyb[s_]["res"] and not os.path.exists(hyb[s_]["res"]["patchFile"]):
                del hyb[s_]
        if s_ not in hyb:
            todo.append(s_)
    log(f"hybrid: {len(hyb_sids)} candidates ({len(todo)} to analyse)")
    hres = run_parallel(hybrid_job, todo, nproc=min(args.jobs, 4), timeout=args.hybrid_budget * 1.5 + 300,
                        log=log, label="hybrid shape")
    for s_ in todo:
        r = hres[s_]
        hyb[s_] = r if not isinstance(r, Exception) else dict(res=None, time=0.0, error=str(r).splitlines()[0])
        with open(os.path.join(work, "cache", f"hybrid_{keys[s_]}_{hhash}.pkl"), "wb") as f:
            pickle.dump(hyb[s_], f)
    from OCP.BRep import BRep_Builder
    from OCP.TopoDS import TopoDS_Shape
    from stepread import SolidRec
    for s_ in hyb_sids:
        r = hyb[s_]["res"]
        if not r:
            exact[s_]["tried"].append(f"hybrid: no ({hyb[s_].get('error', '')}{hyb[s_]['time']:.0f}s)")
            continue
        patch = TopoDS_Shape()
        BRepTools.Read_s(patch, r["patchFile"], BRep_Builder())
        exact[s_] = dict(res=dict(method="sheet+patches", prims=r["prims"], segs=r["segs"],
                                  verify=dict(ok=True, max_err=r["outsideMax"], sign_bad=None)),
                         time=exact[s_]["time"] + hyb[s_]["time"], tried=exact[s_]["tried"] + ["hybrid: ok"])
        new_sid = len(SHAPES)
        members = []
        for i in SHAPES[s_]["members"]:
            src = RECS[i]
            rec = SolidRec(idx=len(RECS), name=f"{src.name} [grid patch]", path=src.path,
                           proto=f"patch:{s_}", local=patch, xf=inst[i]["xf"], color=src.color,
                           color_src=src.color_src, solid_index=src.solid_index, step_name=src.step_name)
            RECS.append(rec)
            inst.append(dict(shape=new_sid, xf=inst[i]["xf"]))
            gid.append(gid[i])
            members.append(rec.idx)
        from instancing import signature
        sg = signature(patch)
        lo, hi = bbox_of(patch)
        SHAPES.append(dict(rep=members[0], members=members, sig=sg, patch_of=s_))
        INFO.append(dict(volume=sg["vol"], area=sg["area"], t2va=2 * sg["vol"] / sg["area"], lo=lo, hi=hi,
                         dims=hi - lo, diag=float(np.linalg.norm(hi - lo)), hist=dict(sg["hist"]),
                         revfrac=0.0, name=f"{INFO[s_]['name']} [grid patch]", count=len(members)))
        exact[new_sid] = dict(res=None, time=0.0, tried=[f"grid patch of shape {s_}"])
        SHAPES[s_]["hybrid"] = dict(boxes=r["boxes"], patchShape=new_sid, exactAreaFrac=r["exactAreaFrac"],
                                    patchVolumeFrac=r["patchVolumeFrac"], notes=r["notes"])
        log(f"  shape {s_:3d} {INFO[s_]['name'][:32]:32s} HYBRID exact {len(r['prims'])} prims "
            f"({100 * r['exactAreaFrac']:.2f}% area) + grid patch shape {new_sid} "
            f"({100 * r['patchVolumeFrac']:.2f}% volume): {r['notes']}")
    for g in groups:
        g["instances"] = sum(1 for x in gid if x == g["id"])
    INST = inst
    T["hybrid"] = time.time() - t

    # 5. grid ----------------------------------------------------------------------------------
    t = time.time()
    grid_sids = [s for s in range(len(SHAPES)) if not exact[s]["res"]]
    grids, grid_info, atlas = {}, {}, None
    if grid_sids:
        from gridsdf import choose_h, pack_atlas
        wt = run_parallel(wall_job, grid_sids, nproc=args.jobs, timeout=1800, log=log, label="wall")
        items = []
        for sid in grid_sids:
            w = wt[sid]
            if isinstance(w, Exception):
                w = INFO[sid]["t2va"]
                log(f"  shape {sid}: wall thickness failed, using 2V/A = {w:.3f}")
            INFO[sid]["t_wall"] = float(w)
            # config "grid": relaxSolids (solid indices) get their wall cap h <= t_wall/2.2 loosened by
            # "relax" (parts hidden in the default view / not visually critical), so the budget goes to
            # the visible castings instead of the enclosure sheet metal.
            gcfg = cfg.get("grid") or {}
            rel = set(gcfg.get("relaxSolids") or [])
            members = [r.solid_index for r in RECS if inst[r.idx]["shape"] == sid] if rel else []
            relaxed = bool(members) and all(x in rel for x in members)
            items.append(dict(area=INFO[sid]["area"], dims=INFO[sid]["dims"],
                              t_wall=float(w) * (float(gcfg.get("relax", 1.0)) if relaxed else 1.0)))
        hs, grid_info = choose_h(items, budget_bytes=int(args.budget_mb * 2 ** 20))
        if os.environ.get("STEPSDF_PLAN_ONLY"):
            log("PLAN " + ", ".join(f"{sid}:{h:.2f}({INFO[sid]['name'][:18]})" for sid, h in zip(grid_sids, hs))
                + f" info h_global={grid_info.get('h_global')} total_bytes={grid_info.get('total_bytes')} over={grid_info.get('over_budget')}")
            sys.exit(0)
        # Over budget even at the wall caps -> allocate against the hard loadability limit instead:
        # the atlas is one WebGL2 3D texture (depth <= 2048 = 9*227 brick layers). Start from the
        # wall caps, coarsen the largest offenders only if the atlas cannot hold them (reported as
        # wall-cap violations), then spend the remaining room refining all shapes towards h_min.
        from gridsdf import _est_bricks
        grid_info["wallCapViolations"] = []
        # atlas bricks only (sheets: both sides share bricks); the bmap is a separate 2D texture
        est = lambda k, h: _est_bricks(items[k]["area"], items[k]["dims"], h, items[k]["t_wall"])[0]
        total = lambda hv: sum(est(k, h) for k, h in enumerate(hv))
        if grid_info.get("over_budget"):
            limit = 227 * 1024 * 0.9
            caps = [max(0.2, it["t_wall"] / 2.2) for it in items]
            hs = list(caps)
            while total(hs) > limit:
                k = max(range(len(hs)), key=lambda k: est(k, hs[k]))
                hs[k] *= 1.1
            lo_h, hi_h = 0.2, max(hs)                  # finest global h that still fits
            for _ in range(40):
                mid = 0.5 * (lo_h + hi_h)
                if total([min(h, mid) for h in hs]) <= limit:
                    hi_h = mid
                else:
                    lo_h = mid
            hs = [min(h, hi_h) for h in hs]
            grid_info.update(h_global=hi_h, predicted_bricks=int(total(hs)), allocation="atlas limit")
        # config "grid.hFixed": {solidIndex: h mm} pins the voxel size of the shapes made of those solids
        # (explicit per-part accuracy allocation; the rest keep the automatic choice above)
        hfix = {int(k_): float(v_) for k_, v_ in ((cfg.get("grid") or {}).get("hFixed") or {}).items()}
        if hfix:
            hs = list(hs)
            for k, sid in enumerate(grid_sids):
                mem = [r.solid_index for r in RECS if inst[r.idx]["shape"] == sid and r.solid_index in hfix]
                if mem:
                    hs[k] = hfix[mem[0]]
            grid_info["hFixed"] = {str(a_): b_ for a_, b_ in hfix.items()}
        for k, sid in enumerate(grid_sids):
            if hs[k] > items[k]["t_wall"] / 2.2 + 1e-9:
                grid_info["wallCapViolations"].append(dict(shape=sid, name=INFO[sid]["name"], h=hs[k],
                                                           wall=items[k]["t_wall"]))
        if grid_info["wallCapViolations"]:
            log(f"grid: atlas limit forces h > wall/2.2 on {len(grid_info['wallCapViolations'])} shapes: "
                + ", ".join(f"{v['shape']} h {v['h']:.2f} wall {v['wall']:.2f}"
                            for v in grid_info["wallCapViolations"]))
        log(f"grid: {len(grid_sids)} shapes, chosen h = "
            + ", ".join(f"{s}:{h:.3f}" for s, h in zip(grid_sids, hs)) + f"  info {grid_info}")
        hs = list(hs)
        built = {}
        todo_g = list(range(len(grid_sids)))
        max_bricks = 227 * 1024                       # atlas depth <= 2048 (one 3D texture)
        for _round in range(4):
            gres = run_parallel(grid_job, [(grid_sids[k], hs[k]) for k in todo_g],
                                nproc=max(1, min(3, args.jobs)), timeout=7200, log=log, label="grid shape")
            for k in todo_g:
                g = gres[(grid_sids[k], hs[k])]
                if isinstance(g, Exception):
                    raise RuntimeError(f"grid sampling failed for shape {grid_sids[k]}: {g}")
                built[k] = g
            nb = {k: len(built[k]["data"]) for k in built}
            total_b = sum(nb.values())
            if total_b <= max_bricks:
                break
            if _round == 3:                           # no rebuild left: keep hs == the built grids' h
                log(f"grid: {total_b} bricks still > atlas limit {max_bricks} after {_round + 1} rounds")
                break
            # measured correction: coarsen the shapes holding the most bricks (bricks ~ 1/h^2)
            order = sorted(nb, key=lambda k: -nb[k])
            sel, acc = [], 0
            for k in order:
                sel.append(k)
                acc += nb[k]
                if acc >= 0.5 * total_b:
                    break
            r = acc / max(0.95 * max_bricks - (total_b - acc), 1.0)
            for k in sel:
                hs[k] *= math.sqrt(r) * 1.02
            todo_g = sel
            log(f"grid: {total_b} bricks > atlas limit {max_bricks}; coarsening shapes "
                f"{[grid_sids[k] for k in sel]} by {math.sqrt(r) * 1.02:.3f}x and rebuilding")
        grid_info["wallCapViolations"] = [
            dict(shape=sid, name=INFO[sid]["name"], h=hs[k], wall=items[k]["t_wall"])
            for k, sid in enumerate(grid_sids) if hs[k] > items[k]["t_wall"] / 2.2 + 1e-9]
        datas = []
        for k, sid in enumerate(grid_sids):
            g = built[k]
            h = hs[k]
            grids[sid] = g
            GRID_H[sid] = float(g["h"])
            datas.append(g["data"])
            log(f"  shape {sid:3d} {INFO[sid]['name'][:32]:32s} GRID h {h:.3f} bricks {len(g['data'])} "
                f"bytes {g['stats'].get('bytes', 0)} ({g['time']:.1f}s)")
        atlas, bases = pack_atlas(datas)
        for (sid, _), b in zip(zip(grid_sids, hs), bases):
            grids[sid]["atlas_base"] = int(b)
    T["grid"] = time.time() - t

    # 6. materials + write ---------------------------------------------------------------------
    t = time.time()
    shape_of = [inst[i]["shape"] for i in range(len(RECS))]
    for sid in range(len(SHAPES)):
        r = exact[sid]["res"]
        meth = r["method"] if r else "grid"
        INFO[sid]["revolveish"] = (meth.startswith(("revolve", "cylinder", "csg:revolve"))
                                   or INFO[sid]["revfrac"] > 0.6)
    mats, mids, mwhy = materials_mod.assign_materials(cfg, RECS, shape_of, INFO, log=log)
    shapes_out = []
    for sid in range(len(SHAPES)):
        lo, hi = INFO[sid]["lo"], INFO[sid]["hi"]
        r = exact[sid]["res"]
        if r:
            m = 0.05
            st = dict(method=r["method"], prims=int(len(r["prims"])), segs=int(len(r["segs"])),
                      verifyMax=r["verify"]["max_err"], name=INFO[sid]["name"])
            shapes_out.append(dict(kind="exact", prims=r["prims"], segs=r["segs"], stats=st,
                                   aabb=[(lo - m).tolist(), (hi + m).tolist()]))
        else:
            g = grids[sid]
            m = max(0.05, g["h"])
            st = dict(method="grid", h=g["h"], bricks=int(len(g["data"])),
                      bytes=int(g["stats"].get("bytes", 0)), wall=INFO[sid].get("t_wall"),
                      name=INFO[sid]["name"])
            shapes_out.append(dict(kind="grid", stats=st, bmap=g["bmap"], atlas_base=g["atlas_base"],
                                   grid=dict(h=g["h"], origin=list(map(float, g["origin"])),
                                             bricks=list(map(int, g["bricks"])), band=g["band"]),
                                   aabb=[(lo - m).tolist(), (hi + m).tolist()]))
    gm = {g["id"]: g for g in groups}

    def group_mat(k, home=True):
        g = gm[k]
        ax = g["axis"]
        v = ax.get("home", 0.0) if home else 0.0
        if ax["type"] == "rotary":
            loc = sdfeval.axis_angle_mat4(ax["origin"], ax["dir"], math.radians(v))
        elif ax["type"] == "linear":
            loc = np.eye(4)
            loc[:3, 3] = np.asarray(ax["dir"]) * v
        else:
            loc = np.eye(4)
        return loc if g["parent"] < 0 else group_mat(g["parent"], home) @ loc

    insts_out = []
    world_lo, world_hi = np.full(3, np.inf), np.full(3, -np.inf)
    step_lo, step_hi = np.full(3, np.inf), np.full(3, -np.inf)
    # RECS[i].local / .xf are final after the read stage, so the optimal world bboxes from the groups
    # stage are reused (BRepBndLib.AddOptimal is the expensive part); only hybrid patch records
    # appended since then are computed here
    wbox_groups = wbox
    wbox = []
    for i, rec in enumerate(RECS):
        if i < len(wbox_groups):
            llo, lhi = wbox_groups[i]
        else:
            llo, lhi = bbox_of(world_solid(rec))  # group-local == STEP pose (axis value 0)
        wbox.append((llo, lhi))
        step_lo, step_hi = np.minimum(step_lo, llo), np.maximum(step_hi, lhi)
        sid = inst[i]["shape"]
        m = max(0.05, grids[sid]["h"]) if sid in grids else 0.05
        llo, lhi = llo - m, lhi + m
        G = group_mat(gid[i])
        corners = np.array([[x, y, z] for x in (llo[0], lhi[0]) for y in (llo[1], lhi[1])
                            for z in (llo[2], lhi[2])])
        wc = corners @ G[:3, :3].T + G[:3, 3]
        wlo, whi = wc.min(0), wc.max(0)
        world_lo, world_hi = np.minimum(world_lo, wlo), np.maximum(world_hi, whi)
        insts_out.append(dict(id=i, name=rec.name, stepName=rec.step_name, solidIndex=rec.solid_index,
                              path=rec.path, shape=sid, group=gid[i],
                              material=mids[i], xf=sdfeval.mat4_to_xf(inst[i]["xf"]),
                              aabb=[wlo.tolist(), whi.tolist()],
                              aabbLocal=[llo.tolist(), lhi.tolist()]))
    base = {
        "schema": "stepsdf/1", "model": args.model,
        "displayName": cfg.get("displayName", args.model),
        "source": {"file": os.path.basename(args.step_path), "sha256": sha256_file(args.step_path)},
        "units": "mm", "upAxis": cfg.get("upAxis", "Z"),
        "placement": cfg.get("_placementMatrix"), "floorZ": 0.0 if cfg.get("placement") else None,
        "bbox": {"min": world_lo.tolist(), "max": world_hi.tolist()},
        "materials": mats, "groups": groups,
        "converter": {"tolExact": TOL, "gridBudgetMB": args.budget_mb,
                      "stepPose": "STEP pose == all axis values 0"},
    }
    manifest = write_library(out, base, shapes_out, insts_out, atlas)
    T["write"] = time.time() - t

    # 7. verification ----------------------------------------------------------------------------
    t = time.time()
    LIB = sdfeval.Library.load(out)
    WBOX = wbox
    ver = run_parallel(verify_job, list(range(len(SHAPES))), nproc=args.jobs, timeout=3600, log=log,
                       label="verify shape")
    for sid in range(len(SHAPES)):
        if isinstance(ver[sid], Exception):
            ver[sid] = dict(error=str(ver[sid]).splitlines()[0])
    # bounding boxes: model extremes and the 5 largest parts (by bbox volume)
    def touching(axis, sgn):
        return max(range(len(RECS)), key=lambda i: wbox[i][1][axis] if sgn > 0 else -wbox[i][0][axis])
    ext_jobs = [(touching(a, s), a, s) for a in range(3) for s in (-1, 1)]
    vol_rank = sorted(range(len(RECS)), key=lambda i: -np.prod(INFO[inst[i]["shape"]]["dims"]))
    seen, big = set(), []
    for i in vol_rank:
        if RECS[i].name not in seen:
            seen.add(RECS[i].name)
            big.append(i)
        if len(big) == 5:
            break
    part_jobs = [(i, a, s) for i in big for a in range(3) for s in (-1, 1)]
    ext = run_parallel(extent_job, list(dict.fromkeys(ext_jobs + part_jobs)), nproc=args.jobs,
                       timeout=1800, log=log, label="extent")
    T["verify"] = time.time() - t
    T["total"] = time.time() - t_all

    rep = report_mod.build_report(args, cfg, manifest, RECS, SHAPES, INFO, inst, exact, grids,
                                  grid_info, ver, ext, ext_jobs, big, joint_fits, mwhy, T,
                                  step_bbox=(step_lo, step_hi), tol=TOL)
    rep["splits"] = report_mod._jsonable(split_rep)
    kin = kin_mod.write_kinematics(out, manifest, joint_fits, link_rep)
    rep["kinematics"] = report_mod._jsonable(dict(links=kin["links"], joints=kin["joints"],
                                                  linkAssignment=link_rep))
    report_mod.write_reports(out, rep)
    log(f"done in {T['total']:.1f}s -> {out}")
    log(report_mod.summary_text(rep))


if __name__ == "__main__":
    main()
