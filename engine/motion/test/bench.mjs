// engine/motion + terrain micro-bench (node): chase step cost, snapshot size / clone cost, scrub cost (keyframe cache),
// main-thread blocking for a long seek with and without the worker host, terrain upload texels (rows vs rect).
// Usage: node engine/motion/test/bench.mjs   (CHASE_MODULE=<chase-sim.js copy> to bench another chase)
import { createSimCache } from '../timeline.js';
import { createSimHost, loadSimDef } from '../simhost.js';
import { nodeWorker } from './node-worker.mjs';
import { CASES } from './cases.js';
const warn = console.warn; console.warn = (...a) => { if (!String(a[0]).includes('measured slope')) warn(...a); };
const c = { ...CASES.chase, args: process.env.CHASE_MODULE ? { chaseModule: new URL(process.env.CHASE_MODULE, 'file://').href } : {} };
const now = () => performance.now();
const def = await loadSimDef(c.module, 'default', c.args);
const cache = createSimCache({ create: def.create, dt: def.dt, keyEvery: def.keyEvery, trackers: def.trackers });
let t0 = now(); cache.at(24, c.seed, c.params); const full = now() - t0;
const steps = cache.step;
const snap = cache.frame(24, c.seed, c.params);
const bytes = JSON.stringify(snap).length;
t0 = now(); for (let i = 0; i < 50; i++) structuredClone(snap); const cloneMs = (now() - t0) / 50;
// scrub: random t, measured per call (keyframe cache warm)
let worst = 0, sum = 0; const r = (() => { let a = 7; return () => (a = (a * 16807) % 2147483647) / 2147483647; })();
for (let i = 0; i < 40; i++) { const t = r() * 24; t0 = now(); cache.at(t, c.seed, c.params); const d = now() - t0; worst = Math.max(worst, d); sum += d; }
// terrain uploads over a forward play at 60 fps
const d2 = await loadSimDef(c.module, 'default', c.args);
const c2 = createSimCache({ create: d2.create, dt: d2.dt, keyEvery: d2.keyEvery, trackers: d2.trackers });
const sr = { textures2d: { terHeight: 1 }, uniforms: { terHeightRange: 1, terHeightSlope: 1 }, setTexture() {}, setUniform() {} };
c2.at(0, c.seed, c.params); d2.terrain.upload(sr);
let rows = 0, texels = 0, frames = 0;
for (let k = 1; k <= 24 * 60; k++) { c2.at(k / 60, c.seed, c.params); d2.terrain.upload(sr); rows += d2.terrain.lastUpload.rows; texels += d2.terrain.lastUpload.texels; frames++; }
// long seek 0 -> 20 s: main-thread time, local vs worker host (worker steps, page adopts)
const local = await createSimHost({ module: c.module, args: c.args, worker: false });
local.at(0, c.seed, c.params); t0 = now(); local.at(20, c.seed, c.params); const seekLocal = now() - t0;
const wh = await createSimHost({ module: c.module, args: c.args, worker: nodeWorker });
wh.at(0, c.seed, c.params); wh.seek(20, c.seed, c.params);
let mainMs = 0, waited = 0; t0 = now();
while (!wh.stats.buffered && now() - t0 < 20000) await new Promise((res) => setTimeout(res, 5));
waited = now() - t0;
const t1 = now(); wh.at(20, c.seed, c.params); mainMs = now() - t1;
wh.close();
const nx = d2.terrain.size[0];
console.log(JSON.stringify({
  chase: { steps, msPerStep: +(full / steps).toFixed(4), snapshotKB: +(bytes / 1024).toFixed(1), cloneMs: +cloneMs.toFixed(3),
    scrubMsAvg: +(sum / 40).toFixed(2), scrubMsWorst: +worst.toFixed(2), keyframes: cache.keyframes },
  terrainUpload: { frames, rowsPerFrame: +(rows / frames).toFixed(1), texelsFullRows: rows * nx, texelsRect: texels, rectRatio: +(texels / (rows * nx)).toFixed(3) },
  seek0to20: { localMainThreadMs: +seekLocal.toFixed(1), workerMainThreadMs: +mainMs.toFixed(1), workerLatencyMs: +waited.toFixed(0) },
}, null, 1));
process.exit(0);
