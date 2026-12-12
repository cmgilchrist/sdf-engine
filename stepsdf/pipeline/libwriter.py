"""Library writer: manifest.json + sdf.bin (+ NOTICE.txt) exactly per docs/SPEC.md.

write_library(outdir, manifest_base, shapes, instances, atlas) where
  shapes[i] = {"kind": "exact", "prims": (n,20), "segs": (m,8) (seg indices local), "aabb", "stats"}
            | {"kind": "grid", "grid": {h, band, origin, bricks}, "bmap": (K,2) (brick idx local),
               "atlas_base": int, "aabb", "stats"}
  atlas = uint8 (D,H,W) packed atlas (gridsdf.pack_atlas) or None
Sections are little-endian float32 (prims, segs, bmap) and uint8 (atlas), 256-byte aligned.
"""
from __future__ import annotations

import json
import os

import numpy as np

NOTICE = """SOURCE DATA NOTICE

This library entry was derived from CAD data ({source}).
The derived signed distance data is a geometric reproduction of the original CAD and carries the
same license terms and restrictions as that source. Check them before you share this folder.
"""


def _align(n, a=256):
    return (n + a - 1) // a * a


def write_library(outdir, base: dict, shapes: list, instances: list, atlas) -> dict:
    os.makedirs(outdir, exist_ok=True)
    prims, segs, bmaps = [], [], []
    nprim = nseg = nbm = 0
    mshapes = []
    for sid, s in enumerate(shapes):
        ms = {"id": sid, "kind": s["kind"], "aabb": s["aabb"], "stats": s.get("stats", {})}
        if s["kind"] == "exact":
            P = np.array(s["prims"], np.float64).reshape(-1, 20).copy()
            S = np.asarray(s["segs"], np.float64).reshape(-1, 8)
            P[:, 13] += nseg * (P[:, 14] > 0)
            ms["prims"] = [nprim, len(P)]
            prims.append(P)
            segs.append(S)
            nprim += len(P)
            nseg += len(S)
        else:
            g = dict(s["grid"])
            bm = np.asarray(s["bmap"], np.float64).reshape(-1, 2).copy()
            full = bm[:, 0] >= 0
            bm[full, 0] += s["atlas_base"]
            g["bmapOffset"] = nbm
            ms["grid"] = g
            bmaps.append(bm)
            nbm += len(bm)
        mshapes.append(ms)
    P = np.concatenate(prims) if prims else np.zeros((0, 20))
    S = np.concatenate(segs) if segs else np.zeros((0, 8))
    B = np.concatenate(bmaps) if bmaps else np.zeros((0, 2))
    if len(P):
        assert np.all(P[:, 13] + P[:, 14] <= len(S)), "segment index out of range"
    blobs = [("prims", P.astype("<f4").tobytes(), len(P), 80),
             ("segs", S.astype("<f4").tobytes(), len(S), 32),
             ("bmap", B.astype("<f4").tobytes(), len(B), 8)]
    sections = {}
    off = 0
    out = bytearray()
    for name, b, count, stride in blobs:
        off = _align(len(out))
        out.extend(b"\0" * (off - len(out)))
        sections[name] = {"offset": off, "count": int(count), "stride": stride}
        out.extend(b)
    if atlas is not None and atlas.size:
        D, H, W = atlas.shape
        off = _align(len(out))
        out.extend(b"\0" * (off - len(out)))
        sections["atlas"] = {"offset": off, "bytes": int(atlas.size), "dims": [int(W), int(H), int(D)]}
        out.extend(np.ascontiguousarray(atlas, dtype=np.uint8).tobytes())
    else:
        sections["atlas"] = {"offset": _align(len(out)), "bytes": 0, "dims": [288, 288, 0]}
    manifest = dict(base)
    manifest["sections"] = sections
    manifest["shapes"] = mshapes
    manifest["instances"] = instances
    with open(os.path.join(outdir, "sdf.bin"), "wb") as f:
        f.write(out)
    with open(os.path.join(outdir, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=1)
    with open(os.path.join(outdir, "NOTICE.txt"), "w") as f:
        f.write(NOTICE.format(source=base["source"]["file"]))
    return manifest
