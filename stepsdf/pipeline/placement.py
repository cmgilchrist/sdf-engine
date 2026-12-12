"""World placement of a converted model (config "placement").

Rotaries and other bench-top accessories are modeled in CAD in whatever frame the designer used.
The library puts every model in a Z-up world with its mounting face down on the floor plane (z = 0):

  "placement": {
     "rotate": [{"axis": [1,0,0], "deg": 90}],     # applied in order, about the CAD origin
     "floor": "mountingFace",                      # or "bboxMin"
     "mountingFace": {"solidIndex"|"nameRegex": ..., "side": "min"},  # z of that solid's lowest face after rotation
     "center": "xy"                                # optional: centre the model bbox on x=y=0
  }

All config geometry hints (group axis origin/dir, fit.axisParallelTo, match.bbox, expect centres)
are written in the CAD frame; apply_placement() moves them with the model so fits stay valid.
The transform is recorded in manifest["placement"] (4x4, CAD -> world) for traceability.
"""
import re
import numpy as np


def _rot(axis, deg):
    a = np.asarray(axis, float); a /= np.linalg.norm(a)
    t = np.radians(deg); c, s = np.cos(t), np.sin(t)
    K = np.array([[0, -a[2], a[1]], [a[2], 0, -a[0]], [-a[1], a[0], 0]])
    R = np.eye(3) + s * K + (1 - c) * K @ K
    R[np.abs(R) < 1e-15] = 0.0
    return R


def _solid_bbox(rec, M):
    from stepread import world_solid
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib
    b = Bnd_Box(); BRepBndLib.AddOptimal_s(world_solid(rec), b, False, False)
    x0, y0, z0, x1, y1, z1 = b.Get()
    corners = np.array([[x, y, z] for x in (x0, x1) for y in (y0, y1) for z in (z0, z1)])
    w = corners @ M[:3, :3].T + M[:3, 3]
    return w.min(0), w.max(0)


def _sel(rec, m):
    if "solidIndex" in m:
        ids = m["solidIndex"] if isinstance(m["solidIndex"], list) else [m["solidIndex"]]
        if rec.solid_index in ids: return True
    if "nameRegex" in m and re.search(m["nameRegex"], rec.step_name or rec.name): return True
    return False


def apply_placement(cfg, recs, log=print):
    pl = cfg.get("placement")
    if not pl:
        return None
    M = np.eye(4)
    for r in pl.get("rotate", []):
        R4 = np.eye(4); R4[:3, :3] = _rot(r["axis"], r["deg"]); M = R4 @ M
    los, his = [], []
    for rec in recs:
        lo, hi = _solid_bbox(rec, M); los.append(lo); his.append(hi)
    lo, hi = np.min(los, 0), np.max(his, 0)
    t = np.zeros(3)
    if pl.get("center") == "xy":
        t[:2] = -(lo[:2] + hi[:2]) / 2
    floor = pl.get("floor", "bboxMin")
    if floor == "mountingFace":
        mf = pl["mountingFace"]
        if "pointCad" in mf:
            t[2] = -(M[:3, :3] @ np.asarray(mf["pointCad"], float))[2]
        else:
            zs = [los[i][2] for i, rec in enumerate(recs) if _sel(rec, mf)]
            if not zs: raise RuntimeError("placement.mountingFace matched no solid")
            t[2] = -min(zs)
    else:
        t[2] = -lo[2]
    T = np.eye(4); T[:3, 3] = t; M = T @ M
    for rec in recs:
        rec.xf = M @ rec.xf
    R, tt = M[:3, :3], M[:3, 3]
    P = lambda p: (R @ np.asarray(p, float) + tt).tolist()
    D = lambda d: (R @ np.asarray(d, float)).tolist()
    for g in cfg.get("groups", []):
        ax = g.get("axis") or {}
        if "origin" in ax: ax["origin"] = P(ax["origin"])
        if "dir" in ax: ax["dir"] = D(ax["dir"])
        fit = ax.get("fit") or {}
        if "axisParallelTo" in fit: fit["axisParallelTo"] = D(fit["axisParallelTo"])
        m = g.get("match") or {}
        if "bbox" in m:
            c = np.array([[x, y, z] for x in (m["bbox"]["min"][0], m["bbox"]["max"][0])
                          for y in (m["bbox"]["min"][1], m["bbox"]["max"][1])
                          for z in (m["bbox"]["min"][2], m["bbox"]["max"][2])]) @ R.T + tt
            m["bbox"] = {"min": c.min(0).tolist(), "max": c.max(0).tolist()}
        if g.get("expect"):
            g["expect"] = {k: P(v) for k, v in g["expect"].items()}
    log(f"placement: CAD->world {np.round(M, 6).tolist()}  (floor z=0 via {floor})")
    cfg["_placementMatrix"] = M.tolist()
    return M
