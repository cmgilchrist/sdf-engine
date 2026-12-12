#!/usr/bin/env python3
"""Emit a synthetic stepsdf/1 library entry: a 4-joint robot arm built from exact primitives only.

Links: base (fixed) -> turret (revolute about Z) -> upper arm (shoulder, revolute about Y) ->
forearm (elbow, revolute about Y) -> wrist/tool (continuous about the forearm axis).
It demonstrates the kinematics format (groups == links, one joint per non-root link,
kinematics.json mirror) and the per-link transform API in the viewer (setAxis / linkTransforms / setTime).

Usage: python3 viewer/tools/make-arm-entry.py [--out library/arm]      (python3 + numpy only)
"""
import argparse, importlib.util, json, math, os
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, "..", ".."))
spec = importlib.util.spec_from_file_location("mte", os.path.join(HERE, "make-test-entry.py"))
mte = importlib.util.module_from_spec(spec); spec.loader.exec_module(mte)
T, R_axis, rows, xf12, r6 = mte.T, mte.R_axis, mte.rows, mte.xf12, mte.r6
BOX, CYLINDER, REVOLVE, EXTRUDE, UNION, SUBTRACT = mte.BOX, mte.CYLINDER, mte.REVOLVE, mte.EXTRUDE, mte.UNION, mte.SUBTRACT
I4 = np.eye(4)
# primitive-local frames: CYLINDER/REVOLVE axis = local z; M maps shape-local -> primitive-local
RY90 = R_axis([0, 1, 0], 90)   # local z along shape x
RX90 = R_axis([1, 0, 0], 90)   # local z along shape -y


def make(out):
    B = mte.Builder()
    s_base = B.exact_shape("base", [dict(M=I4, typ=CYLINDER, params=[70.0, 12.0]),
                                    dict(M=T(0, 0, -20), typ=CYLINDER, params=[45.0, 10.0])])
    s_turret = B.exact_shape("turret", [dict(M=I4, typ=CYLINDER, params=[42.0, 20.0]),
                                        dict(M=mte.inv(T(0, 0, 30)), typ=BOX, params=[26.0, 36.0, 30.0, 6.0]),
                                        dict(M=mte.inv(T(0, 0, 70)) @ I4 if False else mte.inv(T(0, 0, 70) @ RX90), typ=CYLINDER, params=[24.0, 40.0])])
    s_upper = B.exact_shape("upper-arm", [dict(M=mte.inv(T(0, 0, 80)), typ=BOX, params=[16.0, 18.0, 80.0, 8.0]),
                                          dict(M=mte.inv(RX90), typ=CYLINDER, params=[22.0, 24.0]),
                                          dict(M=mte.inv(T(0, 0, 160) @ RX90), typ=CYLINDER, params=[19.0, 22.0])])
    s_fore = B.exact_shape("forearm", [dict(M=mte.inv(T(65, 0, 0)), typ=BOX, params=[65.0, 13.0, 13.0, 6.0]),
                                       dict(M=mte.inv(RX90), typ=CYLINDER, params=[17.0, 18.0]),
                                       dict(M=mte.inv(T(135, 0, 0) @ RY90), typ=CYLINDER, params=[15.0, 8.0])])
    s_tool = B.exact_shape("wrist-tool", [dict(M=mte.inv(T(18, 0, 0) @ RY90), typ=CYLINDER, params=[13.0, 10.0]),
                                          dict(M=mte.inv(T(36, 0, 14)), typ=BOX, params=[8.0, 4.0, 10.0, 1.5]),
                                          dict(M=mte.inv(T(36, 0, -14)), typ=BOX, params=[8.0, 4.0, 10.0, 1.5])])

    mats = [("gray-paint", "#9a9c9e", 0.0, 0.45, 0.30, 0.0, 0.0), ("orange-paint", "#e8590c", 0.0, 0.38, 0.5, 0.0, 0.0),
            ("machined-steel", "#c9cbcd", 1.0, 0.22, 0.0, 0.05, 0.0), ("dark-gray-paint", "#45484c", 0.0, 0.5, 0.2, 0.0, 0.0)]
    materials = [{"id": i, "name": n, "baseColor": c, "metalness": m, "roughness": r, "clearcoat": cc, "noise": nz, "transmission": tr}
                 for i, (n, c, m, r, cc, nz, tr) in enumerate(mats)]
    groups = [
        {"id": 0, "name": "base", "parent": -1, "axis": {"type": "fixed"}},
        {"id": 1, "name": "J1", "parent": 0, "axis": {"type": "rotary", "origin": [0, 0, 12], "dir": [0, 0, 1], "range": [-170, 170], "home": 0, "label": "Turret J1"}},
        {"id": 2, "name": "J2", "parent": 1, "axis": {"type": "rotary", "origin": [0, 0, 82], "dir": [0, 1, 0], "range": [-60, 90], "home": 0, "label": "Shoulder J2"}},
        {"id": 3, "name": "J3", "parent": 2, "axis": {"type": "rotary", "origin": [0, 0, 242], "dir": [0, 1, 0], "range": [-120, 120], "home": 0, "label": "Elbow J3"}},
        {"id": 4, "name": "J4", "parent": 3, "axis": {"type": "rotary", "origin": [135, 0, 242], "dir": [1, 0, 0], "range": [-360, 360], "home": 0, "label": "Wrist J4"}},
    ]
    place = [("base", s_base, 0, 3, T(0, 0, 12 - 12 + 0) @ T(0, 0, 0)),
             ("turret", s_turret, 1, 1, T(0, 0, 32)),
             ("upper-arm", s_upper, 2, 0, T(0, 0, 82)),
             ("forearm", s_fore, 3, 1, T(0, 0, 242)),
             ("wrist-tool", s_tool, 4, 2, T(135, 0, 242))]
    # base sits on z = 0: its cylinder is centred at z = 12 (half height 12)
    place[0] = ("base", s_base, 0, 3, T(0, 0, 12))

    def group_mat(gid):
        g = groups[gid]; return np.eye(4) if g["parent"] < 0 else group_mat(g["parent"])

    instances, blo, bhi = [], np.full(3, np.inf), np.full(3, -np.inf)
    for i, (name, sid, gid, mat, X) in enumerate(place):
        llo, lhi = mte.bounds_aabb(B.prim_bounds[sid], X)
        blo, bhi = np.minimum(blo, llo), np.maximum(bhi, lhi)
        instances.append({"id": i, "name": name, "path": "/arm/" + name, "shape": sid, "group": gid, "material": mat,
                          "xf": [r6(v) for v in xf12(X)], "aabb": [[r6(v) for v in llo], [r6(v) for v in lhi]],
                          "aabbLocal": [[r6(v) for v in llo], [r6(v) for v in lhi]]})

    def pad16(b): return b + b"\0" * ((-len(b)) % 16)
    prims = np.asarray(B.prims, dtype="<f4"); segs = np.asarray(B.segs if B.segs else np.zeros((0, 8)), dtype="<f4").reshape(-1, 8)
    blob, sections = b"", {}
    off = len(blob); blob = pad16(blob + prims.tobytes()); sections["prims"] = {"offset": off, "count": len(prims), "stride": 80}
    off = len(blob); blob = pad16(blob + segs.tobytes()); sections["segs"] = {"offset": off, "count": len(segs), "stride": 32}
    off = len(blob); sections["bmap"] = {"offset": off, "count": 0, "stride": 8}
    manifest = {"schema": "stepsdf/1", "model": "arm", "displayName": "Synthetic 4-joint arm",
                "source": {"file": "synthetic", "sha256": ""}, "units": "mm", "upAxis": "Z",
                "bbox": {"min": [r6(v) for v in blo], "max": [r6(v) for v in bhi]},
                "sections": sections, "materials": materials, "groups": groups, "shapes": B.shapes, "instances": instances}
    os.makedirs(out, exist_ok=True)
    open(os.path.join(out, "sdf.bin"), "wb").write(blob)
    json.dump(manifest, open(os.path.join(out, "manifest.json"), "w"), indent=1)
    mte.write_kinematics(out, manifest)
    open(os.path.join(out, "NOTICE.txt"), "w").write("Synthetic entry generated by viewer/tools/make-arm-entry.py. No CAD source; MIT like the rest of the repository.\n")
    print(f"wrote {out}: {len(B.shapes)} shapes, {len(instances)} instances, {len(prims)} prims, sdf.bin {len(blob)} B")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", default=os.path.join(ROOT, "library", "arm"))
    make(ap.parse_args().out)
