"""Kinematics: link membership, joint-axis fitting, kinematics.json + kinematics.urdf (SPEC "Kinematics").

Links == groups. Membership (every instance belongs to exactly one link):
  1. STEP assembly tree: a dedicated sub-assembly (not the top-level assembly) that contains a
     config-matched part moves as a whole with it.
  2. Config rules (groups.build_groups: nameRegex / pathRegex / solidIndex / ... / split links).
  3. Geometry, per moving link (parents before children), iterated to a fixed point:
       join   — a small part (bbox diagonal < 40% of the link envelope) lying inside the link's
                swept envelope that touches moving members only, or is coaxial with the joint axis
                (full-revolution cylinder family on the axis) and touches no fixed part;
       leave  — a config-matched member that touches only parts outside the link and lies outside
                its envelope (config error) is moved back to the parent link.
     Ambiguous parts (touching both sides) stay where the rules put them and are reported.
  Contacts: distance <= 0.1 mm between fine tessellations (bbox prefilter, open3d;
  mesh_pair_distances). Fixed parts that interfere with the link (overlap volume > 1 mm3, e.g.
  defeatured envelope bodies) are ignored as evidence.

Joint axes:
  revolute  — coaxial family of cylindrical / conical / toroidal faces (spheres: centre on the axis)
              of the link's parts with the largest area near the configured direction (or the
              config "fit" spec, see groups.fit_axis_spec). Residual = max distance (mm, over the
              faces' axial extent) and max angle (deg) of the family's individual face axes from the
              fitted line.
  prismatic — way/rail direction = null vector of the area-weighted scatter matrix of the normals of
              the link's planar faces that are parallel to the configured direction (within 3 deg),
              refined once on the faces parallel to that first estimate (prismatic_fit). Residual =
              area-weighted RMS normal component along the fitted direction, as an angle (deg); the
              angle to the config hint is reported separately (angleToHintDeg).
"""
from __future__ import annotations

import collections
import json
import math
import os
import re

import numpy as np
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepGProp import BRepGProp
from OCP.GeomAbs import GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Plane, GeomAbs_Sphere, GeomAbs_Torus
from OCP.GProp import GProp_GProps

from surfsample import faces



# ---------------------------------------------------------------------------------------------
# contacts
# ---------------------------------------------------------------------------------------------
def mesh_pair_distances(wsolids, wbox, pairs, max_pts=200000):
    """Approximate B-rep distances for many pairs from tessellations (open3d unsigned distance of
    one solid's mesh vertices to the other's triangles, both ways), minus both chord deflections
    so the value never overestimates the true distance by more than the sampling gaps. Much
    faster than BRepExtrema on large sheet-metal shells; good enough for contact (0.1 mm) tests."""
    import open3d as o3d
    from surfsample import mesh_shape
    need = sorted({k for p in pairs for k in p})
    mesh, defl = {}, {}
    for k in need:
        lo, hi = wbox[k]
        defl[k] = max(0.005, 2e-5 * float(np.linalg.norm(hi - lo)))
        V, F = mesh_shape(wsolids[k], defl[k], 0.3)       # 0.3 = BRepMesh angular deflection (rad)
        mesh[k] = (V, F)
    scenes = {}

    def scene(k):
        if k not in scenes:
            sc = o3d.t.geometry.RaycastingScene()
            V, F = mesh[k]
            sc.add_triangles(o3d.core.Tensor(V.astype(np.float32)), o3d.core.Tensor(F.astype(np.uint32)))
            scenes[k] = sc
        return scenes[k]

    rng = np.random.default_rng(0)
    out = {}
    for i, j in pairs:
        best = np.inf
        for a, b in ((i, j), (j, i)):
            V = mesh[a][0]
            lo, hi = wbox[b]
            m = np.all((V >= lo - 1.0) & (V <= hi + 1.0), axis=1)      # only near the other part
            P = V[m]
            if not len(P):
                continue
            if len(P) > max_pts:
                P = P[rng.choice(len(P), max_pts, replace=False)]
            d = scene(b).compute_distance(o3d.core.Tensor(P.astype(np.float32))).numpy()
            best = min(best, float(d.min()))
        out[(i, j)] = max(0.0, best - defl[i] - defl[j])
    return out


def overlap_volume(a, b) -> float:
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Common
    g = GProp_GProps()
    BRepGProp.VolumeProperties_s(BRepAlgoAPI_Common(a, b).Shape(), g)
    return abs(g.Mass())


# ---------------------------------------------------------------------------------------------
# face axes / joint fitting
# ---------------------------------------------------------------------------------------------
def face_axes(solid):
    """Per cylindrical / conical / toroidal / spherical face: axis line (p, d; d=None for spheres),
    area and a few sample points (for axial extents)."""
    from OCP.BRepTools import BRepTools
    out = []
    for f in faces(solid):
        s = BRepAdaptor_Surface(f)
        t = s.GetType()
        if t == GeomAbs_Cylinder:
            ax, kind = s.Cylinder().Axis(), "cylinder"
        elif t == GeomAbs_Cone:
            ax, kind = s.Cone().Axis(), "cone"
        elif t == GeomAbs_Torus:
            ax, kind = s.Torus().Axis(), "torus"
        elif t == GeomAbs_Sphere:
            ax, kind = None, "sphere"
        else:
            continue
        g = GProp_GProps()
        BRepGProp.SurfaceProperties_s(f, g)
        u0, u1, v0, v1 = BRepTools.UVBounds_s(f)
        pts = []
        for a in (0.0, 0.5, 1.0):
            for b in (0.0, 0.5, 1.0):
                p = s.Value(u0 + a * (u1 - u0), v0 + b * (v1 - v0))
                pts.append((p.X(), p.Y(), p.Z()))
        if ax is None:
            c = s.Sphere().Location()
            p, d = np.array([c.X(), c.Y(), c.Z()]), None
        else:
            p = np.array([ax.Location().X(), ax.Location().Y(), ax.Location().Z()])
            d = np.array([ax.Direction().X(), ax.Direction().Y(), ax.Direction().Z()])
        out.append(dict(kind=kind, p=p, d=d, area=g.Mass(), pts=np.asarray(pts)))
    return out


def _line_dev(f, o, d):
    """(angle deg, max distance mm over the face's axial extent) of a face axis from line (o, d)."""
    if f["d"] is None:
        v = f["p"] - o
        return 0.0, float(np.linalg.norm(v - np.dot(v, d) * d))
    fd = f["d"] if np.dot(f["d"], d) > 0 else -f["d"]
    ang = float(np.degrees(np.arccos(min(1.0, abs(np.dot(fd, d))))))
    ts = (f["pts"] - o) @ d
    dev = 0.0
    for t in (ts.min(), ts.max()):
        q = o + t * d                                   # point on the fitted line
        w = q - f["p"]
        foot = f["p"] + np.dot(w, fd) * fd              # nearest point on the face axis
        dev = max(dev, float(np.linalg.norm(q - foot)))
    return ang, dev


def revolute_fit(solids, d_hint, o_hint=None, line=None, max_angle=3.0):
    """Fit a rotary joint axis. If `line` (o, d) is given (config fit spec) it is only refined.
    Otherwise the area-largest coaxial family (cylinders/cones/tori; 0.05 deg / 0.05 mm) within
    max_angle of d_hint is used. Least-squares refinement over the family; returns
    (o, d, info) or None."""
    d_hint = np.asarray(d_hint, float) / np.linalg.norm(d_hint)
    fa = [f for s in solids for f in face_axes(s)]
    axial = [f for f in fa if f["d"] is not None
             and abs(np.dot(f["d"], d_hint)) >= math.cos(math.radians(max_angle))]
    if line is None:
        fams = []
        for f in axial:
            fd = f["d"] if np.dot(f["d"], d_hint) > 0 else -f["d"]
            for fam in fams:
                a, dv = _line_dev(f, fam["p"], fam["d"])
                if a < 0.05 and dv < 0.05:
                    fam["faces"].append(f)
                    fam["area"] += f["area"]
                    break
            else:
                fams.append(dict(p=f["p"], d=fd, faces=[f], area=f["area"]))
        if not fams:
            return None
        best = max(fams, key=lambda fm: fm["area"])
        o, d = best["p"], best["d"]
    else:
        o, d = np.asarray(line[0], float), np.asarray(line[1], float)
    fam = [f for f in axial + [f for f in fa if f["d"] is None]
           if (lambda ad: ad[0] < 0.05 and ad[1] < 0.05)(_line_dev(f, o, d))]
    lin = [f for f in fam if f["d"] is not None]
    if not lin:
        return None
    # least squares: area-weighted mean direction, then mean perpendicular offset of face axes
    dd = sum(f["area"] * (f["d"] if np.dot(f["d"], d) > 0 else -f["d"]) for f in lin)
    d = dd / np.linalg.norm(dd)
    offs = [(f["p"] - o) - np.dot(f["p"] - o, d) * d for f in lin]
    o = o + sum(f["area"] * v for f, v in zip(lin, offs)) / sum(f["area"] for f in lin)
    if o_hint is not None:                              # origin: closest point to the hint
        o = o + np.dot(np.asarray(o_hint, float) - o, d) * d
    if np.dot(d, d_hint) < 0:
        d = -d
    devs = [_line_dev(f, o, d) for f in fam]
    kinds = collections.Counter(f["kind"] for f in fam)
    radii = [float(np.max(np.linalg.norm((f["pts"] - o) - np.outer((f["pts"] - o) @ d, d), axis=1)))
             for f in lin]
    info = dict(method="revolute: coaxial " + ", ".join(f"{v} {k}" for k, v in sorted(kinds.items()))
                + f" faces (area {sum(f['area'] for f in fam):.0f} mm2, max radius {max(radii):.3f} mm)",
                faces=len(fam), residual=dict(mm=max(dv for _, dv in devs), deg=max(a for a, _ in devs)),
                angleToHintDeg=float(np.degrees(np.arccos(min(1.0, abs(np.dot(d, d_hint)))))))
    return _snap(o), _snap(d), info


def prismatic_fit(solids, d_hint, max_angle=3.0, tight=1e-4):
    """Way/rail direction: null vector of the area-weighted scatter of planar-face normals that run
    along the motion (perpendicular to it). First pass: normals within max_angle of perpendicular to
    the hint; second pass: only faces perpendicular within `tight` (rad) to the first estimate, so
    slightly tilted bodies do not bias the result. Residual = RMS angle of the inliers (deg)."""
    d_hint = np.asarray(d_hint, float) / np.linalg.norm(d_hint)
    planes = []
    for s in solids:
        for f in faces(s):
            ad = BRepAdaptor_Surface(f)
            if ad.GetType() != GeomAbs_Plane:
                continue
            a = ad.Plane().Axis().Direction()
            g = GProp_GProps()
            BRepGProp.SurfaceProperties_s(f, g)
            planes.append((np.array([a.X(), a.Y(), a.Z()]), g.Mass()))

    def solve(d_ref, lim):
        sel = [(nv, ar) for nv, ar in planes if abs(np.dot(nv, d_ref)) <= lim]
        if len(sel) < 2:
            return None
        S = sum(ar * np.outer(nv, nv) for nv, ar in sel)
        atot = sum(ar for _, ar in sel)
        w, V = np.linalg.eigh(S)
        if w[1] < 1e-6 * atot:                          # normals do not span a plane: undetermined
            return None
        d = V[:, 0] if np.dot(V[:, 0], d_hint) > 0 else -V[:, 0]
        return d, sel, atot
    first = solve(d_hint, math.sin(math.radians(max_angle)))
    if first is None:
        return None
    second = solve(first[0], tight) or first
    d, sel, atot = second
    rms = math.sqrt(sum(ar * np.dot(nv, d) ** 2 for nv, ar in sel) / atot)
    info = dict(method=f"prismatic: null direction of {len(sel)} planar way faces parallel to the "
                       f"motion (area {atot:.0f} mm2; {len(first[1])} faces within {max_angle} deg "
                       f"of the hint)", faces=len(sel),
                residual=dict(deg=float(np.degrees(math.asin(min(1.0, rms)))), mm=None),
                angleToHintDeg=float(np.degrees(np.arccos(min(1.0, abs(np.dot(d, d_hint)))))))
    return _snap(d), info


def _snap(v, eps=1e-10):
    v = np.asarray(v, float)
    return np.where(np.abs(v) < eps, 0.0, v)


def fit_joints(groups, cfg_groups, gid, recs, wsolids, by_sidx, split_fits, log=print):
    """Fit every non-fixed joint from the B-rep; updates groups[k]["axis"] in place.
    Returns per-joint fit records (method, residual, configured vs fitted)."""
    from groups import fit_axis_spec
    out = []
    cfg_by_name = {g["name"]: g for g in cfg_groups}
    for g in groups:
        ax = g["axis"]
        spec = ax.pop("fit", None)
        if ax["type"] == "fixed":
            continue
        members = [i for i in range(len(recs)) if gid[i] == g["id"]]
        conf = dict(origin=list(ax.get("origin", [])), dir=list(ax["dir"]))
        rec = dict(joint=g["name"], type=ax["type"], configured=conf)
        prior = [f for f in split_fits if f.get("group") == g["name"]]
        fit = None
        if ax.pop("unfitted", False):
            rec.update(method="config hint (the config fit spec found no matching geometry; see splits)")
        elif ax["type"] == "rotary":
            if prior:                                  # fitted during the split stage
                src = by_sidx[prior[0]["solidIndex"]]
                # the split may have modified the source solid: refine on the original placement
                orig = prior[0].pop("_solid", None) or wsolids[src.idx]
                fit = revolute_fit([orig], ax["dir"], ax["origin"],
                                   line=(ax["origin"], ax["dir"]))
                rec["source"] = prior[0]["parts"]
            elif spec:
                f0 = fit_axis_spec(spec, by_sidx, ax["dir"])
                if f0:
                    src = by_sidx[spec["solidIndex"]]
                    fit = revolute_fit([wsolids[src.idx]], ax["dir"], f0[0], line=(f0[0], f0[1]))
                    rec["source"] = [f"solidIndex {spec['solidIndex']} ({src.name})", spec.get("pick", "")]
            elif members:
                ref = cfg_by_name.get(g["name"], {}).get("refine", "auto")
                sel = members
                if isinstance(ref, dict) and "nameRegex" in ref:
                    sel = [i for i in members if re.search(ref["nameRegex"], recs[i].name)] or members
                if ref is not False:
                    fit = revolute_fit([wsolids[i] for i in sel], ax["dir"], ax.get("origin"))
                    rec["source"] = sorted({recs[i].name for i in sel})
            if fit:
                o, d, info = fit
                ax["origin"], ax["dir"] = [float(x) for x in o], [float(x) for x in d]
                rec.update(info)
            elif "method" not in rec:
                rec.update(method="config hint (no coaxial geometry found)")
            ax.setdefault("origin", [0.0, 0.0, 0.0])
        else:
            ax.setdefault("origin", [0.0, 0.0, 0.0])
            fit = prismatic_fit([wsolids[i] for i in members], ax["dir"]) if members else None
            if fit:
                d, info = fit
                ax["dir"] = [float(x) for x in d]
                rec.update(info)
                rec["source"] = sorted({recs[i].name for i in members})
            else:
                rec.update(method="config hint (link has no geometry)" if not members
                           else "config hint (no planar ways found)")
        rec["fitted"] = dict(origin=ax["origin"], dir=ax["dir"])
        ax["fit"] = {"method": rec["method"], "residual": rec.get("residual")}
        out.append(rec)
        log(f"joint {g['name']}: {rec['method']}; origin {np.round(ax['origin'], 6).tolist()} "
            f"dir {np.round(ax['dir'], 9).tolist()} residual {rec.get('residual')}")
    return out


# ---------------------------------------------------------------------------------------------
# link assignment
# ---------------------------------------------------------------------------------------------
def _descendants(groups, k):
    out = {k}
    changed = True
    while changed:
        changed = False
        for g in groups:
            if g["parent"] in out and g["id"] not in out:
                out.add(g["id"])
                changed = True
    return out


def _envelope_test(groups, k, members, cpts):
    """Membership-envelope predicate for link k from its members' characteristic points
    (cpts[i] = instancing.char_points of world solid i: vertices + two points per edge; built in
    step2sdf before assign_links)."""
    ax = groups[k]["axis"]
    P = np.concatenate([cpts[i] for i in members]) if members else np.zeros((0, 3))
    if not len(P):
        return lambda i: False, 0.0
    lo, hi = P.min(0), P.max(0)
    diag = float(np.linalg.norm(hi - lo))
    if ax["type"] == "rotary":
        o, d = np.asarray(ax["origin"], float), np.asarray(ax["dir"], float)
        t = (P - o) @ d
        r = np.linalg.norm((P - o) - np.outer(t, d), axis=1)
        tmin, tmax, rmax = t.min() - 0.5, t.max() + 0.5, r.max() + 0.5

        def inside(i):
            Q = cpts[i]
            tq = (Q - o) @ d
            rq = np.linalg.norm((Q - o) - np.outer(tq, d), axis=1)
            return bool(len(Q) and tq.min() >= tmin and tq.max() <= tmax and rq.max() <= rmax)
    else:
        def inside(i):
            Q = cpts[i]
            return bool(len(Q) and np.all(Q.min(0) >= lo - 0.5) and np.all(Q.max(0) <= hi + 0.5))
    return inside, diag


def _coaxial(solid, o, d) -> bool:
    """Full-revolution cylinder/cone family of `solid` on the line (o, d)."""
    from groups import _faces_along
    fs = [f for f in _faces_along(solid, np.asarray(o, float), np.asarray(d, float)) if f["coax"]]
    return bool(fs) and len(set().union(*(f["bins"] for f in fs))) >= 34


def assign_links(groups, gid, recs, wsolids, wbox, cpts, nproc=8, log=print):
    """Refine config-rule membership (gid, modified in place) by the STEP tree and geometry.
    Returns a report per moving link."""
    n = len(recs)
    explicit = [gid[i] != 0 for i in range(n)]
    reps = {g["id"]: dict(link=g["name"], tree=[], joined=[], removed=[], ambiguous=[])
            for g in groups if g["id"] != 0}
    # 1. STEP assembly tree: dedicated sub-assemblies move with their config-matched parts
    for g in groups[1:]:
        k = g["id"]
        for i in [i for i in range(n) if gid[i] == k]:
            parts = recs[i].path.strip("/").split("/")
            if len(parts) < 3:                         # top-level assembly / loose part
                continue
            prefix = "/" + "/".join(parts[:-1]) + "/"
            for j in range(n):
                if j != i and not explicit[j] and recs[j].path.startswith(prefix) and gid[j] != k:
                    gid[j] = k
                    reps[k]["tree"].append(dict(instance=j, name=recs[j].name,
                                                reason=f"sub-assembly {parts[-2]}"))
    # 2. contacts (with bbox prefilter) between every pair that involves a moving-link member or
    #    a small part, computed once in parallel
    diag = [float(np.linalg.norm(h - l)) for l, h in wbox]
    model_diag = float(np.linalg.norm(np.max([h for _, h in wbox], 0) - np.min([l for l, _ in wbox], 0)))
    small = [d < 0.25 * model_diag for d in diag]
    tol = 0.1
    pairs = []
    for i in range(n):
        for j in range(i + 1, n):
            if not (gid[i] or gid[j] or small[i] or small[j]):
                continue
            (l1, h1), (l2, h2) = wbox[i], wbox[j]
            if np.any(l1 > h2 + tol) or np.any(l2 > h1 + tol):
                continue
            pairs.append((i, j))
    # open3d must not be initialised in the parent: its thread pool does not survive the later
    # fork()s of the recognizer / grid workers (they stall), so compute in a forked child
    from par import run_parallel
    dist = run_parallel(lambda _: mesh_pair_distances(wsolids, wbox, pairs), [0], nproc=1,
                        timeout=3600, log=log, label="contacts")[0]
    if isinstance(dist, Exception):
        log(f"warning: contact computation failed ({dist}); geometry rules skipped")
        dist = {}
    nbr = collections.defaultdict(set)
    for (i, j), dv in dist.items():
        if dv <= tol:
            nbr[i].add(j)
            nbr[j].add(i)
    log(f"links: {len(pairs)} candidate pairs, {sum(len(v) for v in nbr.values()) // 2} contacts "
        f"(<= {tol} mm)")
    overlap_cache = {}

    def interferes(a, b):
        key = (min(a, b), max(a, b))
        if key not in overlap_cache:
            overlap_cache[key] = overlap_volume(wsolids[a], wsolids[b])
        return overlap_cache[key] > 1.0

    # 3. geometry, links in parent-before-child order, to a fixed point
    for g in groups[1:]:
        k = g["id"]
        moving = _descendants(groups, k)
        for _ in range(10):
            members = [i for i in range(n) if gid[i] == k]
            inside, env_diag = _envelope_test(groups, k, members, cpts)
            # fixed parts interfering with the link (defeatured envelopes): their contacts are noise
            envelope_parts = {j for i in members for j in nbr[i]
                              if gid[j] not in moving and interferes(i, j)}
            changed = False
            for c in range(n):
                if gid[c] in moving or explicit[c] or c in envelope_parts:
                    continue
                if diag[c] >= 0.4 * max(env_diag, 1e-9) or not inside(c):
                    continue
                info = nbr[c] - envelope_parts
                mov = {j for j in info if gid[j] in moving}
                fixed = info - mov
                coax = g["axis"]["type"] == "rotary" and _coaxial(wsolids[c], g["axis"]["origin"],
                                                                  g["axis"]["dir"])
                if mov and not fixed:
                    reason = "touches only moving parts: " + ", ".join(sorted({recs[j].name for j in mov}))
                elif coax and not fixed:
                    reason = "coaxial with the joint axis inside the link envelope"
                else:
                    if mov and fixed:
                        reps[k]["ambiguous"].append(dict(instance=c, name=recs[c].name,
                                                         moving=sorted({recs[j].name for j in mov}),
                                                         fixed=sorted({recs[j].name for j in fixed})))
                    continue
                gid[c] = k
                reps[k]["joined"].append(dict(instance=c, name=recs[c].name, reason=reason))
                changed = True
            for c in members:
                # only small parts (fasteners) can be config mistakes; big members always touch
                # their parent at the ways / bearings
                others = [i for i in members if i != c]
                ins, odiag = _envelope_test(groups, k, others, cpts)
                if not others or diag[c] >= 0.4 * max(odiag, 1e-9):
                    continue
                info = nbr[c] - {j for j in nbr[c] if gid[j] not in moving and interferes(c, j)}
                if info and not any(gid[j] in moving for j in info) and not ins(c):
                    gid[c] = g["parent"]
                    reps[k]["removed"].append(dict(instance=c, name=recs[c].name,
                                                   reason="touches only parts outside the link and "
                                                          "lies outside its envelope"))
                    changed = True
            if not changed:
                break
        # de-duplicate ambiguity notes (the loop may revisit)
        seen, amb = set(), []
        for a in reps[k]["ambiguous"]:
            if a["instance"] not in seen and gid[a["instance"]] not in moving:
                seen.add(a["instance"])
                amb.append(a)
        reps[k]["ambiguous"] = amb
        reps[k]["members"] = [dict(instance=i, name=recs[i].name) for i in range(n) if gid[i] == k]
        log(f"link {g['name']}: {len(reps[k]['members'])} instances "
            f"(tree +{len(reps[k]['tree'])}, geometry +{len(reps[k]['joined'])} "
            f"-{len(reps[k]['removed'])}, ambiguous {len(reps[k]['ambiguous'])})")
    return list(reps.values())


# ---------------------------------------------------------------------------------------------
# kinematics.json / kinematics.urdf
# ---------------------------------------------------------------------------------------------
def _joint_type(ax):
    if ax["type"] == "linear":
        return "prismatic"
    lo, hi = ax.get("range", [-360, 360])
    return "continuous" if (hi - lo) >= 720 or ax.get("continuous") else "revolute"


def _rpy(R):
    """URDF rpy (fixed-axis X, then Y, then Z) of a rotation matrix."""
    sp = -R[2, 0]
    if abs(sp) > 1 - 1e-12:
        p = math.copysign(math.pi / 2, sp)
        return 0.0, p, math.atan2(-R[0, 1], R[1, 1])
    return math.atan2(R[2, 1], R[2, 2]), math.asin(sp), math.atan2(R[1, 0], R[0, 0])


def write_kinematics(outdir, manifest, fits, link_reports):
    groups = manifest["groups"]
    insts = manifest["instances"]
    shapes = {s["id"]: s for s in manifest["shapes"]}
    mats = {m["id"]: m["name"] for m in manifest["materials"]}
    fit_by = {f["joint"]: f for f in fits}
    # URDF link frames: translated to their joint origin (world at all joint values 0)
    off = {}
    for g in groups:
        off[g["id"]] = (np.zeros(3) if g["parent"] < 0 else np.asarray(g["axis"]["origin"], float))
    links, joints = [], []
    for g in groups:
        links.append(dict(name=g["name"], parent=None if g["parent"] < 0 else groups[g["parent"]]["name"],
                          instances=[i["id"] for i in insts if i["group"] == g["id"]]))
        if g["parent"] < 0:
            continue
        ax = g["axis"]
        jt = _joint_type(ax)
        f = fit_by.get(g["name"], {})
        j = dict(name=f"{g['name']}_joint", type=jt, parent=groups[g["parent"]]["name"], child=g["name"],
                 origin=[float(x) for x in ax["origin"]], axis=[float(x) for x in ax["dir"]],
                 limit=None if jt == "continuous" and ax.get("continuous") else
                 dict(lower=float(ax["range"][0]), upper=float(ax["range"][1])),
                 units="deg" if ax["type"] == "rotary" else "mm",
                 home=float(ax.get("home", 0.0)), label=ax.get("label", g["name"]),
                 fit=dict(method=f.get("method", "config"), residual=f.get("residual"),
                          angleToHintDeg=f.get("angleToHintDeg")))
        if jt == "continuous" and j["limit"] is None:
            j["limit"] = dict(lower=float(ax["range"][0]), upper=float(ax["range"][1]))
        if g.get("note"):
            j["note"] = g["note"]
        joints.append(j)
    kj = dict(schema="stepsdf-kinematics/1", model=manifest["model"],
              frames="joint origins/axes in mm in the parent link frame; all link frames coincide with "
                     "the model (STEP) frame when every joint is at 0 (manifest convention). "
                     "kinematics.urdf uses metres/radians with link frames translated to joint origins.",
              links=links, joints=joints, linkAssignment=link_reports)
    with open(os.path.join(outdir, "kinematics.json"), "w") as fh:
        json.dump(kj, fh, indent=1)

    # URDF
    L = ['<?xml version="1.0"?>',
         f'<!-- {manifest["displayName"]}: generated by step2sdf.py. Same license terms as the source CAD. -->',
         '<!-- Visual geometry is the stepsdf library (manifest.json + sdf.bin). Each <visual> carries a',
         '     <stepsdf:sdf shape=".." instance=".."/> extension element (ignored by standard URDF parsers)',
         '     and, for standard tools, an oriented bounding <box> of the shape. -->',
         f'<robot name="{manifest["model"]}" xmlns:stepsdf="https://stepsdf/ns/1">']
    for g in groups:
        o = off[g["id"]]
        L.append(f'  <link name="{g["name"]}">')
        for i in insts:
            if i["group"] != g["id"]:
                continue
            M = np.asarray(i["xf"], float).reshape(3, 4)
            R, t = M[:, :3], M[:, 3] - o
            lo, hi = np.asarray(shapes[i["shape"]]["aabb"][0]), np.asarray(shapes[i["shape"]]["aabb"][1])
            c = R @ ((lo + hi) / 2) + t
            r, p, y = _rpy(R)
            size = (hi - lo) / 1000.0
            xyz = " ".join(f"{v / 1000.0:.9g}" for v in c)
            L += [f'    <visual name="i{i["id"]}">',
                  f'      <origin xyz="{xyz}" rpy="{r:.12g} {p:.12g} {y:.12g}"/>',
                  f'      <geometry><box size="{size[0]:.9g} {size[1]:.9g} {size[2]:.9g}"/></geometry>',
                  f'      <material name="{mats[i["material"]]}"/>',
                  f'      <stepsdf:sdf shape="{i["shape"]}" instance="{i["id"]}" name="{_xml(i["name"])}" '
                  f'xf_mm="{" ".join(f"{v:.9g}" for v in list(np.concatenate([R, t[:, None]], 1).reshape(-1)))}"/>',
                  '    </visual>']
        L.append('  </link>')
    for g, j in zip([g for g in groups if g["parent"] >= 0], joints):
        o = (off[g["id"]] - off[g["parent"]]) / 1000.0
        L += [f'  <joint name="{j["name"]}" type="{j["type"]}">',
              f'    <parent link="{j["parent"]}"/>', f'    <child link="{j["child"]}"/>',
              f'    <origin xyz="{o[0]:.9g} {o[1]:.9g} {o[2]:.9g}" rpy="0 0 0"/>',
              f'    <axis xyz="{j["axis"][0]:.12g} {j["axis"][1]:.12g} {j["axis"][2]:.12g}"/>']
        if j["type"] != "continuous":
            k = math.pi / 180 if j["units"] == "deg" else 1e-3
            L.append(f'    <limit lower="{j["limit"]["lower"] * k:.9g}" upper="{j["limit"]["upper"] * k:.9g}" '
                     f'effort="1000" velocity="1"/>')
        L.append(f'    <!-- {_xml(j["label"])}; fit: {_xml(j["fit"]["method"])}; residual {j["fit"]["residual"]} -->')
        L.append('  </joint>')
    L.append('</robot>')
    with open(os.path.join(outdir, "kinematics.urdf"), "w") as fh:
        fh.write("\n".join(L) + "\n")
    return kj


def _xml(s):
    return (str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            .replace('"', "&quot;").replace("--", "- -"))
