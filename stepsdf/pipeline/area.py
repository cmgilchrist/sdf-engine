import sys
sys.argv=[sys.argv[0],sys.argv[1]]
from OCP.STEPControl import STEPControl_Reader
from OCP.TopAbs import TopAbs_SOLID
from OCP.TopExp import TopExp_Explorer
from OCP.GProp import GProp_GProps
from OCP.BRepGProp import BRepGProp
from OCP.Bnd import Bnd_Box
from OCP.BRepBndLib import BRepBndLib
r=STEPControl_Reader(); r.ReadFile(sys.argv[1]); r.TransferRoots(); s=r.OneShape()
e=TopExp_Explorer(s,TopAbs_SOLID); i=0; tot=0
while e.More():
    so=e.Current(); g=GProp_GProps(); BRepGProp.SurfaceProperties_s(so,g); a=g.Mass()
    v=GProp_GProps(); BRepGProp.VolumeProperties_s(so,v)
    b=Bnd_Box(); BRepBndLib.Add_s(so,b,False); bb=b.Get()
    tot+=a
    print(i, "area %9.0f vol %11.0f 2V/A %6.2f"%(a,v.Mass(),2*v.Mass()/a), "min", ["%.0f"%x for x in bb[:3]], "max", ["%.0f"%x for x in bb[3:]])
    i+=1; e.Next()
print("total area mm2", tot)
