"""Debug: list every solid record of a STEP (index, assembly path, world bbox, volume, colour)."""
import sys, numpy as np
from OCP.Bnd import Bnd_Box
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps
from stepread import read_step, world_solid
recs, doc, st = read_step(sys.argv[1], log=lambda *a: None)
for r in recs:
    so = world_solid(r) if callable(world_solid) else r.local
    b = Bnd_Box(); BRepBndLib.AddOptimal_s(so, b, False, False); v = b.Get()
    p = GProp_GProps(); BRepGProp.VolumeProperties_s(so, p)
    col = getattr(r, "color", None)
    print(f"{r.solid_index:3d} idx{r.idx:3d} vol {p.Mass():14.0f} lo {v[0]:8.0f} {v[1]:8.0f} {v[2]:8.0f} hi {v[3]:8.0f} {v[4]:8.0f} {v[5]:8.0f} col {col} | {r.path} | {r.name}")
