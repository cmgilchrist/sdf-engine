"""Re-place / re-material an existing library entry without re-converting.

    python3 pipeline/replace_entry.py library/<id> --config configs/<id>.json

Applies config "placement" (see placement.py) and config material rules (nameRegex) to an entry
whose shapes are already converted. Shapes live in their own local frames, so placement only
changes instance transforms, AABBs, joint origins/axes, the model bbox and the kinematics files.
Idempotent: the CAD->world matrix already applied is read from manifest["placement"] and undone first.
"""
import argparse, json, os, re, sys
import numpy as np
sys.path.insert(0, os.path.dirname(__file__))
from placement import _rot
import materials as matmod
from kinematics import write_kinematics


def xf4(v):
    M = np.eye(4); M[:3, :4] = np.asarray(v, float).reshape(3, 4); return M


def box_xf(M, box):
    lo, hi = np.asarray(box[0], float), np.asarray(box[1], float)
    c = np.array([[x, y, z] for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])])
    w = c @ M[:3, :3].T + M[:3, 3]
    return [w.min(0).tolist(), w.max(0).tolist()]


def regroup(man, kin, cfg):
    """Membership from config rules; joint axes from config where the conversion had no geometric fit.
    Config coordinates are CAD-frame; they are moved by the entry's current placement here."""
    P = np.asarray(man["placement"], float) if man.get("placement") else np.eye(4)
    byname = {g["name"]: g for g in man["groups"]}
    for cg in cfg.get("groups", []):
        g = byname.get(cg["name"])
        if g is None:
            continue
        m = cg.get("match") or {}
        ids = set(m.get("solidIndex") or [])
        rx = re.compile(m["nameRegex"]) if m.get("nameRegex") else None
        for i in man["instances"]:
            if i.get("solidIndex") in ids or (rx and rx.search(i.get("stepName") or i["name"])):
                i["group"] = g["id"]
        ax = cg.get("axis") or {}
        fit = (g.get("axis") or {}).get("fit") or {}
        nofit = (not fit) or "config" in str(fit.get("method", "config"))
        if ax.get("type") in ("rotary", "linear"):
            ga = g.setdefault("axis", {})
            for k in ("range", "home", "label", "continuous"):
                if k in ax: ga[k] = ax[k]
            if nofit and "origin" in ax:
                ga["origin"] = (P[:3, :3] @ np.asarray(ax["origin"], float) + P[:3, 3]).tolist()
                ga["dir"] = (P[:3, :3] @ np.asarray(ax["dir"], float)).tolist()
                ga["fit"] = {"method": "config axis (measured from B-rep by hand): " + str((ax.get("fit") or {}).get("pick", "")),
                             "residual": None}
        if cg.get("note"): g["note"] = cg["note"]
    for g in man["groups"]:
        g["instances"] = sum(1 for i in man["instances"] if i["group"] == g["id"])
    la = kin.get("linkAssignment")
    if isinstance(la, dict): la["regrouped"] = "membership re-applied from config by replace_entry.py --regroup"


def main():
    ap = argparse.ArgumentParser(); ap.add_argument("entry"); ap.add_argument("--config", required=True)
    ap.add_argument("--regroup", action="store_true", help="re-apply config group membership (solidIndex/nameRegex) and config axes for groups whose fit found no geometry")
    a = ap.parse_args()
    cfg = json.load(open(a.config))
    mp = os.path.join(a.entry, "manifest.json"); man = json.load(open(mp))
    kin = json.load(open(os.path.join(a.entry, "kinematics.json")))
    old = np.asarray(man["placement"], float) if man.get("placement") else np.eye(4)
    pl = cfg.get("placement") or {}
    R4 = np.eye(4)
    for r in pl.get("rotate", []):
        Q = np.eye(4); Q[:3, :3] = _rot(r["axis"], r["deg"]); R4 = Q @ R4
    if a.regroup:
        regroup(man, kin, cfg)
    # boxes in CAD frame -> rotated
    U = np.linalg.inv(old)
    cad = [box_xf(U, i["aabb"]) for i in man["instances"]]
    rot = [box_xf(R4, b) for b in cad]
    lo = np.min([b[0] for b in rot], 0); hi = np.max([b[1] for b in rot], 0)
    t = np.zeros(3)
    if pl.get("center") == "xy": t[:2] = -(lo[:2] + hi[:2]) / 2
    if pl.get("floor") == "mountingFace":
        if "pointCad" in pl["mountingFace"]:   # exact point on the mounting face (CAD frame)
            t[2] = -(R4[:3, :3] @ np.asarray(pl["mountingFace"]["pointCad"], float))[2]
        else:
          rx = re.compile(pl["mountingFace"]["nameRegex"])
          zs = [rot[k][0][2] for k, i in enumerate(man["instances"]) if rx.search(i.get("stepName") or i["name"])]
          t[2] = -min(zs)
    elif pl and man.get("placement") and np.allclose(old[:3, :3], R4[:3, :3]):
        t = old[:3, 3].copy()   # already placed by the converter from exact CAD bboxes; padded grid aabbs would lift it
    elif pl: t[2] = -lo[2]
    T = np.eye(4); T[:3, 3] = t; M = T @ R4          # new CAD->world
    D = M @ U                                       # old world -> new world
    for i in man["instances"]:
        i["xf"] = (D @ xf4(i["xf"]))[:3, :4].reshape(-1).tolist()
        i["aabb"] = box_xf(D, i["aabb"])
        if i.get("aabbLocal"): i["aabbLocal"] = box_xf(D, i["aabbLocal"])
    for g in man["groups"]:
        ax = g.get("axis") or {}
        if "origin" in ax: ax["origin"] = (D[:3, :3] @ np.asarray(ax["origin"], float) + D[:3, 3]).tolist()
        if "dir" in ax: ax["dir"] = (D[:3, :3] @ np.asarray(ax["dir"], float)).tolist()
    bb = box_xf(D, [man["bbox"]["min"], man["bbox"]["max"]])
    man["bbox"] = {"min": bb[0], "max": bb[1]}
    man["placement"] = M.tolist() if pl else None
    man["floorZ"] = 0.0 if pl else None
    # materials from config rules (nameRegex) — adds missing materials from the converter table
    names = [m["name"] for m in man["materials"]]
    def mid(n):
        if n not in names:
            d = dict(matmod.PALETTE[n]) if n in matmod.PALETTE else None
            if d is None: raise SystemExit(f"unknown material {n}")
            man["materials"].append(dict(id=len(names), name=n, **d)); names.append(n)
        return names.index(n)
    for rule in cfg.get("materials", []):
        rx = re.compile(rule["nameRegex"]) if "nameRegex" in rule else None
        si = set(rule.get("solidIndex") or [])
        if rx is None and not si: continue
        for i in man["instances"]:
            if (rx and rx.search(i.get("stepName") or i["name"])) or i.get("solidIndex") in si: i["material"] = mid(rule["material"])
    cw = (cfg.get("cutaway") or {}).get("solidIndex") or []
    man["cutaway"] = [i["id"] for i in man["instances"] if i.get("solidIndex") in set(cw)] if cw else man.get("cutaway")
    hd = (cfg.get("hide") or {}).get("solidIndex") or []
    man["hidden"] = [i["id"] for i in man["instances"] if i.get("solidIndex") in set(hd)]
    json.dump(man, open(mp, "w"), indent=1)
    fits = [dict(joint=j["child"], method=(j.get("fit") or {}).get("method", "config"),
                 residual=(j.get("fit") or {}).get("residual"), angleToHintDeg=(j.get("fit") or {}).get("angleToHintDeg"))
            for j in kin["joints"]]
    write_kinematics(a.entry, man, fits, kin.get("linkAssignment"))
    print("placed:", np.round(M, 6).tolist()); print("bbox", man["bbox"])


if __name__ == "__main__":
    main()
