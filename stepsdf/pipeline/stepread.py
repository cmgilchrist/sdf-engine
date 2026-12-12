"""STEP/XCAF reader: names, colors (incl. sub-shape colors), assembly paths, placements.

read_step(path) -> list[SolidRec], one per solid occurrence in the flattened assembly.

Each SolidRec carries the solid in its *part frame* (`local`, the geometry of the referred XCAF
label) and the rigid placement part-frame -> model (`xf`, 4x4).  Solids that come from the same
referred label + solid index share `proto` (they are guaranteed identical, so they share one shape).
"""
from __future__ import annotations

import collections
from dataclasses import dataclass, field

import numpy as np
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps
from OCP.IFSelect import IFSelect_RetDone
from OCP.Quantity import Quantity_Color
from OCP.STEPCAFControl import STEPCAFControl_Reader
from OCP.TCollection import TCollection_AsciiString, TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDF import TDF_Label, TDF_LabelSequence, TDF_Tool
from OCP.TDocStd import TDocStd_Document
from OCP.TopAbs import TopAbs_FACE, TopAbs_SOLID
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Shape
from OCP.XCAFDoc import XCAFDoc_ColorTool, XCAFDoc_ColorType, XCAFDoc_DocumentTool

_CTYPES = (XCAFDoc_ColorType.XCAFDoc_ColorSurf, XCAFDoc_ColorType.XCAFDoc_ColorGen)


@dataclass
class SolidRec:
    idx: int                      # occurrence index (instance id candidate)
    name: str                     # product name (+ "#k" when a part holds several solids)
    path: str                     # assembly path of component names
    proto: str                    # referred label entry + solid index
    local: TopoDS_Shape           # solid in part frame
    xf: np.ndarray                # 4x4 part frame -> model
    color: tuple | None = None    # chosen RGB (0..1) or None
    color_src: str = ""           # "solid" | "faces" | "label" | "component" | ""
    face_colors: dict = field(default_factory=dict)   # rgb -> area
    solid_index: int = -1         # index in STEPControl OneShape solid order (configs' "solidIndex")
    step_name: str = ""           # original XCAF-derived name (name may be replaced by config "parts")


def trsf_to_mat4(trsf) -> np.ndarray:
    m = np.eye(4)
    for i in range(3):
        for j in range(4):
            m[i, j] = trsf.Value(i + 1, j + 1)
    return m


def label_name(lab) -> str:
    n = TDataStd_Name()
    if lab.FindAttribute(TDataStd_Name.GetID_s(), n):
        return n.Get().ToExtString()
    return ""


def label_entry(lab) -> str:
    s = TCollection_AsciiString()
    TDF_Tool.Entry_s(lab, s)
    return s.ToCString()


def _rgb(c: Quantity_Color) -> tuple:
    return (round(c.Red(), 4), round(c.Green(), 4), round(c.Blue(), 4))


def _label_color(lab):
    c = Quantity_Color()
    for t in _CTYPES:
        if XCAFDoc_ColorTool.GetColor_s(lab, t, c):
            return _rgb(c)
    return None


def _shape_color(ct, shape):
    c = Quantity_Color()
    for t in _CTYPES:
        if ct.GetColor(shape, t, c):
            return _rgb(c)
    return None


def _face_area(f) -> float:
    g = GProp_GProps()
    BRepGProp.SurfaceProperties_s(f, g)
    return g.Mass()


def read_step(path: str, log=print):
    """Return (solid records, XCAF document, shape tool) — keep the document alive while using shapes."""
    doc = TDocStd_Document(TCollection_ExtendedString("doc"))
    r = STEPCAFControl_Reader()
    r.SetColorMode(True)
    r.SetNameMode(True)
    r.SetLayerMode(False)
    if r.ReadFile(path) != IFSelect_RetDone:
        raise RuntimeError(f"cannot read {path}")
    r.Transfer(doc)
    st = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    ct = XCAFDoc_DocumentTool.ColorTool_s(doc.Main())

    recs: list[SolidRec] = []
    free = TDF_LabelSequence()
    st.GetFreeShapes(free)

    def walk(lab, loc, path_s, inh_color):
        lc = _label_color(lab)
        if st.IsAssembly_s(lab):
            comps = TDF_LabelSequence()
            st.GetComponents_s(lab, comps)
            for i in range(1, comps.Length() + 1):
                c = comps.Value(i)
                ref = TDF_Label()
                if st.GetReferredShape_s(c, ref):
                    # path = chain of product (referred label) names; component ids as fallback
                    cname = label_name(ref) or label_name(c) or f"c{i}"
                    walk(ref, loc.Multiplied(st.GetLocation_s(c)), path_s + "/" + cname,
                         _label_color(c) or lc or inh_color)
            return
        shape = st.GetShape_s(lab)
        pname = label_name(lab) or "part"
        entry = label_entry(lab)
        solids = []
        e = TopExp_Explorer(shape, TopAbs_SOLID)
        while e.More():
            solids.append(TopoDS.Solid_s(e.Current()))
            e.Next()
        xf = trsf_to_mat4(loc.Transformation())
        for k, so in enumerate(solids):
            name = pname if len(solids) == 1 else f"{pname}#{k}"
            rec = SolidRec(idx=len(recs), name=name, path=path_s or "/" + pname,
                           proto=f"{entry}:{k}", local=so, xf=xf, solid_index=len(recs),
                           step_name=name)
            # colors: solid sub-shape > dominant face color > label > inherited component color
            sc = _shape_color(ct, so)
            fc = collections.Counter()
            f = TopExp_Explorer(so, TopAbs_FACE)
            while f.More():
                face = f.Current()
                c = _shape_color(ct, face)
                if c is not None:
                    fc[c] += _face_area(face)
                f.Next()
            rec.face_colors = dict(fc)
            if sc is not None:
                rec.color, rec.color_src = sc, "solid"
            elif fc:
                rec.color, rec.color_src = fc.most_common(1)[0][0], "faces"
            elif lc is not None:
                rec.color, rec.color_src = lc, "label"
            elif inh_color is not None:
                rec.color, rec.color_src = inh_color, "component"
            recs.append(rec)

    for i in range(1, free.Length() + 1):
        walk(free.Value(i), TopLoc_Location(), "", None)
    log(f"read {path}: {len(recs)} solids")
    return recs, doc, st


def world_solid(rec: SolidRec):
    """The solid placed in the model frame."""
    from OCP.gp import gp_Trsf
    t = gp_Trsf()
    m = rec.xf
    t.SetValues(*[float(m[i, j]) for i in range(3) for j in range(4)])
    return rec.local.Moved(TopLoc_Location(t))


def _centroid_volume(shape):
    g = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, g)
    c = g.CentreOfMass()
    return np.array([c.X(), c.Y(), c.Z()]), g.Mass()


def assign_solid_indices(path: str, recs: list, log=print) -> None:
    """Set rec.solid_index = position in TopExp_Explorer(SOLID) order over STEPControl_Reader's
    OneShape() (what configs call "solidIndex"). Matched by world centroid + volume, so it does not
    rely on the XCAF traversal order being the same."""
    from OCP.STEPControl import STEPControl_Reader
    r = STEPControl_Reader()
    if r.ReadFile(path) != IFSelect_RetDone:
        raise RuntimeError(f"cannot read {path}")
    r.TransferRoots()
    one = r.OneShape()
    ref = []
    e = TopExp_Explorer(one, TopAbs_SOLID)
    while e.More():
        ref.append(_centroid_volume(e.Current()))
        e.Next()
    mine = [_centroid_volume(world_solid(rec)) for rec in recs]
    used = set()
    for rec, (c, v) in zip(recs, mine):
        best, bd = -1, None
        for k, (c2, v2) in enumerate(ref):
            if k in used or abs(v - v2) > 1e-6 * max(abs(v), 1.0):
                continue
            d = float(np.linalg.norm(c - c2))
            if bd is None or d < bd:
                best, bd = k, d
        if best < 0 or bd > 1e-3:
            raise RuntimeError(f"solidIndex mapping failed for solid {rec.idx} ({rec.name})")
        used.add(best)
        rec.solid_index = best
    same = sum(rec.solid_index == rec.idx for rec in recs)
    log(f"solidIndex mapping: {len(recs)} solids matched by centroid/volume "
        f"({same} coincide with the XCAF traversal order)")


if __name__ == "__main__":
    import sys
    rs, _, _ = read_step(sys.argv[1])
    for r_ in rs:
        print(r_.idx, r_.name, r_.path, r_.proto, r_.color, r_.color_src)
