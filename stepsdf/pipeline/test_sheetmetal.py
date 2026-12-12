"""Test driver for sheetmetal.py on extracted solids.

    python3 test_sheetmetal.py [ids ...] [--dir ../work/<model>] [--tol 0.02] [--budget 600]

Per shape: result (exact / rejected + reason), prim and segment counts, verify_exact max_err and
sign_bad (when verification ran), the area fraction reproduced within tol by the exact pieces (and
including the approximate chord pieces), the faces left over, and the wall time.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from OCP.BRep import BRep_Builder  # noqa: E402
from OCP.BRepTools import BRepTools  # noqa: E402
from OCP.TopoDS import TopoDS_Shape  # noqa: E402

import sheetmetal  # noqa: E402

DEFAULT_IDS = [7, 8, 9, 10, 13, 21, 22, 3, 5, 6, 15]


def load(path):
    s = TopoDS_Shape()
    BRepTools.Read_s(s, path, BRep_Builder())
    return s


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("ids", nargs="*", type=int, default=DEFAULT_IDS)
    ap.add_argument("--dir", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "work", "model"))
    ap.add_argument("--tol", type=float, default=0.02)
    ap.add_argument("--budget", type=float, default=600.0)
    a = ap.parse_args()
    with open(os.path.join(a.dir, "index.json")) as f:
        index = {e["id"]: e for e in json.load(f)}
    rows = []
    for sid in a.ids:
        e = index[sid]
        print(f"== shape {sid} ({e['file']}, {sum(e['faces'].values())} faces, 2V/A={e['thick2VA']:.2f})", flush=True)
        shape = load(os.path.join(a.dir, e["file"]))
        t0 = time.time()
        an = sheetmetal.analyze_sheet(shape, a.tol, print, a.budget)
        res, why = sheetmetal.accept_sheet(shape, an, a.tol, print)
        dt = time.time() - t0
        ver = res["verify"] if res else {}
        unc = sorted(an.uncovered(a.tol), key=lambda f: -f.area)
        print(f"  result: {'EXACT' if res else 'none'} ({why})")
        if unc:
            print("  largest unreproduced faces: "
                  + ", ".join(f"{f.idx}:{f.kind}:{f.area:.1f}mm2" for f in unc[:6]))
        rows.append((sid, "exact" if res else "none", len(an.prims), len(an.segs), ver.get("max_err"),
                     ver.get("sign_bad"), an.exact.area_fraction(an.faces),
                     an.approx.area_fraction(an.faces), dt, why))
    print("\nshape result prims  segs   max_err  sign_bad  area_exact area_approx  time_s  reason")
    for sid, r, np_, ns, me, sb, ce, ca, dt, why in rows:
        mes = f"{me:.2e}" if me is not None else "-"
        print(f"{sid:5d} {r:6s} {np_:5d} {ns:5d} {mes:>9s} {str(sb if sb is not None else '-'):>9s}"
              f"  {ce:9.2%} {ca:10.2%} {dt:7.1f}  {why}")


if __name__ == "__main__":
    main()
