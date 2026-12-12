// Run motion/sim.worker.js under node worker_threads with a Web-Worker-shaped surface on both sides, so node tests and
// offline tools use the exact worker code the browser runs.  createSimHost({ ..., worker: nodeWorker })
import { Worker, isMainThread, parentPort } from 'node:worker_threads';

if (!isMainThread && parentPort) {
  globalThis.self = globalThis;
  globalThis.postMessage = (m) => parentPort.postMessage(m);
  parentPort.on('message', (m) => globalThis.self.onmessage?.({ data: m }));
  await import('../sim.worker.js');
}

export function nodeWorker() {
  const w = new Worker(new URL(import.meta.url));
  const shim = {
    onmessage: null, onerror: null,
    postMessage: (m) => w.postMessage(m),
    terminate: () => w.terminate(),
  };
  w.on('message', (m) => shim.onmessage?.({ data: m }));
  w.on('error', (e) => shim.onerror?.(e));
  return shim;
}
