// Sculpture field: culled distance matches the full loop, and a coarse brick map stays conservative.
//   node examples/bricks/field.test.mjs
import { bakeBrickMap, sampleBrick } from '../../bricks/index.js';
import { hash01, hashU32, makeField } from './field.js';

let fails = 0;
const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) fails++; };

ok(hashU32(1) === hashU32(1) && hash01(1) >= 0 && hash01(1) < 1, `hash01(1) = ${hash01(1)}`);
ok(hash01(1) !== hash01(2), 'hash mixes the seed');

const field = makeField({ cols: 4, rows: 3, spacing: 2.6 });
ok(field.count === 12, `count ${field.count}`);
let worst = 0;
let n = 0;
for (let i = 0; i < 80; i++) {
  const x = -6 + (i % 10) * 1.3;
  const y = -0.2 + ((i * 3) % 7) * 0.35;
  const z = -5 + ((i * 5) % 9) * 1.1;
  const a = field.evalFast(x, y, z);
  const b = field.evalNaive(x, y, z);
  worst = Math.max(worst, Math.abs(a - b));
  n++;
}
ok(worst < 1e-6, `fast matches naive on ${n} points (max |d| ${worst.toExponential(2)})`);

const t0 = Date.now();
const map = bakeBrickMap(field, {
  bounds: field.bounds, voxel: 0.28, brick: 8, apron: 1, bits: 8, levels: 2,
  lip: 1, bandVoxels: 6, guard: 1e-5, pad: 1,
});
console.log(`bake ${(Date.now() - t0)} ms  near ${map.stats.near}  gpu ${map.stats.gpuBytes}  E ${map.stats.maxInterpError.toFixed(4)}`);

let over = -Infinity;
let under = Infinity;
let checked = 0;
for (let i = 0; i < 300; i++) {
  const x = field.bounds.min[0] + ((i * 17) % 100) / 100 * (field.bounds.max[0] - field.bounds.min[0]);
  const y = field.bounds.min[1] + ((i * 29) % 100) / 100 * (field.bounds.max[1] - field.bounds.min[1]);
  const z = field.bounds.min[2] + ((i * 47) % 100) / 100 * (field.bounds.max[2] - field.bounds.min[2]);
  const e = field.evalFast(x, y, z);
  if (e < -1e-3) continue;
  const s = sampleBrick(map, x, y, z, { lod: false });
  over = Math.max(over, s - e);
  under = Math.min(under, s - e);
  checked++;
}
ok(checked > 50, `checked ${checked} outside points`);
ok(over <= 1e-3, `brick never overestimates (worst ${over.toExponential(2)})`);
ok(under > -20, `coarse skip stays finite (worst under ${under.toExponential(2)})`);
ok(field.glslLive.includes('fieldSlow') && field.glslBake.includes('brkField'), 'glsl exports both fields');

if (fails) { console.log(`${fails} failed`); process.exit(1); }
console.log('all passed');
