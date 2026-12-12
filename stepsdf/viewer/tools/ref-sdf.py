#!/usr/bin/env python3
"""Reference distances for GPU validation (used by tools/validate-gpu.mjs).

usage: python3 tools/ref-sdf.py <entry dir> <points per shape> <out.bin>
Writes float32 records [x, y, z, shapeId, refDist] (shape-local) using pipeline/sdfeval.py
(the converter's numpy ground truth). Points: half uniform in the (padded) shape AABB, half
pushed towards the surface (one Newton-like step along the numeric gradient) to test the zero set.
"""
import os
import sys

import numpy as np

here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(here, '..', '..', 'pipeline'))
from sdfeval import Library  # noqa: E402

entry, n, out = sys.argv[1], int(sys.argv[2]), sys.argv[3]
lib = Library.load(entry)
rng = np.random.default_rng(1)
recs = []
for sh in lib.m['shapes']:
    sid = sh['id']
    lo, hi = np.array(sh['aabb'][0], float), np.array(sh['aabb'][1], float)
    pad = 0.08 * (hi - lo) + 1.0
    p = rng.uniform(lo - pad, hi + pad, size=(n, 3))
    try:
        d = lib.shape_sdf(sid, p)
        # near-surface half: step towards the zero set using a central-difference gradient
        m = n // 2
        q = p[:m].copy()
        for _ in range(2):
            e = 1e-3 * max(1.0, float(np.max(hi - lo)) * 1e-3)
            dq = lib.shape_sdf(sid, q)
            g = np.stack([(lib.shape_sdf(sid, q + e * np.eye(3)[k]) - dq) / e for k in range(3)], 1)
            gn = np.linalg.norm(g, axis=1, keepdims=True) + 1e-12
            q = q - g / gn * dq[:, None] * 0.9
        q += rng.normal(scale=0.05, size=q.shape)
        p = np.concatenate([q, p[m:]])
        d = lib.shape_sdf(sid, p)
    except Exception as ex:  # keep going on shapes the reference cannot evaluate
        print(f'shape {sid}: reference failed: {ex}', file=sys.stderr)
        continue
    r = np.zeros((len(p), 5), np.float32)
    r[:, :3] = p
    r[:, 3] = sid
    r[:, 4] = d
    recs.append(r)
np.concatenate(recs).astype(np.float32).tofile(out)
print(f'{sum(len(r) for r in recs)} points over {len(recs)} shapes -> {out}')
