// Sculpture field: the grid-local fields match the full loop inside their validity bands, every
// sculpture stays inside its cell bound, the field is Lipschitz 1, and a coarse brick map stays
// conservative.
//   node examples/bricks/field.test.mjs
import { bakeBrickMap, sampleBrick } from '../../bricks/index.js';
import { DEFAULTS, KINDS, hash01, hashU32, makeField } from './field.js';

let fails = 0;
const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) fails++; };

// Deterministic uniform [0, 1).
let seed = 12345;
const rnd = () => { seed = hashU32(seed + 0x9e3779b9); return seed / 4294967296; };

ok(hashU32(1) === hashU32(1) && hash01(1) >= 0 && hash01(1) < 1, `hash01(1) = ${hash01(1)}`);
ok(hash01(1) !== hash01(2), 'hash mixes the seed');
ok(DEFAULTS.cols * DEFAULTS.rows >= 400, `default scene has ${DEFAULTS.cols * DEFAULTS.rows} sculptures`);

for (const cfg of [{ cols: 9, rows: 7, spacing: 2.8 }, { cols: 3, rows: 2, spacing: 2.4 }, { cols: 5, rows: 4, spacing: 1.7 }]) {
  const field = makeField(cfg);
  const tag = `${cfg.cols}x${cfg.rows}@${cfg.spacing}`;
  ok(field.count === cfg.cols * cfg.rows, `${tag}: count ${field.count}`);
  ok(field.bound < field.spacing / 2 - 0.3 * field.scale + 1e-6, `${tag}: bound ${field.bound.toFixed(3)} < spacing / 2 - 0.3 * scale`);
  const b = field.bounds;
  let worstFast = 0, worstNear = 0, inNear = 0, inFast = 0, capBad = 0;
  const N = 6000;
  for (let i = 0; i < N; i++) {
    // Slightly past the bounds on every side so the slab margin and the clamps are covered.
    const x = b.min[0] - 1 + rnd() * (b.max[0] - b.min[0] + 2);
    const y = b.min[1] - 0.5 + rnd() * (b.max[1] - b.min[1] + 2.5);
    const z = b.min[2] - 1 + rnd() * (b.max[2] - b.min[2] + 2);
    const f = field.evalNaive(x, y, z);
    const fast = field.evalFast(x, y, z);
    const near = field.evalNear(x, y, z);
    // fieldFast is min(f, capFast) everywhere, fieldNear is min(f, capNear) everywhere.
    worstFast = Math.max(worstFast, Math.abs(fast - Math.min(f, field.capFast)));
    worstNear = Math.max(worstNear, Math.abs(near - Math.min(f, field.capNear)));
    if (f < field.capFast) inFast++;
    if (f < field.capNear) inNear++;
    if (fast > f + 1e-9 || near > f + 1e-9) capBad++;
  }
  ok(worstFast < 1e-9, `${tag}: 3x3 == min(naive, ${field.capFast.toFixed(3)}) on ${N} points, ${inFast} in band (max ${worstFast.toExponential(2)})`);
  ok(worstNear < 1e-9, `${tag}: 2x2 == min(naive, ${field.capNear.toFixed(3)}) on ${N} points, ${inNear} in band (max ${worstNear.toExponential(2)})`);
  ok(capBad === 0, `${tag}: neither local field overestimates`);
  ok(inNear > N / 4, `${tag}: enough points inside the near band (${inNear})`);

  // Every sculpture stays inside its cylinder (radius bound around the grid centre) and below top.
  let escape = Infinity;
  const kinds = new Set();
  for (let r = 0; r < cfg.rows; r++) {
    for (let c = 0; c < cfg.cols; c++) {
      const i = r * cfg.cols + c;
      kinds.add(field.instances[i].kind);
      const gx = (c - (cfg.cols - 1) / 2) * cfg.spacing, gz = (r - (cfg.rows - 1) / 2) * cfg.spacing;
      // Only this cell contributes if the neighbours respect their own bounds, so probing the full
      // field on the cylinder (above the slab) and on the top disc is a per-cell containment check.
      for (let k = 0; k < 48; k++) {
        const a = (k / 48) * Math.PI * 2;
        for (let j = 1; j <= 12; j++) {
          const y = (j / 12) * field.top;
          const d = field.evalNaive(gx + Math.cos(a) * field.bound, y, gz + Math.sin(a) * field.bound);
          escape = Math.min(escape, d);
        }
        const rr = field.bound * ((k % 6) / 6);
        escape = Math.min(escape, field.evalNaive(gx + Math.cos(a) * rr, field.top, gz + Math.sin(a) * rr));
      }
    }
  }
  ok(escape > 0.005 * field.scale, `${tag}: sculptures stay inside their cell bound (closest ${escape.toFixed(4)} m)`);
  if (field.count >= 60) ok(kinds.size === KINDS, `${tag}: all ${KINDS} kinds present (${kinds.size})`);

  // Lipschitz 1 along random short segments.
  let lip = 0;
  for (let i = 0; i < 4000; i++) {
    const x = b.min[0] + rnd() * (b.max[0] - b.min[0]);
    const y = -0.1 + rnd() * (b.max[1] + 0.1);
    const z = b.min[2] + rnd() * (b.max[2] - b.min[2]);
    const dx = (rnd() - 0.5) * 0.2, dy = (rnd() - 0.5) * 0.2, dz = (rnd() - 0.5) * 0.2;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-4) continue;
    lip = Math.max(lip, Math.abs(field.evalFast(x + dx, y + dy, z + dz) - field.evalFast(x, y, z)) / len);
  }
  ok(lip <= 1 + 1e-6, `${tag}: Lipschitz estimate ${lip.toFixed(6)} <= 1`);

  // The id helper agrees with the field.
  let idBad = 0;
  for (let i = 0; i < 500; i++) {
    const x = b.min[0] + rnd() * (b.max[0] - b.min[0]);
    const y = rnd() * 1.2;
    const z = b.min[2] + rnd() * (b.max[2] - b.min[2]);
    const f = field.evalNaive(x, y, z);
    if (f >= field.capNear) continue;
    const id = field.idAt(x, y, z);
    if (Math.abs(id.d - f) > 1e-9 || id.cell < -1 || id.cell >= field.count) idBad++;
  }
  ok(idBad === 0, `${tag}: idAt distance matches`);
}

const field = makeField({ cols: 4, rows: 3, spacing: 2.6 });
const t0 = Date.now();
const map = bakeBrickMap(field, {
  bounds: field.bounds, voxel: 0.28, brick: 8, apron: 1, bits: 8, levels: 2,
  lip: 1, bandVoxels: 6, guard: 1e-5, pad: 1,
});
console.log(`bake ${(Date.now() - t0)} ms  near ${map.stats.near}  gpu ${map.stats.gpuBytes}  E ${map.stats.maxInterpError.toFixed(4)}`);

let over = -Infinity;
let under = Infinity;
let checked = 0;
for (let i = 0; i < 3000; i++) {
  const x = field.bounds.min[0] + rnd() * (field.bounds.max[0] - field.bounds.min[0]);
  const y = field.bounds.min[1] + rnd() * (field.bounds.max[1] - field.bounds.min[1]);
  const z = field.bounds.min[2] + rnd() * (field.bounds.max[2] - field.bounds.min[2]);
  const e = field.evalNaive(x, y, z);
  if (e < -1e-3) continue;
  const s = sampleBrick(map, x, y, z, { lod: false });
  over = Math.max(over, s - e);
  under = Math.min(under, s - e);
  checked++;
}
ok(checked > 500, `checked ${checked} outside points`);
ok(over <= 1e-3, `brick never overestimates the true field (worst ${over.toExponential(2)})`);
ok(under > -20, `coarse skip stays finite (worst under ${under.toExponential(2)})`);
for (const name of ['fieldFast', 'fieldNear', 'fieldSlow', 'fldGround', 'fldId']) {
  ok(field.glslLive.includes(`${name}(vec3 p)`), `glslLive defines ${name}`);
}
ok(field.glslBake.startsWith('uniform int uBase;') && field.glslBake.includes('float brkField(vec3 p)'), 'glslBake is self-contained');
ok(!/sampler|texture\(/.test(field.glslBake), 'glslBake needs no textures of its own');
const big = makeField();
ok(Math.abs(big.glslLive.length - field.glslLive.length) < 64, `shader size is independent of the instance count (${field.glslLive.length} vs ${big.glslLive.length} chars)`);

if (fails) { console.log(`${fails} failed`); process.exit(1); }
console.log('all passed');
