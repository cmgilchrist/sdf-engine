import sys, time, collections
from OCP.TopoDS import TopoDS
from OCP.STEPCAFControl import STEPCAFControl_Reader
from OCP.TDocStd import TDocStd_Document
from OCP.XCAFDoc import XCAFDoc_DocumentTool, XCAFDoc_ColorType
from OCP.TDF import TDF_LabelSequence, TDF_Label
from OCP.TCollection import TCollection_ExtendedString
from OCP.IFSelect import IFSelect_RetDone
from OCP.TopAbs import TopAbs_SOLID, TopAbs_FACE, TopAbs_SHELL
from OCP.TopExp import TopExp_Explorer
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.GeomAbs import GeomAbs_SurfaceType
from OCP.Bnd import Bnd_Box
from OCP.BRepBndLib import BRepBndLib
from OCP.Quantity import Quantity_Color
from OCP.TDataStd import TDataStd_Name
t=time.time()
doc=TDocStd_Document(TCollection_ExtendedString("doc"))
r=STEPCAFControl_Reader(); r.SetColorMode(True); r.SetNameMode(True)
assert r.ReadFile(sys.argv[1])==IFSelect_RetDone
r.Transfer(doc)
print("read",time.time()-t)
st=XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
ct=XCAFDoc_DocumentTool.ColorTool_s(doc.Main())
def name(l):
    n=TDataStd_Name()
    if l.FindAttribute(TDataStd_Name.GetID_s(),n): return n.Get().ToExtString()
    return "?"
labels=TDF_LabelSequence(); st.GetFreeShapes(labels)
cnt=collections.Counter(); nsol=0; names=collections.Counter()
def walk(l,depth):
    global nsol
    if st.IsAssembly_s(l):
        comps=TDF_LabelSequence(); st.GetComponents_s(l,comps)
        if depth<3: print("  "*depth+"ASM",name(l),comps.Length())
        for i in range(1,comps.Length()+1):
            c=comps.Value(i); ref=TDF_Label()
            if st.GetReferredShape_s(c,ref): walk(ref,depth+1)
    else:
        s=st.GetShape_s(l)
        e=TopExp_Explorer(s,TopAbs_SOLID); k=0
        while e.More(): k+=1; e.Next()
        nsol+=k; names[name(l)]+=1
        f=TopExp_Explorer(s,TopAbs_FACE)
        while f.More():
            cnt[str(BRepAdaptor_Surface(TopoDS.Face_s(f.Current())).GetType()).split('.')[-1]]+=1; f.Next()
for i in range(1,labels.Length()+1): walk(labels.Value(i),0)
print("solid instances",nsol,"unique part names",len(names))
print(cnt)
print(names.most_common(40))
