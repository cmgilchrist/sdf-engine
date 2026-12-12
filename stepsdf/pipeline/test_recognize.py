"""Run recognize.recognize on dumped shapes (work/<model>/shape_NNN.brep) in a Pool(3).

python3 test_recognize.py [ids...] [--dir work/<model>] [--budget 120] [--verbose]
Prints per shape: method, prim/seg counts, max_err, sign_bad, time; and the instance-weighted
fraction of exactly recognized solids.
"""
from __future__ import annotations

import argparse
import json
import os
import time
from multiprocessing import Pool

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DIR = os.path.join(HERE, "..", "work", "model")


def load_brep(path):
    from OCP.BRep import BRep_Builder
    from OCP.BRepTools import BRepTools
    from OCP.TopoDS import TopoDS_Shape
    s = TopoDS_Shape()
    BRepTools.Read_s(s, path, BRep_Builder())
    return s


def run_one(args):
    path, budget, verbose = args
    from recognize import recognize
    msgs = []
    t0 = time.time()
    try:
        res = recognize(load_brep(path), log=msgs.append if verbose else None, time_budget=budget)
        err = None
    except Exception as e:                  # report, never kill the pool
        res, err = None, f"{type(e).__name__}: {e}"
    dt = time.time() - t0
    if res is None:
        return dict(path=path, ok=False, time=dt, err=err, log=msgs)
    v = res["verify"]
    return dict(path=path, ok=True, time=dt, method=res["method"], nprims=len(res["prims"]),
                nsegs=len(res["segs"]), max_err=v["max_err"], sign_bad=v.get("sign_bad"),
                log=msgs)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("ids", nargs="*", type=int)
    ap.add_argument("--dir", default=DEFAULT_DIR)
    ap.add_argument("--budget", type=float, default=120.0)
    ap.add_argument("--procs", type=int, default=3)
    ap.add_argument("--verbose", action="store_true")
    a = ap.parse_args()
    with open(os.path.join(a.dir, "index.json")) as f:
        index = {e["id"]: e for e in json.load(f)}
    ids = a.ids or sorted(index)
    jobs = [(os.path.join(a.dir, index[i]["file"]), a.budget, a.verbose) for i in ids]
    with Pool(a.procs, maxtasksperchild=1) as pool:
        results = pool.map(run_one, jobs, chunksize=1)
    tot = good = 0
    print(f"{'id':>3} {'n':>3} {'name':28s} {'method':18s} {'prims':>5} {'segs':>5} "
          f"{'max_err':>9} {'sbad':>4} {'time':>6}")
    for i, r in zip(ids, results):
        e = index[i]
        tot += e["count"]
        if r["ok"]:
            good += e["count"]
            print(f"{i:3d} {e['count']:3d} {e['name'][:28]:28s} {r['method']:18s} {r['nprims']:5d} "
                  f"{r['nsegs']:5d} {r['max_err']:9.2e} {r['sign_bad']!s:>4} {r['time']:6.1f}")
        else:
            print(f"{i:3d} {e['count']:3d} {e['name'][:28]:28s} {'-- none':18s} {'':5s} {'':5s} "
                  f"{'':9s} {'':4s} {r['time']:6.1f} {r['err'] or ''}")
        for m in r["log"]:
            print("      " + m)
    print(f"exact: {good}/{tot} instances ({100.0 * good / max(tot, 1):.1f}%), "
          f"{sum(r['ok'] for r in results)}/{len(results)} shapes")


if __name__ == "__main__":
    main()
