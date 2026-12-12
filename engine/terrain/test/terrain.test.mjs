// engine/terrain tests (node, no GPU): dirty-span uploads cover every change, op log checkpoints are bit-identical to a
// straight replay, snapshot / restore round-trips. Usage: node engine/terrain/test/terrain.test.mjs
import { createTerrain, mound, furrow, crater, splash, toHalf, createTerrainLog } from '../index.js';
import { createRng } from '../../motion/prng.js';
import { hashValue } from '../../motion/hash.js';

let fails = 0;
const ok = (c, msg) => { if (!c) { fails++; console.log('FAIL', msg); } else console.log('ok  ', msg); };
const warn = console.warn; console.warn = (...a) => { if (!String(a[0]).includes('measured slope')) warn(...a); };
const cfg = { size: [160, 128], extent: [-20, -16, 20, 16], base: { type: 'dunes', amp: 0.7, ripple: 0.015, scale: 1.15 }, maxSlope: 2.2 };

function randomOps(n, seed) {
  const r = createRng(seed), ops = [];
  for (let i = 0; i < n; i++) {
    const k = r();
    ops.push({ k: k < 0.4 ? 'mound' : k < 0.65 ? 'furrow' : k < 0.8 ? 'crater' : k < 0.92 ? 'splash' : 'decay', x: (r() - 0.5) * 44, z: (r() - 0.5) * 36, s: r() });
  }
  return ops;
}
function apply(t, op) {
  if (op.k === 'mound') { const m = mound(3 + op.s * 2, 0.5); t.add(op.x, op.z, m.radius, m.dh); }
  else if (op.k === 'furrow') t.stamp(op.x, op.z, furrow(1, op.s - 0.5, 1.6, 0.25));
  else if (op.k === 'crater') t.stamp(op.x, op.z, crater(4 + op.s * 3, 0.45, 0.07));
  else if (op.k === 'splash') t.stamp(op.x, op.z, splash(3 + op.s, 0.2, 0.05, 0.02));
  else t.decay(0.55, 0.1);
}

{ // 1. upload spans: after every flush the half mirror equals toHalf(heights) everywhere; runs cover what changed
  const t = createTerrain(cfg), [nx] = t.size;
  t.flush();
  let good = true, covered = true;
  for (const op of randomOps(300, 3)) {
    const before = t.half.slice();
    apply(t, op);
    const runs = t.flush();
    for (let k = 0; k < t.half.length; k++) {
      if (t.half[k] !== toHalf(t.heights[k])) good = false;
      if (t.half[k] !== before[k]) {
        const i = k % nx, j = (k / nx) | 0;
        if (!runs.some((r) => j >= r[0] && j < r[1] && i >= r[2] && i < r[3])) covered = false;
      }
    }
  }
  ok(good, 'flush: half mirror == toHalf(heights) after every op (dirty column spans)');
  ok(covered, 'flush: every changed texel lies inside a returned [y0, y1, x0, x1) run');
}
{ // 2. op log: random seeks (checkpoints + partial replays) == straight replay, bit for bit
  const ops = randomOps(400, 11);
  const ref = createTerrain(cfg), hashes = [hashValue(ref.heights, ref.minHeight, ref.maxHeight)];
  for (const op of ops) { apply(ref, op); hashes.push(hashValue(ref.heights, ref.minHeight, ref.maxHeight)); }
  const t = createTerrain(cfg), log = createTerrainLog(t, apply, { checkpointEvery: 32 });
  log.sync(ops.slice(0, 200));
  const r = createRng(5);
  let same = true;
  for (let i = 0; i < 60; i++) {
    const target = Math.floor(r() * (ops.length + 1));
    log.seek(target, ops);
    if (hashValue(t.heights, t.minHeight, t.maxHeight) !== hashes[target]) { same = false; console.log('  seek', target, 'differs'); }
  }
  ok(same, `op log: 60 random seeks == straight replay (checkpoints ${log.checkpoints}, ops applied ${log.stats.applied}, restores ${log.stats.restored})`);
  // transfer between two terrains (worker -> page)
  const t2 = createTerrain(cfg), log2 = createTerrainLog(t2, apply);
  log2.importState(log.exportState());
  ok(hashValue(t2.heights) === hashValue(t.heights) && log2.cursor === log.cursor, 'op log: exportState / importState moves the heightfield');
}
{ // 3. snapshot / restore round trip
  const t = createTerrain(cfg);
  for (const op of randomOps(50, 2)) apply(t, op);
  const s = t.snapshot(), h = hashValue(t.heights);
  for (const op of randomOps(50, 9)) apply(t, op);
  t.restore(s);
  ok(hashValue(t.heights) === h, 'snapshot / restore round trip');
}
console.log(fails ? `TERRAIN TESTS FAIL (${fails})` : 'TERRAIN TESTS PASS');
process.exit(fails ? 1 : 0);
