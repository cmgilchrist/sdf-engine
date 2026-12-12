// Incremental depth sort off the render thread. The cloud is posted once (transferred copy); each sort
// request is a camera and a transform. The previous order stays on the GPU until this result arrives.
import { createSorter } from './sort.js';

const sorter = createSorter();
let cloud = null;

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'cloud') {
    cloud = { pos: m.pos, scale: m.scale, rot: m.rot, count: m.count | 0 };
    return;
  }
  if (m.type !== 'sort' || !cloud) return;
  const t0 = performance.now();
  const r = sorter.sort(cloud, m.transform, m.camera);
  self.postMessage({ type: 'order', order: r.order, count: r.count, gen: m.gen, ms: performance.now() - t0 }, [r.order.buffer]);
};
