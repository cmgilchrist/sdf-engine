// Determinism check for engine/motion: the frame at step n must hash the same
//   fresh run (new sim per t)  ==  scrub (one cache, t visited out of order)  ==  node worker (sim.worker.js)  ==
//   sim host playback (worker run-ahead adopted by the main thread, then local steps).
// Usage: node engine/motion/test/determinism.mjs [chase|wander|all]
// The browser half (page main thread == Web Worker == these node hashes) is determinism.html, driven by determinism-browser.mjs.
import { createSimCache } from '../timeline.js';
import { createSimHost, loadSimDef } from '../simhost.js';
import { nodeWorker } from './node-worker.mjs';
import { CASES as BASE_CASES, scrubOrder, frameHash, digestHash } from './cases.js';
export { BASE_CASES as CASES_BASE };

const CASES = { ...BASE_CASES,
  // another chase-sim.js (e.g. a patched copy): CHASE_MODULE=/path/to/chase-sim.js -> case "chaseAlt"
  ...(process.env.CHASE_MODULE ? { chaseAlt: { ...BASE_CASES.chase, args: { chaseModule: new URL(process.env.CHASE_MODULE, 'file://').href } } } : {}),
};

export async function check(name, c, log = console.log) {
  const res = { name, fresh: {}, scrub: {}, worker: {}, workerFresh: {}, host: {} };
  const t0 = performance.now();
  for (const t of c.ts) {                          // fresh: new definition + cache per t
    const def = await loadSimDef(c.module, 'default', c.args);
    const cache = createSimCache({ create: def.create, dt: def.dt, keyEvery: def.keyEvery, trackers: def.trackers || {} });
    const f = cache.frame(t, c.seed, c.params);
    res.fresh[t] = frameHash(f) + ':' + digestHash(def, cache.at(t, c.seed, c.params).sim);
  }
  const tFresh = performance.now() - t0;
  {                                                 // scrub: one cache, out of order (rewinds + forward jumps)
    const def = await loadSimDef(c.module, 'default', c.args);
    const cache = createSimCache({ create: def.create, dt: def.dt, keyEvery: def.keyEvery, trackers: def.trackers || {} });
    for (const t of scrubOrder(c.ts)) {
      const f = cache.frame(t, c.seed, c.params);
      res.scrub[t] = frameHash(f) + ':' + digestHash(def, cache.at(t, c.seed, c.params).sim);
    }
  }
  {                                                 // node worker (sim.worker.js), also scrubbed out of order
    const host = await createSimHost({ module: c.module, args: c.args, worker: nodeWorker });
    if (host.mode !== 'worker') throw new Error('node worker did not start');
    for (const t of scrubOrder(c.ts)) {
      const m = await host.frameAsync(t, c.seed, c.params, { hash: true });
      res.worker[t] = m.hash + ':' + (m.digest ?? null);
    }
    for (const t of c.ts) {
      const m = await host.frameAsync(t, c.seed, c.params, { hash: true, fresh: true });
      res.workerFresh[t] = m.hash + ':' + (m.digest ?? null);
    }
    host.close();
  }
  {                                                 // host playback: worker runs ahead, main adopts + steps locally
    const host = await createSimHost({ module: c.module, args: c.args, worker: nodeWorker, ahead: 1, every: 4 });
    const end = c.ts[c.ts.length - 1];
    const tick = 1 / 60;
    for (let k = 0; k * tick <= end + 1e-9; k++) {
      // 60 fps playback, plus the exact checkpoint steps
      const t = k * tick;
      host.at(t, c.seed, c.params);
      for (const tc of c.ts) if (tc > t - 1e-9 && tc < t + tick - 1e-9) {
        const f = host.cache.frame(tc, c.seed, c.params);
        res.host[tc] = frameHash(f) + ':' + digestHash(host.def, host.at(tc, c.seed, c.params).sim);
      }
      if (k % 4 === 0) await new Promise((r) => setTimeout(r, 1));   // let worker frames land
    }
    res.hostStats = host.stats;
    host.close();
  }
  let ok = true;
  for (const t of c.ts) {
    const v = [res.fresh[t], res.scrub[t], res.worker[t], res.host[t], res.workerFresh[t]];
    const same = v.every((x) => x === v[0]);
    if (!same) ok = false;
    log(`${name} t=${String(t).padEnd(5)} fresh ${v[0]}  scrub ${v[1] === v[0] ? '=' : v[1]}  worker ${v[2] === v[0] ? '=' : v[2]}  host ${v[3] === v[0] ? '=' : v[3]}  wfresh ${v[4] === v[0] ? '=' : v[4]}${same ? '' : '   MISMATCH'}`);
  }
  log(`${name}: ${ok ? 'PASS' : 'FAIL'} (fresh runs ${tFresh.toFixed(0)} ms; host: ${JSON.stringify(res.hostStats)})`);
  res.ok = ok;
  return res;
}

export async function runAll(which = 'all', log = console.log) {
  if (which !== 'all' && !CASES[which]) throw new Error(`unknown case ${which}`);
  const out = {};
  for (const [name, c] of Object.entries(CASES)) if (which === 'all' || which === name) out[name] = await check(name, c, log);
  return out;
}

if (import.meta.url === new URL(process.argv[1], 'file://').href) {
  const warn = console.warn; console.warn = (...a) => { if (!String(a[0]).includes('measured slope')) warn(...a); };
  const r = await runAll(process.argv[2] || 'all');
  const ok = Object.values(r).every((x) => x.ok);
  console.log(ok ? 'DETERMINISM PASS' : 'DETERMINISM FAIL');
  process.exit(ok ? 0 : 1);
}
