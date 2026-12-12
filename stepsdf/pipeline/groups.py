"""Kinematic groups (links) from the machine config: rule matching, expectations, split links.

Config (configs/<id>.json) "groups": list of
  {"name": str, "parent": <group name or "" for root>, "axis": {...SPEC axis...},
   "match": {"nameRegex": str, "pathRegex": str, "instanceIds": [int], "shapeIds": [int],
             "solidIndex": [int], "bbox": {"min": [x,y,z], "max": [x,y,z]}},   # any criterion (OR)
   "refine": {"nameRegex": str} | "auto" | false,     # rotary axis fit source (kinematics.py)
   "expect": {"<solidIndex>": [x, y, z]},             # asserted world bbox centres (+-5 mm)
   "split": {"fromSolidIndex": k, ...}}               # carve this link out of solid k (apply_splits)
Rotary axes may carry "fit": {"solidIndex", "surface", "axisParallelTo", "pick"} (fit_axis_spec);
then "origin" may be omitted.
The first group must be the fixed root ("frame"); unmatched instances go to it. Instances are
assigned to the LAST matching group in config order (so a more specific later rule wins).
Geometric link assignment and joint-axis fitting happen afterwards in kinematics.py.
The STEP pose is axis value 0 (group frames coincide with their parent at value 0), so instance
transforms are simply the STEP placements.
"""
from __future__ import annotations

import collections
import re

import numpy as np
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepGProp import BRepGProp
from OCP.GeomAbs import GeomAbs_Cone, GeomAbs_Cylinder
from OCP.GProp import GProp_GProps

from stepread import world_solid
from surfsample import faces


def _match(m, rec, sid, aabb_center) -> bool:
    if not m:
        return False
    if "nameRegex" in m and re.search(m["nameRegex"], rec.name):
        return True
    if "pathRegex" in m and re.search(m["pathRegex"], rec.path):
        return True
    if rec.idx in m.get("instanceIds", []):
        return True
    if rec.solid_index in m.get("solidIndex", []):
        return True
    if sid in m.get("shapeIds", []):
        return True
    if "bbox" in m:
        lo, hi = np.asarray(m["bbox"]["min"]), np.asarray(m["bbox"]["max"])
        if np.all(aabb_center >= lo) and np.all(aabb_center <= hi):
            return True
    return False


def axis_clusters(solids, direction, max_angle_deg=3.0, surface="any"):
    """Coaxial families of cylinder (and cone, unless surface == "cylinder") faces whose axis is
    within max_angle_deg of `direction`: list of dict(p, d, area, rmax, n)."""
    d0 = np.asarray(direction, float)
    d0 = d0 / np.linalg.norm(d0)
    clusters = []
    for so in solids:
        for f in faces(so):
            s = BRepAdaptor_Surface(f)
            t = s.GetType()
            if t == GeomAbs_Cylinder:
                ax, rad = s.Cylinder().Axis(), s.Cylinder().Radius()
            elif t == GeomAbs_Cone and surface != "cylinder":
                ax, rad = s.Cone().Axis(), s.Cone().RefRadius()
            else:
                continue
            d = np.array([ax.Direction().X(), ax.Direction().Y(), ax.Direction().Z()])
            if abs(np.dot(d, d0)) < np.cos(np.radians(max_angle_deg)):
                continue
            d = d if np.dot(d, d0) > 0 else -d
            p = np.array([ax.Location().X(), ax.Location().Y(), ax.Location().Z()])
            g = GProp_GProps()
            BRepGProp.SurfaceProperties_s(f, g)
            for c in clusters:
                if _same_line(p, d, c["p"], c["d"]):
                    c["area"] += g.Mass()
                    c["rmax"] = max(c["rmax"], rad)
                    c["n"] += 1
                    break
            else:
                clusters.append(dict(p=p, d=d, area=g.Mass(), rmax=rad, n=1))
    return clusters


def _same_line(p1, d1, p2, d2, ang=1e-6, dist=1e-4) -> bool:
    if np.linalg.norm(np.cross(d1, d2)) > ang:
        return False
    v = p1 - p2
    return np.linalg.norm(v - np.dot(v, d2) * d2) <= dist


def _axis_result(c, o_ref, d_cfg, parts):
    d = c["d"] / np.linalg.norm(c["d"])
    o = c["p"] + np.dot(np.asarray(o_ref, float) - c["p"], d) * d
    return o, d, dict(parts=parts, faces=c["n"], area=c["area"], radius=c["rmax"],
                      angle_deg=float(np.degrees(np.arccos(min(1.0, abs(np.dot(d, d_cfg)))))))


def fit_axis_spec(spec, by_sidx, direction):
    """Config "fit": {"solidIndex": k, "surface": "cylinder", "axisParallelTo": [..],
    "pick": "largest radius" | "largest area" [+ "... shared with solid N"], "sharedWith": N}.
    origin = point on the fitted axis closest to the fit solid's bbox centre."""
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib
    rec = by_sidx[spec["solidIndex"]]
    solid = world_solid(rec)
    par = spec.get("axisParallelTo", direction)
    pick = spec.get("pick", "largest area")
    surface = "any" if "conical" in pick else spec.get("surface", "any")
    cl = axis_clusters([solid], par, surface=surface)
    m = re.search(r"shared with solid (\d+)", pick)
    other = spec.get("sharedWith", int(m.group(1)) if m else None)
    if other is not None:
        ocl = axis_clusters([world_solid(by_sidx[other])], par, surface=spec.get("surface", "any"))
        cl = [c for c in cl if any(_same_line(c["p"], c["d"], o["p"], o["d"], 1e-5, 1e-3) for o in ocl)]
    if not cl:
        return None
    if "lowest" in pick:
        # the full-revolution coaxial family (faces surround the axis: excludes edge fillets)
        # whose faces reach lowest along the axis direction
        dn = np.asarray(par, float) / np.linalg.norm(par)
        low = {}
        for c in cl:
            fs = [f for f in _faces_along(solid, c["p"], c["d"]) if f["coax"]]
            if len(set().union(*(f["bins"] for f in fs))) >= 34:
                low[id(c)] = min(f["lo"] for f in fs) + float(np.dot(c["p"], dn))
        cl = [c for c in cl if id(c) in low]
        if not cl:
            return None
        best = min(cl, key=lambda c: low[id(c)])
    else:
        best = max(cl, key=lambda c: c["rmax"] if "radius" in pick else c["area"])
    b = Bnd_Box()
    BRepBndLib.Add_s(solid, b, False)
    x0, y0, z0, x1, y1, z1 = b.Get()
    o, d, info = _axis_result(best, [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2],
                              np.asarray(direction, float) / np.linalg.norm(direction),
                              [f"solidIndex {spec['solidIndex']} ({rec.name})"])
    if np.dot(d, direction) < 0:
        d = -d
    info["pick"] = pick + (f" (shared with solidIndex {other})" if other is not None else "")
    return o, d, info


def _faces_along(solid, o, d):
    """Per face: (type, axial min, axial max, max radial distance from the axis line, radius|None,
    coaxial?) using a coarse sample of points on each face."""
    from OCP.BRepTools import BRepTools
    out = []
    for f in faces(solid):
        s = BRepAdaptor_Surface(f)
        t = s.GetType()
        u0, u1, v0, v1 = BRepTools.UVBounds_s(f)
        P = []
        for a in np.linspace(0, 1, 7):
            for b in np.linspace(0, 1, 7):
                p = s.Value(u0 + a * (u1 - u0), v0 + b * (v1 - v0))
                P.append((p.X(), p.Y(), p.Z()))
        P = np.asarray(P) - o
        ax = P @ d
        perp = P - np.outer(ax, d)
        rad = np.linalg.norm(perp, axis=1)
        e1 = np.cross(d, [1.0, 0, 0] if abs(d[0]) < 0.9 else [0, 1.0, 0])
        e1 /= np.linalg.norm(e1)
        ang = np.arctan2(perp @ np.cross(d, e1), perp @ e1)
        bins = set(((ang + np.pi) / (2 * np.pi) * 36).astype(int) % 36)
        r, coax = None, False
        if t in (GeomAbs_Cylinder, GeomAbs_Cone):
            a_ = s.Cylinder().Axis() if t == GeomAbs_Cylinder else s.Cone().Axis()
            pa = np.array([a_.Location().X(), a_.Location().Y(), a_.Location().Z()])
            da = np.array([a_.Direction().X(), a_.Direction().Y(), a_.Direction().Z()])
            # _same_line tolerances: angular 1e-6 on |da x d| (sine of the angle between the unit
            # directions), distance 1e-3 mm from the face's axis point to the line (o, d)
            coax = _same_line(pa, da if np.dot(da, d) > 0 else -da, o, d, 1e-6, 1e-3)
            r = float(rad.max())
        out.append(dict(type=t, lo=float(ax.min()), hi=float(ax.max()), rmax=float(rad.max()),
                        r=r, coax=coax, bins=bins))
    return out


def nose_extent(solid, o, d, margin=0.5):
    """Spindle-nose style feature at the low end of a coaxial family: returns (z_bottom, z_top,
    nose radius) in axial coordinates from o along d. z_top = the lowest face perpendicular to the
    axis that is wider than the coaxial faces below it (+margin); nose radius = the largest coaxial
    cylinder/cone radius below z_top."""
    from OCP.GeomAbs import GeomAbs_Plane
    fs = _faces_along(solid, o, d)
    zb = min(f["lo"] for f in fs)
    planes = sorted((f for f in fs if f["type"] == GeomAbs_Plane and f["hi"] - f["lo"] < 1e-6),
                    key=lambda f: f["lo"])
    for pl in planes:
        z = pl["lo"]
        below = [f for f in fs if f["coax"] and f["hi"] <= z + 1e-6]
        if not below:
            continue
        rn = max(f["r"] for f in below)
        if pl["rmax"] > rn + margin + 1e-6:
            return zb, z, rn
    return None


def apply_splits(cfg, recs, log=print):
    """Config group "split": {"fromSolidIndex": k, ...}: cut a coaxial cylinder (radius = nose OD/2
    + 0.5 mm, from below the solid up to the first wider face) out of solid k. The Common becomes a
    new solid record forced into that group, the Cut remainder replaces solid k. The group's axis is
    fitted from the ORIGINAL solid first. Unclean splits (fragments, volume mismatch) are skipped.
    Returns (split reports, axis-fit infos); cfg groups are updated in place (fit -> origin/dir)."""
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Cut
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeCylinder
    from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt
    from OCP.TopAbs import TopAbs_SOLID
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS
    from stepread import SolidRec

    def solids_of(sh):
        out, e = [], TopExp_Explorer(sh, TopAbs_SOLID)
        while e.More():
            out.append(TopoDS.Solid_s(e.Current()))
            e.Next()
        return out

    def vol(sh):
        g = GProp_GProps()
        BRepGProp.VolumeProperties_s(sh, g)
        return g.Mass()

    reports, fits = [], []
    by_sidx = {r.solid_index: r for r in recs}
    for g in cfg.get("groups", []):
        sp = g.get("split")
        if not sp:
            continue
        ax = g["axis"]
        rep = dict(group=g["name"], fromSolidIndex=sp["fromSolidIndex"], ok=False)
        reports.append(rep)
        src = by_sidx.get(sp["fromSolidIndex"])
        if src is None:
            rep["reason"] = "source solid does not exist"
            continue
        if not np.allclose(src.xf, np.eye(4)):
            rep["reason"] = "source solid is placed (non-identity part frame); split not supported"
            continue
        if "fit" in ax:
            spec = ax.pop("fit")
            fit = fit_axis_spec(spec, by_sidx, ax["dir"])
            if fit is None:
                cl = axis_clusters([world_solid(src)], spec.get("axisParallelTo", ax["dir"]))
                rep["reason"] = (f"no full-revolution coaxial cylinder/cone family parallel to "
                                 f"{spec.get('axisParallelTo', ax['dir'])} in solid {src.solid_index} "
                                 f"({len(cl)} parallel families, radii "
                                 f"{sorted({round(c['rmax'], 2) for c in cl})} mm, none surrounds its "
                                 f"axis — edge fillets); the spindle is not modeled in this solid")
                ax.setdefault("origin", [0.0, 0.0, 0.0])
                ax["unfitted"] = True
                continue
            o, d, info = fit
            info["group"] = g["name"]
            info["solidIndex"] = spec["solidIndex"]
            info["_solid"] = world_solid(src)          # original (pre-split) geometry for refits
            ax["origin"], ax["dir"] = [float(x) for x in o], [float(x) for x in d]
            ax["refinedFrom"] = info["parts"]
            fits.append(info)
        o, d = np.asarray(ax["origin"], float), np.asarray(ax["dir"], float)
        ne = nose_extent(src.local, o, d)
        if ne is None:
            rep["reason"] = "no nose-like coaxial feature found"
            continue
        zb, zt, rn = ne
        R = rn + 0.5
        base = o + (zb - 1.0) * d
        cyl = BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(*base), gp_Dir(*d)), R, zt - zb + 1.0).Shape()
        common = solids_of(BRepAlgoAPI_Common(src.local, cyl).Shape())
        cut = solids_of(BRepAlgoAPI_Cut(src.local, cyl).Shape())
        v0 = vol(src.local)
        vc = sum(vol(x) for x in common)
        vr = sum(vol(x) for x in cut)
        rep.update(noseRadius=rn, toolRadius=R, axialRange=[zb, zt], commonSolids=len(common),
                   cutSolids=len(cut), volume=dict(original=v0, common=vc, remainder=vr))
        if len(common) != 1 or len(cut) != 1:
            rep["reason"] = f"not clean: {len(common)} common / {len(cut)} remainder fragments"
            continue
        if abs(vc + vr - v0) > 1e-6 * v0 or vr < 0.5 * v0:
            rep["reason"] = "not clean: volume mismatch or remainder lost most of the solid"
            continue
        src.local = cut[0]
        new = SolidRec(idx=len(recs), name=f"{g['name']} (split from solid {src.solid_index})",
                       path=src.path + f"/split:{g['name']}", proto=f"split:{g['name']}",
                       local=common[0], xf=np.eye(4), color=src.color, color_src=src.color_src,
                       solid_index=-1, step_name=src.step_name)
        new.forced_group = g["name"]
        new.material_hint = sp.get("material", "machined-steel")
        recs.append(new)
        rep.update(ok=True, newInstance=new.idx)
        log(f"split {g['name']}: nose r {rn:.3f} mm, axial {zb:.2f}..{zt:.2f} from origin; "
            f"common {vc:.0f} mm3 -> instance {new.idx}, remainder {vr:.0f} mm3")
    for r in reports:
        if not r["ok"]:
            log(f"split {r['group']}: SKIPPED — {r['reason']}")
    return reports, fits


def build_groups(cfg, recs, inst, log=print):
    """Config-rule group membership + expectation checks.
    Returns (groups manifest list (axes still as configured), per-instance group id).
    Joint axes are fitted later by kinematics.fit_joints (after geometric link assignment)."""
    cg = cfg.get("groups") or [{"name": "frame", "parent": "", "axis": {"type": "fixed"}}]
    if cg[0].get("axis", {}).get("type", "fixed") != "fixed":
        cg = [{"name": "frame", "parent": "", "axis": {"type": "fixed"}}] + cg
    name_to_id = {g["name"]: i for i, g in enumerate(cg)}
    gid = [0] * len(recs)
    centers = []
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib
    for rec in recs:
        b = Bnd_Box()
        BRepBndLib.Add_s(world_solid(rec), b, False)
        x0, y0, z0, x1, y1, z1 = b.Get()
        centers.append(np.array([(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2]))
    for i, rec in enumerate(recs):
        for k, g in enumerate(cg):
            if k and (_match(g.get("match"), rec, inst[i]["shape"], centers[i])
                      or getattr(rec, "forced_group", None) == g["name"]):
                gid[i] = k
    # config sanity: expected world bbox centres of solidIndex entries (+-5 mm)
    by_sidx = {rec.solid_index: rec for rec in recs}
    for g in cg:
        for sidx, c in (g.get("expect") or {}).items():
            rec = by_sidx.get(int(sidx))
            if rec is None:
                raise RuntimeError(f"group {g['name']}: expected solidIndex {sidx} does not exist")
            dev = float(np.abs(centers[rec.idx] - np.asarray(c, float)).max())
            if dev > 5.0:
                raise RuntimeError(f"group {g['name']}: solidIndex {sidx} bbox centre "
                                   f"{np.round(centers[rec.idx], 1).tolist()} != expected {c}")
            log(f"group {g['name']}: solidIndex {sidx} bbox centre ok (dev {dev:.2f} mm)")
    groups = []
    for k, g in enumerate(cg):
        ax = dict(g.get("axis") or {"type": "fixed"})
        ax.setdefault("type", "fixed")
        if ax["type"] != "fixed":
            ax["dir"] = [float(x) for x in np.asarray(ax["dir"], float) / np.linalg.norm(ax["dir"])]
            ax.setdefault("home", 0.0)
            ax.setdefault("range", [-360, 360] if ax["type"] == "rotary" else [-1000, 1000])
        members = [i for i in range(len(recs)) if gid[i] == k]
        parent = name_to_id.get(g.get("parent") or "", -1) if k else -1
        if k and parent < 0:
            parent = 0
        ent = dict(id=k, name=g["name"], parent=parent, axis=ax, instances=len(members))
        if g.get("note"):
            ent["note"] = g["note"]
        groups.append(ent)
    cnt = collections.Counter(gid)
    log("groups (config rules): " + ", ".join(f"{groups[k]['name']}={cnt.get(k, 0)}"
                                             for k in range(len(groups))))
    return groups, gid
