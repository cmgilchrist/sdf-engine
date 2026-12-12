"""report.json (machine-readable) + REPORT.md (human-readable) for a converted library entry."""
from __future__ import annotations

import collections
import json
import os

import numpy as np


def _f(x, nd=4):
    return None if x is None else round(float(x), nd)


def build_report(args, cfg, manifest, recs, shapes, info, inst, exact, grids, grid_info, ver, ext,
                 ext_jobs, big, joint_fits, mwhy, T, step_bbox, tol):
    nshape = len(shapes)
    kind = ["exact" if exact[s]["res"] else "grid" for s in range(nshape)]
    per_shape = []
    for s in range(nshape):
        r = exact[s]["res"]
        v = ver[s]
        row = dict(id=s, name=info[s]["name"], instances=len(shapes[s]["members"]), kind=kind[s],
                   faces=info[s]["hist"], dims=[_f(x, 2) for x in info[s]["dims"]],
                   recognizeTime=_f(exact[s]["time"], 1), tried=exact[s]["tried"])
        if r:
            row.update(method=r["method"], prims=int(len(r["prims"])), segs=int(len(r["segs"])),
                       recognizerMaxErr=_f(r["verify"]["max_err"], 6),
                       recognizerSignBad=r["verify"].get("sign_bad"))
        else:
            g = grids[s]
            row.update(method="grid", h=_f(g["h"], 4), bricks=int(len(g["data"])),
                       bytes=int(g["stats"].get("bytes", 0)), wallThickness=_f(info[s].get("t_wall"), 3),
                       gridCheck=g.get("check"), gridTime=_f(g.get("time"), 1))
        if shapes[s].get("hybrid"):
            hy = shapes[s]["hybrid"]
            row.update(hybrid=dict(patchShape=hy["patchShape"], exactAreaFrac=_f(hy["exactAreaFrac"], 5),
                                   patchVolumeFrac=_f(hy["patchVolumeFrac"], 5), notes=hy["notes"],
                                   unionMaxErr=_f(v.get("unionMax"), 6), unionRmsErr=_f(v.get("unionRms"), 6),
                                   unionSignBad=v.get("unionSignBad"), unionVolProbes=v.get("unionVolProbes"),
                                   exactSurfaceSampleFrac=_f(v.get("exactSurfaceFrac"), 4)))
            row["method"] = "sheet+patches"
        if shapes[s].get("patch_of") is not None:
            row["patchOf"] = shapes[s]["patch_of"]
        if "error" in v:
            row["verifyError"] = v["error"]
        else:
            row.update(surfacePoints=v["n"], maxErr=_f(v["max"], 6), rmsErr=_f(v["rms"], 6),
                       p99Err=_f(v["p99"], 6), instanceMaxErr=_f(v["inst_max"], 6))
        per_shape.append(row)

    n_inst = len(recs)
    inst_exact = sum(1 for i in range(n_inst) if kind[inst[i]["shape"]] == "exact")
    grid_bytes = int(sum(int(g["stats"].get("bytes", 0)) for g in grids.values()))
    sec = manifest["sections"]
    bin_bytes = max((v["offset"] + v.get("bytes", v.get("count", 0) * v.get("stride", 0)))
                    for v in sec.values())
    errs_exact = [r["maxErr"] for r in per_shape if r["kind"] == "exact" and "maxErr" in r]
    errs_grid = [r["maxErr"] for r in per_shape if r["kind"] == "grid" and "maxErr" in r]

    # model bbox: per axis/side
    step_lo, step_hi = step_bbox
    model_bbox = []
    for (iid, a, sgn) in ext_jobs:
        e = ext.get((iid, a, sgn))
        if isinstance(e, Exception) or e is None:
            model_bbox.append(dict(axis="XYZ"[a], side="+" if sgn > 0 else "-", error=str(e)))
            continue
        model_bbox.append(dict(axis="XYZ"[a], side="+" if sgn > 0 else "-", instance=iid,
                               part=recs[iid].name, step=_f(e["step"], 4), library=_f(e["lib"], 4),
                               err=_f(e["err"], 5)))
    parts = []
    for iid in big:
        dims = []
        for a in range(3):
            lo, hi = ext.get((iid, a, -1)), ext.get((iid, a, 1))
            ok = not isinstance(lo, Exception) and not isinstance(hi, Exception) and lo and hi \
                and lo["lib"] is not None and hi["lib"] is not None
            dims.append(dict(axis="XYZ"[a], step=_f(hi["step"] - lo["step"], 4) if ok else None,
                             library=_f(hi["lib"] - lo["lib"], 4) if ok else None,
                             err=_f((hi["lib"] - lo["lib"]) - (hi["step"] - lo["step"]), 5) if ok else None))
        parts.append(dict(instance=iid, part=recs[iid].name, kind=kind[inst[iid]["shape"]], dims=dims))

    mat_names = {m["id"]: m["name"] for m in manifest["materials"]}
    mats = collections.Counter(mat_names[i["material"]] for i in manifest["instances"])
    reasons = collections.Counter(w.split(":")[0].split(" (")[0] if w.startswith("heuristic") else
                                  ("config rule" if w.startswith("config") else "STEP color")
                                  for w in mwhy)
    known = []
    if grid_info.get("over_budget"):
        known.append("grid data exceeds the budget because wall-thickness caps on h take precedence")
    for v in grid_info.get("wallCapViolations", []):
        known.append(f"shape {v['shape']} ({v['name']}): h {v['h']:.3f} > wall {v['wall']:.3f}/2.2 — forced by "
                     f"the atlas size limit (one WebGL2 3D texture); see its thin-wall check")
    for r in per_shape:
        if "verifyError" in r:
            known.append(f"shape {r['id']} verification error: {r['verifyError']}")
        elif r.get("hybrid") and r["hybrid"]["unionSignBad"]:
            known.append(f"shape {r['id']} hybrid union has {r['hybrid']['unionSignBad']} volume sign errors")
        elif r["kind"] == "exact" and r["maxErr"] > tol:
            known.append(f"shape {r['id']} exact but written-library max error {r['maxErr']} > {tol}")
    rep = dict(
        model=manifest["model"], displayName=manifest["displayName"], source=manifest["source"],
        toleranceExact=tol,
        counts=dict(instances=dict(total=n_inst, exact=inst_exact, grid=n_inst - inst_exact),
                    shapes=dict(total=nshape, exact=kind.count("exact"), grid=kind.count("grid")),
                    prims=int(sec["prims"]["count"]), segs=int(sec["segs"]["count"]),
                    bricks=int(sum(len(g["data"]) for g in grids.values()))),
        grid=dict(totalBytes=grid_bytes, totalMB=_f(grid_bytes / 2 ** 20, 2),
                  budgetMB=args.budget_mb, choice=_jsonable(grid_info), sdfBinBytes=int(bin_bytes),
                  hPerShape={str(s): _f(g["h"], 4) for s, g in grids.items()}),
        accuracy=dict(globalMax=_f(max(errs_exact + errs_grid, default=0.0), 6),
                      exactMax=_f(max(errs_exact, default=0.0), 6),
                      gridMax=_f(max(errs_grid, default=0.0), 6),
                      method="|sdf| of the written library (sdfeval.py, float32 data) at true-surface "
                             "points: BRepMesh vertices (deflection max(0.005 mm, 1e-5 x part diagonal), <=20000) + "
                             "UV-sampled face points (area weighted, >=2 per face)"),
        bbox=dict(step=dict(min=[_f(x) for x in step_lo], max=[_f(x) for x in step_hi]),
                  perSide=model_bbox),
        parts=parts, shapes=per_shape, groups=manifest["groups"], jointFits=_jsonable(joint_fits),
        materials=dict(byInstance=dict(mats), reasons=dict(reasons)),
        timing={k: _f(v, 1) for k, v in T.items()}, knownIssues=known)
    return rep


def _fmt(x):
    return "—" if x is None else f"{x:.3g}"


def _jsonable(x):
    return json.loads(json.dumps(x, default=lambda o: o.tolist() if hasattr(o, "tolist") else str(o)))


def summary_text(rep) -> str:
    c = rep["counts"]
    return (f"{rep['model']}: instances exact {c['instances']['exact']}/{c['instances']['total']}, "
            f"shapes exact {c['shapes']['exact']}/{c['shapes']['total']}, grid {rep['grid']['totalMB']} MB, "
            f"max err exact {rep['accuracy']['exactMax']} mm, grid {rep['accuracy']['gridMax']} mm, "
            f"total {rep['timing'].get('total')} s")


def write_reports(outdir, rep):
    with open(os.path.join(outdir, "report.json"), "w") as f:
        json.dump(rep, f, indent=1)
    c = rep["counts"]
    L = [f"# {rep['displayName']} — conversion report", "",
         f"Source `{rep['source']['file']}` (sha256 `{rep['source']['sha256'][:16]}…`). "
         f"Exactness tolerance {rep['toleranceExact']} mm.", "",
         "## Summary", "",
         "| | exact | grid | total |", "|---|---|---|---|",
         f"| instances | {c['instances']['exact']} | {c['instances']['grid']} | {c['instances']['total']} |",
         f"| shapes | {c['shapes']['exact']} | {c['shapes']['grid']} | {c['shapes']['total']} |", "",
         f"Primitives {c['prims']}, segments {c['segs']}, bricks {c['bricks']}. "
         f"Grid data {rep['grid']['totalMB']} MB (budget {rep['grid']['budgetMB']} MB); sdf.bin "
         f"{rep['grid']['sdfBinBytes'] / 2 ** 20:.2f} MB.", "",
         f"Accuracy ({rep['accuracy']['method']}): global max {rep['accuracy']['globalMax']} mm; "
         f"exact shapes max {rep['accuracy']['exactMax']} mm; grid shapes max {rep['accuracy']['gridMax']} mm.", ""]
    L += ["## Timing (s)", "", " | ".join(f"{k} {v}" for k, v in rep["timing"].items()), ""]
    L += ["## Shapes", "",
          "| id | name | inst | kind | method | prims/segs or h/bricks/KB | max err | rms err | inst err | time |",
          "|---|---|---|---|---|---|---|---|---|---|"]
    for r in rep["shapes"]:
        if r["kind"] == "exact":
            size = f"{r['prims']} / {r['segs']}"
        else:
            size = f"h {r['h']} / {r['bricks']} / {r['bytes'] // 1024}"
        L.append(f"| {r['id']} | {r['name'][:34]} | {r['instances']} | {r['kind']} | {r['method']} | {size} | "
                 f"{r.get('maxErr')} | {r.get('rmsErr')} | {r.get('instanceMaxErr')} | {r['recognizeTime']} |")
    L += ["", "Grid shapes: why not exact, wall thickness, thin-wall check", ""]
    for r in rep["shapes"]:
        if r["kind"] == "grid":
            chk = r.get("gridCheck") or {}
            chk_s = ", ".join(f"{k} {v}" for k, v in chk.items() if not isinstance(v, (list, dict)))
            L.append(f"- shape {r['id']} {r['name']}: wall {r['wallThickness']} mm, h {r['h']}; "
                     f"{'; '.join(r['tried'])}; check: {chk_s}")
    hy = [r for r in rep["shapes"] if r.get("hybrid")]
    if hy:
        L += ["", "Hybrid shapes (exact sheet-metal pieces + grid patches over the faces they cannot reproduce; "
              "two instances per placed solid, same link). Exact part errors above are measured outside the "
              "patches; the union is measured on the whole true surface:", "",
              "| shape | name | exact area | patch volume | patch shape | union max err | union rms | union sign errors |",
              "|---|---|---|---|---|---|---|---|"]
        for r in hy:
            h = r["hybrid"]
            L.append(f"| {r['id']} | {r['name'][:34]} | {100 * h['exactAreaFrac']:.2f}% | "
                     f"{100 * h['patchVolumeFrac']:.2f}% | {h['patchShape']} | {h['unionMaxErr']} | "
                     f"{h['unionRmsErr']} | {h['unionSignBad']}/{h['unionVolProbes']} |")
    L += ["", "## Bounding boxes", "", "Model (STEP Bnd_Box optimal vs library surface along the same line):", "",
          "| axis | side | part | STEP | library | error |", "|---|---|---|---|---|---|"]
    for b in rep["bbox"]["perSide"]:
        L.append(f"| {b['axis']} | {b['side']} | {b.get('part', '')[:30]} | {b.get('step')} | {b.get('library')} | {b.get('err')} |")
    L += ["", "Largest parts (dimensions):", "", "| part | kind | axis | STEP | library | error |",
          "|---|---|---|---|---|---|"]
    for p in rep["parts"]:
        for d in p["dims"]:
            L.append(f"| {p['part'][:30]} | {p['kind']} | {d['axis']} | {d['step']} | {d['library']} | {d['err']} |")
    L += ["", "## Kinematics (links / joints)", "",
          "Files: kinematics.json, kinematics.urdf. Link frames coincide with the STEP frame at all joints 0.", ""]
    for g in rep["groups"]:
        L.append(f"- link {g['id']} **{g['name']}** (parent {g['parent']}): {g['axis']['type']}, "
                 f"{g.get('instances')} instances" +
                 (f", origin {np.round(g['axis']['origin'], 6).tolist()} dir {np.round(g['axis']['dir'], 9).tolist()}, "
                  f"range {g['axis'].get('range')}" if g['axis']['type'] != 'fixed' else "")
                 + (f" — note: {g['note']}" if g.get("note") else ""))
    L += ["", "| joint | type | fit method | residual mm | residual deg | angle to config hint deg |",
          "|---|---|---|---|---|---|"]
    kin = rep.get("kinematics", {})
    fits = {f["joint"]: f for f in rep.get("jointFits", [])}
    for j in kin.get("joints", []):
        f = fits.get(j["child"], {})
        res = f.get("residual") or {}
        L.append(f"| {j['name']} | {j['type']} | {f.get('method', 'config')} | {_fmt(res.get('mm'))} | "
                 f"{_fmt(res.get('deg'))} | {_fmt(f.get('angleToHintDeg'))} |")
    for la in kin.get("linkAssignment", []):
        L += ["", f"Link **{la['link']}** members ({len(la['members'])}): "
              + ", ".join(f"{m['name']} [{m['instance']}]" for m in la["members"])]
        for key, title in (("tree", "added by STEP sub-assembly"), ("joined", "added by geometry"),
                           ("removed", "removed by geometry (config rule contradicted)")):
            for m in la[key]:
                L.append(f"  - {title}: {m['name']} [{m['instance']}] — {m['reason']}")
        for m in la["ambiguous"]:
            L.append(f"  - ambiguous (kept in parent): {m['name']} [{m['instance']}] touches moving "
                     f"{m['moving']} and fixed {m['fixed']}")
    for sp in rep.get("splits", []):
        L.append(f"- split for group {sp['group']} from solidIndex {sp['fromSolidIndex']}: "
                 + ("ok" if sp["ok"] else f"SKIPPED ({sp.get('reason')})")
                 + (f"; nose radius {sp['noseRadius']:.3f} mm, tool radius {sp['toolRadius']:.3f} mm, "
                    f"volumes {', '.join(f'{k} {v:.0f}' for k, v in sp['volume'].items())} mm3"
                    if 'volume' in sp else ""))
    L += ["", "## Materials", "", ", ".join(f"{k}: {v}" for k, v in rep["materials"]["byInstance"].items()),
          "", "Assignment source: " + ", ".join(f"{k}: {v}" for k, v in rep["materials"]["reasons"].items()), ""]
    L += ["## Known issues", ""] + ([f"- {k}" for k in rep["knownIssues"]] or ["- none detected"])
    with open(os.path.join(outdir, "REPORT.md"), "w") as f:
        f.write("\n".join(L) + "\n")
