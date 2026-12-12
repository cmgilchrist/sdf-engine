// Sim host (engine/motion): one deterministic fixed-step sim, run in a Web Worker when available, adopted by the page.
//
// A sim DEFINITION is an ES module whose export (default) is  defineSim(args) -> { create(seed, params), dt?, keyEvery?,
// trackers?, digest?(sim), external?: { snapshot(sim), restore(sim, data) } }  (external = state kept outside the sim
// snapshot, e.g. a stamped terrain via engine/terrain/oplog.js: shipped with seek frames so the page does not rebuild it)  (plain-data snapshots, see sim.js / timeline.js). The page, the worker (sim.worker.js), node and
// offline video all import that module and run it through createSimCache, so the frame at step n is bit-identical
// everywhere (verify with hashValue, test/determinism.mjs).
//
//   const host = await createSimHost({ module: new URL('./chase.sim.js', import.meta.url).href, args: {} });
//   onFrame(ctx): const f = host.at(ctx.t, seed, params);   // sync, always exact: { t, step, sim, state, track }
//   host.seek(t) on a scrub: the worker steps there in the background, the page adopts its snapshot when it lands.
//
// How the worker helps: while playing, the worker runs `ahead` seconds in front of the playhead and posts a snapshot every
// `every` steps; at(t) adopts the newest one at or before t and steps the (few) remaining steps locally. A long seek is
// stepped in the worker, not on the page. Without a worker (node, file://, an error) at(t) steps locally: same result.
import { createSimCache } from './timeline.js';

export async function loadSimDef(module, exportName = 'default', args = {}) {
  const mod = await import(module);
  const make = mod[exportName];
  return typeof make === 'function' ? await make(args) : make;
}

/**
 * @param {object} o
 * @param {string} o.module   absolute URL (or path in node) of the sim definition module
 * @param {string} [o.export] export name (default 'default')
 * @param {object} [o.args]   plain data passed to defineSim in both threads
 * @param {'auto'|boolean|Function} [o.worker] 'auto' (default): a module Web Worker when `Worker` exists; false: local only;
 *                            a function () => Worker-like ({ postMessage, onmessage, terminate }) for node / tests
 * @param {number} [o.ahead]  seconds of run-ahead while playing (default 1)
 * @param {number} [o.every]  worker snapshot interval in steps (default 4 = 1/30 s at 120 Hz; keyN should be a multiple)
 */
export async function createSimHost({ module, export: exportName = 'default', args = {}, worker = 'auto', ahead = 1, every = 4, def = null } = {}) {
  def = def || await loadSimDef(module, exportName, args);
  const cache = createSimCache({ create: def.create, dt: def.dt, keyEvery: def.keyEvery, trackers: def.trackers || {}, external: def.external || null });
  const frames = new Map();          // step -> worker frame (current sig only), bounded
  const pending = new Map();         // id -> resolve
  let w = null, ready = null, mode = 'local', seq = 0, id = 0, aheadTo = -1, lastSig = null;
  const stats = { posted: 0, received: 0, adopted: 0 };

  function onMessage(m) {
    if (m.type === 'frame') {
      stats.received++;
      if (m.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      const f = m.frame;
      if (f && f.sig === cache.sig) {
        frames.set(f.n, f);
        if (frames.size > 512) frames.delete(frames.keys().next().value);
      }
    } else if (m.type === 'error') {
      console.warn('simhost: worker error, running locally', m.message);
      if (m.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      if (mode !== 'worker') return;
      mode = 'local'; try { w.terminate(); } catch {} w = null;
    }
  }
  if (worker) {
    try {
      if (typeof worker === 'function') w = worker();
      else if (typeof Worker === 'function') w = new Worker(new URL('./sim.worker.js', import.meta.url), { type: 'module' });
    } catch (e) { console.warn('simhost: no worker', e); w = null; }
    if (w) {
      ready = new Promise((res, rej) => {
        w.onmessage = (e) => {
          const m = e.data ?? e;
          if (m.type === 'ready') { mode = 'worker'; res(m); return; }
          if (m.type === 'error' && mode !== 'worker') { console.warn('simhost: worker init failed, running locally', m.message); try { w.terminate(); } catch {} w = null; res(null); return; }
          onMessage(m);
        };
        w.onerror = (e) => { if (mode !== 'worker') { console.warn('simhost: worker failed, running locally', e?.message || e); w = null; res(null); } };
      });
      w.postMessage({ type: 'init', module, export: exportName, args });
      await ready;
    }
  }

  function post(m) { if (w && mode === 'worker') { w.postMessage(m); stats.posted++; return true; } return false; }

  // newest worker frame at or before `target` that is closer than where the local cache is
  function adoptBest(t, seed, params) {
    if (!frames.size) return;
    const target = cache.stepOf(t);
    let best = null;
    // with external state (a stamped terrain), a frame without it is only worth adopting close ahead of the page (the page
    // would rebuild that state over the gap); seek landings carry it
    const near = def.external ? cache.keyN : Infinity;
    for (const [n, f] of frames) {
      if (n > target || (best && n <= best.n)) continue;
      if (!f.ext && (n < cache.step || n - cache.step > near)) continue;
      best = f;
    }
    if (best && cache.adopt(best, t, seed, params)) stats.adopted++;
    for (const n of [...frames.keys()]) if (n <= cache.step) frames.delete(n);   // consumed / behind the playhead
  }

  const host = {
    get mode() { return mode; },
    get dt() { return cache.dt; },
    get stats() { return { ...stats, cache: cache.stats, buffered: frames.size }; },
    cache, def,
    /** Exact frame at t (sync). Uses worker snapshots when they are closer than stepping locally. */
    at(t, seed = 0, params = {}) {
      const sig = JSON.stringify([seed, params]);
      if (sig !== lastSig) { lastSig = sig; frames.clear(); aheadTo = -1; cache.at(0, seed, params); }
      if (mode === 'worker') {
        adoptBest(t, seed, params);
        // keep the worker `ahead` seconds in front of the playhead
        if (ahead > 0 && t + ahead * 0.5 > aheadTo) {
          aheadTo = t + ahead;
          post({ type: 'ahead', seq: ++seq, t0: Math.max(t, cache.step * cache.dt), t1: aheadTo, every, seed, params });
        }
      }
      return cache.at(t, seed, params);
    },
    /** Scrub: let the worker step to t (and `ahead` past it); the next at(t) adopts it. Local mode: no-op. */
    seek(t, seed = 0, params = {}) {
      const sig = JSON.stringify([seed, params]);
      if (sig !== lastSig) { lastSig = sig; frames.clear(); cache.at(0, seed, params); }
      aheadTo = t + ahead;
      // snap t down to the snapshot grid so the landing frame is adoptable
      const t0 = Math.floor(cache.stepOf(t) / every) * every * cache.dt;
      return post({ type: 'ahead', seq: ++seq, t0, t1: aheadTo, every, seed, params, ext: true });
    },
    /** Worker-side frame at t (+ its hashes when hash = true); local fallback computes it here. For tests and video. */
    frameAsync(t, seed = 0, params = {}, { hash = false, fresh = false, ext = false } = {}) {
      if (mode !== 'worker') return Promise.resolve({ type: 'frame', frame: cache.frame(t, seed, params, { ext }), local: true });
      return new Promise((res) => { const k = ++id; pending.set(k, res); post({ type: 'frame', id: k, t, seed, params, hash, fresh, ext }); });
    },
    close() { post({ type: 'stop' }); try { w?.terminate(); } catch {} w = null; mode = 'local'; },
  };
  return host;
}
