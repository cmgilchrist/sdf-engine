// Static AABB BVH (binned SAH) over instance boxes, flattened for GPU traversal.
// Node layout (2 texels): [min.xyz, leftOrFirst] [max.xyz, count]
//   count == 0 -> internal node, children at leftOrFirst and leftOrFirst+1
//   count  > 0 -> leaf, items [leftOrFirst, leftOrFirst+count) in the reordered item list

const BINS = 12;
const MAX_LEAF = 2;

function area(mn, mx) {
  const dx = Math.max(mx[0] - mn[0], 0), dy = Math.max(mx[1] - mn[1], 0), dz = Math.max(mx[2] - mn[2], 0);
  return dx * dy + dy * dz + dz * dx;
}

/**
 * @param {{min:number[], max:number[]}[]} boxes
 * @param {number} nodeBase  global index of the first node (children indices are global)
 * @param {number} itemBase  global index of the first item
 * @returns {{nodes:number[][], order:number[]}} nodes: [minx,miny,minz,leftOrFirst,maxx,maxy,maxz,count]
 */
export function buildBVH(boxes, nodeBase = 0, itemBase = 0) {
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

  // iterative build with explicit stack so huge assemblies don't recurse deeply
  nodes.push(null);
  const stack = [[0, 0, n]];
  while (stack.length) {
    const [ni, s, e] = stack.pop();
    const [mn, mx] = bounds(s, e);
    const count = e - s;
    let split = -1;
    if (count > MAX_LEAF) {
      // centroid bounds
      const cmn = [Infinity, Infinity, Infinity], cmx = [-Infinity, -Infinity, -Infinity];
      for (let i = s; i < e; i++) {
        const c = cent[order[i]];
        for (let k = 0; k < 3; k++) { cmn[k] = Math.min(cmn[k], c[k]); cmx[k] = Math.max(cmx[k], c[k]); }
      }
      let best = Infinity, bestAxis = -1, bestBin = -1;
      for (let axis = 0; axis < 3; axis++) {
        const ext = cmx[axis] - cmn[axis];
        if (ext <= 1e-9) continue;
        const bins = Array.from({ length: BINS }, () => ({ n: 0, mn: [Infinity, Infinity, Infinity], mx: [-Infinity, -Infinity, -Infinity] }));
        for (let i = s; i < e; i++) {
          const id = order[i];
          const bi = Math.min(BINS - 1, Math.floor(((cent[id][axis] - cmn[axis]) / ext) * BINS));
          const bin = bins[bi]; bin.n++;
          for (let k = 0; k < 3; k++) { bin.mn[k] = Math.min(bin.mn[k], boxes[id].min[k]); bin.mx[k] = Math.max(bin.mx[k], boxes[id].max[k]); }
        }
        // sweep
        const leftA = [], leftN = [];
        let lmn = [Infinity, Infinity, Infinity], lmx = [-Infinity, -Infinity, -Infinity], ln = 0;
        for (let b = 0; b < BINS - 1; b++) {
          ln += bins[b].n;
          for (let k = 0; k < 3; k++) { lmn[k] = Math.min(lmn[k], bins[b].mn[k]); lmx[k] = Math.max(lmx[k], bins[b].mx[k]); }
          leftA[b] = ln ? area(lmn, lmx) : 0; leftN[b] = ln;
        }
        let rmn = [Infinity, Infinity, Infinity], rmx = [-Infinity, -Infinity, -Infinity], rn = 0;
        for (let b = BINS - 1; b > 0; b--) {
          rn += bins[b].n;
          for (let k = 0; k < 3; k++) { rmn[k] = Math.min(rmn[k], bins[b].mn[k]); rmx[k] = Math.max(rmx[k], bins[b].mx[k]); }
          const cost = leftA[b - 1] * leftN[b - 1] + (rn ? area(rmn, rmx) * rn : 0);
          if (leftN[b - 1] > 0 && rn > 0 && cost < best) { best = cost; bestAxis = axis; bestBin = b; }
        }
      }
      if (bestAxis >= 0) {
        const ext = cmx[bestAxis] - cmn[bestAxis];
        // partition
        let i = s, j = e - 1;
        while (i <= j) {
          const c = cent[order[i]][bestAxis];
          const bi = Math.min(BINS - 1, Math.floor(((c - cmn[bestAxis]) / ext) * BINS));
          if (bi < bestBin) i++;
          else { const t = order[i]; order[i] = order[j]; order[j] = t; j--; }
        }
        split = i;
      } else {
        // all centroids coincide: median split
        split = (s + e) >> 1;
      }
      if (split <= s || split >= e) split = (s + e) >> 1;
    }
    if (split < 0) {
      nodes[ni] = [mn[0], mn[1], mn[2], itemBase + s, mx[0], mx[1], mx[2], count];
    } else {
      const li = nodes.length;
      nodes.push(null, null);
      nodes[ni] = [mn[0], mn[1], mn[2], nodeBase + li, mx[0], mx[1], mx[2], 0];
      stack.push([li + 1, split, e]);
      stack.push([li, s, split]);
    }
  }
  return { nodes, order };
}
