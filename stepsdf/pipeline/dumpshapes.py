"""Debug helper: dump each unique shape (representative solid, shape-local frame) to BREP.

python3 dumpshapes.py <step> <outdir>   ->  <outdir>/shape_NNN.brep + index.json
Used to develop/test recognizers and the grid sampler on single parts in isolation.
"""
import json
import os
import sys

import numpy as np
from OCP.Bnd import Bnd_Box
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepTools import BRepTools

from instancing import group_instances
from stepread import read_step

if __name__ == "__main__":
    step, out = sys.argv[1], sys.argv[2]
    os.makedirs(out, exist_ok=True)
    recs, _, _ = read_step(step)
    shapes, inst = group_instances(recs)
    idx = []
    for sid, sh in enumerate(shapes):
        r = recs[sh["rep"]]
        fn = os.path.join(out, f"shape_{sid:03d}.brep")
        BRepTools.Write_s(r.local, fn)
        b = Bnd_Box()
        BRepBndLib.AddOptimal_s(r.local, b, False, False)
        s = sh["sig"]
        idx.append(dict(id=sid, file=os.path.basename(fn), name=r.name, count=len(sh["members"]),
                        faces=dict(s["hist"]), volume=s["vol"], area=s["area"],
                        thick2VA=2 * s["vol"] / s["area"], bbox=list(b.Get())))
    with open(os.path.join(out, "index.json"), "w") as f:
        json.dump(idx, f, indent=1)
    print(f"wrote {len(idx)} shapes to {out}")
