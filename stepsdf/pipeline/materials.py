"""Material palette + assignment (config rules -> STEP color heuristics -> size/shape heuristics).

assign_materials(cfg, insts, recs, shape_info) -> (materials list for the manifest, per-instance material id,
                                                  per-instance reason string)
"""
from __future__ import annotations

import colorsys
import re

# realistic machine-tool palette (PBR parameters as consumed by the viewer; noise = subtle albedo variation)
PALETTE = {
    "gray-paint":     dict(baseColor="#a4a6a3", metalness=0.0, roughness=0.42, clearcoat=0.35, noise=0.02, transmission=0.0),
    "red-trim":       dict(baseColor="#b3141b", metalness=0.0, roughness=0.38, clearcoat=0.4, noise=0.01, transmission=0.0),
    "dark-gray-paint":     dict(baseColor="#3b3d3f", metalness=0.0, roughness=0.5, clearcoat=0.25, noise=0.02, transmission=0.0),
    "black-oxide":         dict(baseColor="#1c1c1e", metalness=0.75, roughness=0.42, clearcoat=0.0, noise=0.03, transmission=0.0),
    "machined-steel":      dict(baseColor="#b9bcbf", metalness=1.0, roughness=0.22, clearcoat=0.0, noise=0.04, transmission=0.0),
    "brushed-steel": dict(baseColor="#aeb2b6", metalness=1.0, roughness=0.36, clearcoat=0.0, noise=0.07, transmission=0.0),  # platter faces: light brushed/ground steel
    "machined-steel-dark": dict(baseColor="#3a3c3f", metalness=1.0, roughness=0.3, clearcoat=0.0, noise=0.04, transmission=0.0),
    "machined-cast-iron":  dict(baseColor="#8c9094", metalness=0.85, roughness=0.32, clearcoat=0.0, noise=0.06, transmission=0.0),
    "cast-iron-raw":       dict(baseColor="#55585a", metalness=0.6, roughness=0.75, clearcoat=0.0, noise=0.08, transmission=0.0),
    "anodized-black":      dict(baseColor="#161718", metalness=0.3, roughness=0.35, clearcoat=0.1, noise=0.01, transmission=0.0),
    "rubber":              dict(baseColor="#121212", metalness=0.0, roughness=0.9, clearcoat=0.0, noise=0.03, transmission=0.0),
    "glass":               dict(baseColor="#dfe8ea", metalness=0.0, roughness=0.05, clearcoat=0.0, noise=0.0, transmission=0.9),
    "polycarbonate":       dict(baseColor="#e6eef0", metalness=0.0, roughness=0.08, clearcoat=0.0, noise=0.0, transmission=0.85),
    "brass":               dict(baseColor="#c9a24a", metalness=1.0, roughness=0.3, clearcoat=0.0, noise=0.03, transmission=0.0),
    "zinc-plated":         dict(baseColor="#c4c8cc", metalness=1.0, roughness=0.35, clearcoat=0.0, noise=0.05, transmission=0.0),
}


def _hex_rgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))


def is_cad_default(rgb) -> bool:
    """Saturated primaries / CAD layer colors (pure magenta, cyan, green, ...) and the common
    SolidWorks pastel defaults are considered unintentional."""
    if rgb is None:
        return True
    r, g, b = rgb
    hh, ll, ss = colorsys.rgb_to_hls(r, g, b)
    mx = max(rgb)
    # any channel at full intensity with strong saturation -> layer/default color
    if mx >= 0.99 and ss > 0.5 and (max(rgb) - min(rgb)) > 0.5:
        return True
    # pale blue SolidWorks default part color family
    if b > r + 0.1 and b > g and ll > 0.55:
        return True
    return False


def color_material(rgb) -> str | None:
    """Map an intentional STEP color to a palette material (None = no confident mapping)."""
    if rgb is None or is_cad_default(rgb):
        return None
    r, g, b = rgb
    hh, ll, ss = colorsys.rgb_to_hls(r, g, b)
    if ll < 0.08:
        return "black-oxide"
    if ss > 0.45 and (hh < 0.03 or hh > 0.95) and r > 0.4:
        return "red-trim"
    if ss > 0.4 and 0.05 < hh < 0.16 and ll < 0.7:
        return "brass"
    if ss < 0.15:
        if ll < 0.3:
            return "dark-gray-paint"
        if ll < 0.75:
            return "gray-paint"
        return None              # white: often a default
    return None


def heuristic_material(info) -> tuple[str, str]:
    """Size/shape heuristics. info: dict(diag, volume, method, kind, nfaces_rev_frac)."""
    diag = info.get("diag", 0.0)
    if diag < 70 and info.get("revolveish", False):
        return "black-oxide", "heuristic: small revolve-ish part (fastener)"
    if diag > 300 or info.get("volume", 0) > 2e6:
        return "gray-paint", "heuristic: large housing/sheet"
    if diag < 70:
        return "black-oxide", "heuristic: small part"
    return "gray-paint", "heuristic: default"


def _rule_matches(rule, rec, iid) -> bool:
    if "instanceIds" in rule and iid in rule["instanceIds"]:
        return True
    if "solidIndex" in rule and rec.solid_index in rule["solidIndex"]:
        return True
    if "nameRegex" in rule and re.search(rule["nameRegex"], rec.name):
        return True
    if "pathRegex" in rule and re.search(rule["pathRegex"], rec.path):
        return True
    return False


def assign_materials(cfg, recs, shape_of, shape_info, log=print):
    """recs: SolidRec list (instance id = rec.idx); shape_of[i] = shape id; shape_info[sid] dict."""
    defs = dict(PALETTE)
    for name, d in (cfg.get("materialDefs") or {}).items():
        defs[name] = {**defs.get(name, PALETTE["gray-paint"]), **d}
    use_colors = cfg.get("stepColors", True)
    rules = cfg.get("materials", [])
    names, mids, why = [], [], []

    def mid(name):
        if name not in defs:
            log(f"warning: material '{name}' not in palette; using gray-paint parameters")
            defs[name] = dict(PALETTE["gray-paint"])
        if name not in names:
            names.append(name)
        return names.index(name)

    for rec in recs:
        iid = rec.idx
        chosen = None
        for k, rule in enumerate(rules):
            if _rule_matches(rule, rec, iid):
                chosen = (rule["material"], f"config rule {k}")
                break
        if chosen is None and getattr(rec, "material_hint", None):
            chosen = (rec.material_hint, "split link default")
        if chosen is None and use_colors:
            m = color_material(rec.color)
            if m:
                chosen = (m, f"STEP color {rec.color} ({rec.color_src})")
        if chosen is None:
            chosen = heuristic_material(shape_info[shape_of[iid]])
        mids.append(mid(chosen[0]))
        why.append(chosen[1])
    mats = [dict(id=i, name=n, **defs[n]) for i, n in enumerate(names)]
    return mats, mids, why
