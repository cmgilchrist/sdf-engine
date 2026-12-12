// Depth sort for painter's algorithm. Visible splats are quantized to 16-bit view depth and counting-sorted
// front to back (two 8-bit passes). 16 bits over 0.05..200 m is ~3 mm, which is plenty for alpha order.
// A full sort is cheap enough to run in a worker every frame; the compositor keeps the previous order
// until the new one arrives (incremental: one sort in flight, tiny motions skipped).
// bitonicSort is the same compare the GPU sort shader runs, tested here on the CPU.
import { transformPoint } from './transform.js';

const NEAR = 0.05, FAR = 200;

function radix16(order, n, keys, scratch) {
  const hist = new Uint32Array(256);
  let src = order, dst = scratch;
  for (let shift = 0; shift < 16; shift += 8) {
    hist.fill(0);
    for (let i = 0; i < n; i++) hist[(keys[src[i]] >>> shift) & 255]++;
    let sum = 0;
    for (let b = 0; b < 256; b++) { const c = hist[b]; hist[b] = sum; sum += c; }
    for (let i = 0; i < n; i++) {
      const id = src[i];
      dst[hist[(keys[id] >>> shift) & 255]++] = id;
    }
    const t = src; src = dst; dst = t;
  }
  if (src !== order) order.set(src.subarray(0, n));
  return order;
}

export function createSorter() {
  let keys = new Uint16Array(0);
  let vis = new Uint32Array(0);
  let scratch = new Uint32Array(0);
  return {
    // cloud: { pos, scale, rot, count }. transform from makeTransform. camera: { pos, right, up, back, tan, aspect }.
    sort(cloud, transform, camera) {
      const n = cloud.count | 0;
      if (keys.length < n) keys = new Uint16Array(n);
      if (vis.length < n) vis = new Uint32Array(n);
      if (scratch.length < n) scratch = new Uint32Array(n);
      const pos = cloud.pos, scale = cloud.scale;
      const sw = Math.max(transform.scale[0], transform.scale[1], transform.scale[2]);
      const cp = camera.pos, r = camera.right, u = camera.up, b = camera.back;
      const tan = camera.tan, aspect = camera.aspect;
      let nVis = 0;
      for (let i = 0; i < n; i++) {
        const p = transformPoint(transform, [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]]);
        const dx = p[0] - cp[0], dy = p[1] - cp[1], dz = p[2] - cp[2];
        const x = dx * r[0] + dy * r[1] + dz * r[2];
        const y = dx * u[0] + dy * u[1] + dz * u[2];
        const z = -(dx * b[0] + dy * b[1] + dz * b[2]);
        if (z <= NEAR || z >= FAR) continue;
        const ext = Math.max(scale[i * 3], scale[i * 3 + 1], scale[i * 3 + 2]) * sw * 3;
        const margin = ext / (z * tan) + 0.05;
        if (Math.abs(x / (z * aspect * tan)) > 1 + margin) continue;
        if (Math.abs(y / (z * tan)) > 1 + margin) continue;
        keys[i] = Math.min(65534, Math.max(0, ((z - NEAR) / (FAR - NEAR)) * 65534)) | 0;
        vis[nVis++] = i;
      }
      if (nVis > 1) radix16(vis, nVis, keys, scratch);
      const order = new Uint32Array(nVis);
      if (nVis) order.set(vis.subarray(0, nVis));
      return { order, count: nVis };
    },
  };
}

// Parallel bitonic step shared with gpu-sort.js. keys is a number array, n is a power of two.
// Returns the permutation (indices) that sorts keys ascending.
export function bitonicSort(keys) {
  const n = keys.length;
  const idx = new Uint32Array(n);
  const next = new Uint32Array(n);
  for (let i = 0; i < n; i++) idx[i] = i;
  for (let k = 2; k <= n; k <<= 1) {
    for (let j = k >> 1; j > 0; j >>= 1) {
      for (let i = 0; i < n; i++) {
        const partner = i ^ j;
        const ia = idx[i], ib = idx[partner];
        const a = keys[ia], b = keys[ib];
        const ascending = (i & k) === 0;
        const wantLower = (i < partner) === ascending;
        const iIsLower = a < b || (a === b && ia <= ib);
        next[i] = wantLower === iIsLower ? ia : ib;
      }
      idx.set(next);
    }
  }
  return idx;
}
