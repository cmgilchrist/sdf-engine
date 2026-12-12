import sys, collections
from OCP.STEPCAFControl import STEPCAFControl_Reader
from OCP.TDocStd import TDocStd_Document
from OCP.XCAFDoc import XCAFDoc_DocumentTool, XCAFDoc_ColorType, XCAFDoc_ColorTool
from OCP.TDF import TDF_LabelSequence, TDF_Label
from OCP.TCollection import TCollection_ExtendedString
from OCP.TopAbs import TopAbs_SOLID, TopAbs_FACE
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.Bnd import Bnd_Box
from OCP.BRepBndLib import BRepBndLib
from OCP.GProp import GProp_GProps
from OCP.BRepGProp import BRepGProp
from OCP.Quantity import Quantity_Color
from OCP.TDataStd import TDataStd_Name
from OCP.TopLoc import TopLoc_Location
doc=TDocStd_Document(TCollection_ExtendedString("doc"))
r=STEPCAFControl_Reader(); r.SetColorMode(True); r.SetNameMode(True); r.ReadFile(sys.argv[1]); r.Transfer(doc)
st=XCAFDoc_DocumentTool.ShapeTool_s(doc.Main()); ct=XCAFDoc_DocumentTool.ColorTool_s(doc.Main())
def name(l):
    n=TDataStd_Name()
    return n.Get().ToExtString() if l.FindAttribute(TDataStd_Name.GetID_s(),n) else "?"
def col(l):
    c=Quantity_Color()
    for t in (XCAFDoc_ColorType.XCAFDoc_ColorSurf,XCAFDoc_ColorType.XCAFDoc_ColorGen):
        if XCAFDoc_ColorTool.GetColor_s(l,t,c): return "%.2f,%.2f,%.2f"%(c.Red(),c.Green(),c.Blue())
    return ""
labels=TDF_LabelSequence(); st.GetFreeShapes(labels)
rows=[]
def walk(l,loc,path,inh):
    c0=col(l) or inh
    if st.IsAssembly_s(l):
        comps=TDF_LabelSequence(); st.GetComponents_s(l,comps)
        for i in range(1,comps.Length()+1):
            c=comps.Value(i); ref=TDF_Label()
            if st.GetReferredShape_s(c,ref): walk(ref,loc.Multiplied(st.GetLocation_s(c)),path+"/"+name(c),col(c) or c0)
    else:
        s=st.GetShape_s(l).Moved(loc)
        e=TopExp_Explorer(s,TopAbs_SOLID)
        while e.More():
            so=e.Current(); b=Bnd_Box(); BRepBndLib.Add_s(so,b,False); x0,y0,z0,x1,y1,z1=b.Get()
            g=GProp_GProps(); BRepGProp.VolumeProperties_s(so,g)
            cnt=collections.Counter(); f=TopExp_Explorer(so,TopAbs_FACE)
            while f.More(): cnt[str(BRepAdaptor_Surface(TopoDS.Face_s(f.Current())).GetType()).split('_')[-1][:4]]+=1; f.Next()
            # subshape color
            sc=Quantity_Color(); scol=c0
            if ct.GetColor(so,XCAFDoc_ColorType.XCAFDoc_ColorSurf,sc): scol="%.2f,%.2f,%.2f"%(sc.Red(),sc.Green(),sc.Blue())
            print(f"{path[-45:]:45s} {name(l)[:20]:20s} dims {x1-x0:7.1f} {y1-y0:7.1f} {z1-z0:7.1f} vol {g.Mass():11.0f} col {scol:14s} {dict(cnt)}")
            e.Next()
for i in range(1,labels.Length()+1): walk(labels.Value(i),TopLoc_Location(),"",'')
