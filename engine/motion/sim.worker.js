// Web Worker sim host (engine/motion). Runs the SAME sim definition module and the same createSimCache as the page, node
// and offline video; the page adopts the snapshots it posts (simhost.js). Also runs under node worker_threads through
// test/node-worker.mjs, which provides self / postMessage, so this file is the one code path everywhere.
//
// Messages in:  { type: 'init', module, export, args }                  -> { type: 'ready', dt, keyN }
//               { type: 'frame', id, t, seed, params, hash, fresh }      -> { type: 'frame', id, frame, hash?, digest? }
//                 (fresh: rebuild the sim from t = 0 first, like a new process would)
//               { type: 'ahead', seq, t0, t1, every, seed, params, ext } -> { type: 'frame', seq, frame } per `every` steps
//                 (ext: the first frame also carries def.external state, e.g. the heightfield, for a seek landing)
//               { type: 'stop' }                                         (cancel run-ahead)
import { createSimCache } from './timeline.js';
import { hashValue } from './hash.js';

const scope = globalThis.self || globalThis;
let def = null, cache = null, job = null, initErr = null;
const queue = [];
let busy = false;

function runAhead() {
  if (!job) return;
  const end = performance.now() + 8;   // yield every ~8 ms so a newer request can replace this one
  const { seed, params, every, seq } = job;
  if (job.first) {                     // the landing frame (seek target, snapped to the grid) goes out first
    job.first = false;
    scope.postMessage({ type: 'frame', seq, frame: cache.frame(cache.step * cache.dt, seed, params, { ext: job.ext }) });
    job.ext = false;
  }
  while (job && performance.now() < end) {
    const n = cache.step;
    const next = Math.floor(n / every) * every + every;
    if (next * cache.dt > job.t1 + 1e-9) { job = null; break; }
    const f = cache.frame(next * cache.dt, seed, params, { ext: job.ext });
    job.ext = false;
    scope.postMessage({ type: 'frame', seq, frame: f });
  }
  if (job) setTimeout(runAhead, 0);
}

async function handle(m) {
  if (m.type === 'init') {
    try {
      const mod = await import(m.module);
      const make = mod[m.export || 'default'];
      def = typeof make === 'function' ? await make(m.args || {}) : make;
      cache = createSimCache({ create: def.create, dt: def.dt, keyEvery: def.keyEvery, trackers: def.trackers || {}, external: def.external || null });
      scope.postMessage({ type: 'ready', dt: cache.dt, keyN: cache.keyN });
    } catch (e) { initErr = e; scope.postMessage({ type: 'error', message: String(e?.stack || e) }); }
    return;
  }
  if (!cache) { scope.postMessage({ type: 'error', id: m.id, message: String(initErr || 'not initialised') }); return; }
  if (m.type === 'frame') {
    job = null;
    if (m.fresh) cache.clear();
    const f = cache.frame(m.t, m.seed, m.params, { ext: !!m.ext });
    const out = { type: 'frame', id: m.id, frame: f };
    if (m.hash) {
      out.hash = hashValue({ n: f.n, sim: f.sim, track: f.track });
      if (def.digest) out.digest = hashValue(def.digest(cache.at(m.t, m.seed, m.params).sim));
    }
    scope.postMessage(out);
  } else if (m.type === 'ahead') {
    const restart = !job;
    job = { seq: m.seq, t1: m.t1, every: Math.max(1, m.every | 0), seed: m.seed, params: m.params, ext: !!m.ext, first: !!m.ext };
    // a seek lands exactly on t0 (rewinding if needed); playback run-ahead keeps any position already in [t0, t1]
    const cur = cache.step * cache.dt, sameRun = cache.sig === JSON.stringify([m.seed, m.params]);
    if (m.ext || !sameRun || cur < m.t0 - 1e-9 || cur > m.t1 + 1e-9) cache.at(Math.min(m.t0, Math.max(0, m.t1)), m.seed, m.params);
    if (restart) setTimeout(runAhead, 0);
  } else if (m.type === 'stop') job = null;
}

// strictly in order (init is async)
scope.onmessage = (e) => {
  queue.push(e.data);
  if (busy) return;
  busy = true;
  (async () => { while (queue.length) await handle(queue.shift()); busy = false; })();
};
