// engine/scene bounds tree: AABB BVH (binned SAH) over object / part boxes, flattened for GPU traversal, with refit.
//
// Node layout (8 floats = 2 vec4 / 2 RGBA32F texels per node, the same layout as the STEP viewer's tree):
//   [min.xyz, leftOrFirst] [max.xyz, count]
//   count == 0 -> internal node, children at leftOrFirst and leftOrFirst + 1
//   count  > 0 -> leaf, items [leftOrFirst, leftOrFirst + count) of `order` (maxLeaf 1: leftOrFirst IS the item id)
// Node 0 is the root; children always have larger indices than their parent, so a reverse sweep refits bottom-up.
//
// API
//   const t = createBvh(boxes, { maxLeaf: 1, bins: 12 })   boxes: [{ min: [x,y,z], max: [x,y,z] }] (or { lo, hi })
//   t.data (Float32Array nodeCount * 8), t.nodeCount, t.order (item order for leaves when maxLeaf > 1), t.cost (SAH)
//   t.refit(boxes) -> { lo, hi } dirty node range (hi exclusive; lo == hi: nothing changed). Topology is kept: moving
//     objects only rewrite their ancestor chain, and only changed nodes are re-uploaded (uploadRange()).
//   t.needsRebuild(factor = 1.5) -> true once refits degraded the SAH cost past factor x the cost at build time
//   t.rebuild(boxes)                full rebuild (new topology; dirty = everything)
//   buildBVH(boxes, nodeBase, itemBase, { maxLeaf = 2 }) -> { nodes, order }   raw build, STEP viewer signature
//   t.raycast(ro, rd, tmax) -> [{ item, t0, t1 }] front-to-back candidates (CPU picking / tests; same logic as the GLSL;
//     leaves with several items test each item box, t.boxes keeps the item boxes of the last build / refit)
//   t.pointDistance(p, cap) -> lower bound of the distance from p to every item box (min over boxes, pruned)
// GLSL traversal: scene/bvh.glsl.js.

const area = (mn, mx) => {
  const dx = Math.max(mx[0] - mn[0], 0), dy = Math.max(mx[1] - mn[1], 0), dz = Math.max(mx[2] - mn[2], 0);
  return dx * dy + dy * dz + dz * dx;
};
const boxOf = (b) => ({ min: b.min || b.lo, max: b.max || b.hi });

function build(boxes, maxLeaf, BINS) {
  const n = boxes.length;
  const order = Array.from({ length: n }, (_, i) => i);
  const cent = boxes.map((b) => [0, 1, 2].map((k) => (b.min[k] + b.max[k]) * 0.5));
  const nodes = [];
  if (n === 0) return { nodes, order };
  const bounds = (s, e) => {
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (let i = s; i < e; i++) {
      const b = boxes[order[i]];
      for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], b.min[k]); mx[k] = Math.max(mx[k], b.max[k]); }
    }
    return [mn, mx];
  };
  nodes.push(null);
  const stack = [[0, 0, n]];   // explicit stack: deep assemblies do not recurse
  while (stack.length) {
    const [ni, s, e] = stack.pop();
    const [mn, mx] = bounds(s, e);
    const count = e - s;
    let split = -1;
    if (count > maxLeaf) {
      const cmn = [Infinity, Infinity, Infinity], cmx = [-Infinity, -Infinity, -Infinity];
      for (let i = s; i < e; i++) { const c = cent[order[i]]; for (let k = 0; k < 3; k++) { cmn[k] = Math.min(cmn[k], c[k]); cmx[k] = Math.max(cmx[k], c[k]); } }
      let best = Infinity, bestAxis = -1, bestBin = -1;
      for (let axis = 0; axis < 3; axis++) {
        const ext = cmx[axis] - cmn[axis];
        if (ext <= 1e-9) continue;
        const bins = Array.from({ length: BINS }, () => ({ n: 0, mn: [Infinity, Infinity, Infinity], mx: [-Infinity, -Infinity, -Infinity] }));
        for (let i = s; i < e; i++) {
          const id = order[i], bin = bins[Math.min(BINS - 1, Math.floor(((cent[id][axis] - cmn[axis]) / ext) * BINS))];
          bin.n++;
          for (let k = 0; k < 3; k++) { bin.mn[k] = Math.min(bin.mn[k], boxes[id].min[k]); bin.mx[k] = Math.max(bin.mx[k], boxes[id].max[k]); }
        }
        const leftA = [], leftN = [];
        const lmn = [Infinity, Infinity, Infinity], lmx = [-Infinity, -Infinity, -Infinity]; let ln = 0;
        for (let b = 0; b < BINS - 1; b++) {
          ln += bins[b].n;
          for (let k = 0; k < 3; k++) { lmn[k] = Math.min(lmn[k], bins[b].mn[k]); lmx[k] = Math.max(lmx[k], bins[b].mx[k]); }
          leftA[b] = ln ? area(lmn, lmx) : 0; leftN[b] = ln;
        }
        const rmn = [Infinity, Infinity, Infinity], rmx = [-Infinity, -Infinity, -Infinity]; let rn = 0;
        for (let b = BINS - 1; b > 0; b--) {
          rn += bins[b].n;
          for (let k = 0; k < 3; k++) { rmn[k] = Math.min(rmn[k], bins[b].mn[k]); rmx[k] = Math.max(rmx[k], bins[b].mx[k]); }
          const cost = leftA[b - 1] * leftN[b - 1] + (rn ? area(rmn, rmx) * rn : 0);
          if (leftN[b - 1] > 0 && rn > 0 && cost < best) { best = cost; bestAxis = axis; bestBin = b; }
        }
      }
      if (bestAxis >= 0) {
        const ext = cmx[bestAxis] - cmn[bestAxis];
        let i = s, j = e - 1;
        while (i <= j) {
          const bi = Math.min(BINS - 1, Math.floor(((cent[order[i]][bestAxis] - cmn[bestAxis]) / ext) * BINS));
          if (bi < bestBin) i++; else { const t = order[i]; order[i] = order[j]; order[j] = t; j--; }
        }
        split = i;
      } else split = (s + e) >> 1;   // all centroids coincide: median split
      if (split <= s || split >= e) split = (s + e) >> 1;
    }
    if (split < 0) nodes[ni] = [mn[0], mn[1], mn[2], s, mx[0], mx[1], mx[2], count];
    else {
      const li = nodes.length;
      nodes.push(null, null);
      nodes[ni] = [mn[0], mn[1], mn[2], li, mx[0], mx[1], mx[2], 0];
      stack.push([li + 1, split, e], [li, s, split]);
    }
  }
  return { nodes, order };
}

/**
 * Raw build with the STEP viewer's signature (multi-tree packing: child / item indices offset by nodeBase / itemBase).
 * @param {{min:number[], max:number[]}[]} boxes
 * @returns {{nodes:number[][], order:number[]}} nodes: [minx,miny,minz,leftOrFirst,maxx,maxy,maxz,count]
 */
export function buildBVH(boxes, nodeBase = 0, itemBase = 0, { maxLeaf = 2, bins = 12 } = {}) {
  const { nodes, order } = build(boxes.map(boxOf), Math.max(1, maxLeaf | 0), bins);
  for (const nd of nodes) nd[3] += nd[7] > 0 ? itemBase : nodeBase;
  return { nodes, order };
}

function slab(ro, inv, mn, mx) {
  let t0 = -Infinity, t1 = Infinity;
  for (let k = 0; k < 3; k++) {
    const a = (mn[k] - ro[k]) * inv[k], b = (mx[k] - ro[k]) * inv[k];
    t0 = Math.max(t0, Math.min(a, b)); t1 = Math.min(t1, Math.max(a, b));
  }
  return [t0, t1];
}
const boxDist = (p, mn, mx) => {
  let s = 0;
  for (let k = 0; k < 3; k++) { const d = Math.max(mn[k] - p[k], 0, p[k] - mx[k]); s += d * d; }
  return Math.sqrt(s);
};

export function createBvh(boxesIn, { maxLeaf = 1, bins = 12 } = {}) {
  const t = { data: new Float32Array(0), nodeCount: 0, order: [], cost: 0, cost0: 0, maxLeaf };
  const sah = () => {
    let c = 0; const d = t.data;
    for (let i = 0; i < t.nodeCount; i++) { const o = i * 8; c += area([d[o], d[o + 1], d[o + 2]], [d[o + 4], d[o + 5], d[o + 6]]) * (d[o + 7] > 0 ? d[o + 7] : 1); }
    return c;
  };
  t.rebuild = (boxesRaw) => {
    const boxes = boxesRaw.map(boxOf); t.boxes = boxes;
    const { nodes, order } = build(boxes, Math.max(1, maxLeaf | 0), bins);
    t.nodeCount = nodes.length; t.order = order;
    t.data = new Float32Array(Math.max(1, nodes.length) * 8);
    nodes.forEach((nd, i) => { t.data.set(nd, i * 8); if (nd[7] > 0 && maxLeaf === 1) t.data[i * 8 + 3] = order[nd[3]]; });
    t.cost = t.cost0 = sah();
    return { lo: 0, hi: t.nodeCount };
  };
  // bottom-up refit; returns the dirty node range
  t.refit = (boxesRaw) => {
    const boxes = boxesRaw.map(boxOf), d = t.data; t.boxes = boxes;
    let lo = t.nodeCount, hi = 0;
    for (let i = t.nodeCount - 1; i >= 0; i--) {
      const o = i * 8, cnt = d[o + 7];
      const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
      if (cnt > 0) {
        for (let j = 0; j < cnt; j++) {
          const b = boxes[maxLeaf === 1 ? d[o + 3] : t.order[d[o + 3] + j]];
          for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], b.min[k]); mx[k] = Math.max(mx[k], b.max[k]); }
        }
      } else {
        for (const c of [d[o + 3], d[o + 3] + 1]) { const q = c * 8; for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], d[q + k]); mx[k] = Math.max(mx[k], d[q + 4 + k]); } }
      }
      let changed = false;
      for (let k = 0; k < 3; k++) {
        const a = Math.fround(mn[k]), b = Math.fround(mx[k]);
        if (d[o + k] !== a) { d[o + k] = a; changed = true; }
        if (d[o + 4 + k] !== b) { d[o + 4 + k] = b; changed = true; }
      }
      if (changed) { lo = Math.min(lo, i); hi = Math.max(hi, i + 1); }
    }
    if (hi > lo) t.cost = sah();
    return hi > lo ? { lo, hi } : { lo: 0, hi: 0 };
  };
  t.needsRebuild = (factor = 1.5) => t.cost > factor * t.cost0;
  const leafItems = (o) => {
    const d = t.data, cnt = d[o + 7], out = [];
    for (let j = 0; j < cnt; j++) out.push(maxLeaf === 1 ? d[o + 3] : t.order[d[o + 3] + j]);
    return out;
  };
  t.raycast = (ro, rd, tmax = Infinity, tmin = 0) => {
    const out = []; if (!t.nodeCount) return out;
    const inv = rd.map((v) => 1 / (Math.abs(v) > 1e-12 ? v : (v < 0 ? -1e-12 : 1e-12))), d = t.data;
    const box = (i) => slab(ro, inv, [d[i * 8], d[i * 8 + 1], d[i * 8 + 2]], [d[i * 8 + 4], d[i * 8 + 5], d[i * 8 + 6]]);
    const hit = (r) => r[0] <= r[1] && r[1] >= tmin && r[0] < tmax;
    const st = []; const r0 = box(0); if (hit(r0)) st.push([0, r0]);
    while (st.length) {
      const [i, r] = st.pop(), o = i * 8;
      if (d[o + 7] > 0) {
        for (const item of leafItems(o)) {
          const b = t.boxes[item], ri = d[o + 7] > 1 ? slab(ro, inv, b.min, b.max) : r;
          if (hit(ri)) out.push({ item, t0: Math.max(ri[0], tmin), t1: ri[1] });
        }
        continue;
      }
      const a = d[o + 3], ra = box(a), rb = box(a + 1), ha = hit(ra), hb = hit(rb);
      if (ha && hb) { if (ra[0] < rb[0]) st.push([a + 1, rb], [a, ra]); else st.push([a, ra], [a + 1, rb]); }
      else if (ha) st.push([a, ra]); else if (hb) st.push([a + 1, rb]);
    }
    return out;
  };
  t.pointDistance = (p, cap = Infinity) => {
    if (!t.nodeCount) return cap;
    const d = t.data, bd = (i) => boxDist(p, [d[i * 8], d[i * 8 + 1], d[i * 8 + 2]], [d[i * 8 + 4], d[i * 8 + 5], d[i * 8 + 6]]);
    let best = cap; const st = [0];
    while (st.length) {
      const i = st.pop(), v = bd(i);
      if (v >= best) continue;
      if (d[i * 8 + 7] > 0) { for (const item of leafItems(i * 8)) { const b = t.boxes[item]; best = Math.min(best, boxDist(p, b.min, b.max)); } continue; }
      st.push(d[i * 8 + 3], d[i * 8 + 3] + 1);
    }
    return best;
  };
  t.rebuild(boxesIn);
  return t;
}

/** Bounding box of a sphere bound { center, radius }. */
export const sphereBox = (c, r) => ({ min: [c[0] - r, c[1] - r, c[2] - r], max: [c[0] + r, c[1] + r, c[2] + r] });
