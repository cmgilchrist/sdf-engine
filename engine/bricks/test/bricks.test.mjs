// CPU checks for the brick map: quantization, the trilinear Lipschitz bound, border continuity,
// LOD, atlas packing and eviction. No browser.
//   node engine/bricks/test/bricks.test.mjs
import { BRICK_INTERP, bakeBrickMap, dequant, interpError, quantDown, readAtlasCode, sampleBrick, applyBudget, levelForFootprint } from '../index.js';

let fails = 0;
const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) fails++; };
const rand = (a, b) => a + Math.random() * (b - a);

function sphere(r) {
  return (x, y, z) => Math.hypot(x, y, z) - r;
}
function box(hx, hy, hz) {
  return (x, y, z) => {
    const qx = Math.abs(x) - hx, qy = Math.abs(y) - hy, qz = Math.abs(z) - hz;
    const out = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0));
    return out + Math.min(Math.max(qx, Math.max(qy, qz)), 0);
  };
}

// ---- the convex-combination bound is at most sqrt(3)/2 on the unit cell
{
  let m = 0;
  const S = 24;
  for (let iz = 0; iz <= S; iz++) for (let iy = 0; iy <= S; iy++) for (let ix = 0; ix <= S; ix++) {
    const x = ix / S, y = iy / S, z = iz / S;
    let s = 0;
    for (let c = 0; c < 8; c++) {
      const cx = c & 1, cy = (c >> 1) & 1, cz = (c >> 2) & 1;
      const w = (cx ? x : 1 - x) * (cy ? y : 1 - y) * (cz ? z : 1 - z);
      s += w * Math.hypot(x - cx, y - cy, z - cz);
    }
    if (s > m) m = s;
  }
  ok(m <= BRICK_INTERP + 1e-6, `trilinear weight radius ${m.toFixed(4)} <= sqrt(3)/2`);
  ok(Math.abs(interpError(0.2, 1) - 0.2 * BRICK_INTERP) < 1e-12, 'interpError scales with h and L');
}

// ---- quantize toward -inf
{
  const band = 1.7, bits = 8;
  let bad = 0;
  for (let i = 0; i < 500; i++) {
    const v = rand(-3, 3);
    const q = quantDown(v, band, bits, 0);
    const d = dequant(q, band, bits);
    const clamped = Math.min(band, Math.max(-band, v));
    if (d > clamped + 1e-9) bad++;
    if (q < quantLevelsSafe(bits) && dequant(q + 1, band, bits) < clamped - 1e-6) bad++;
  }
  ok(bad === 0, 'quantDown never stores a value above the clamped sample');
  ok(quantDown(-100, 1, 16, 0) === 0 && quantDown(100, 1, 8, 0) === 255, 'saturation at the band');
}
function quantLevelsSafe(bits) { return bits === 8 ? 255 : 65535; }

function bakeScene(field, bits, extra = {}) {
  return bakeBrickMap(field, {
    bounds: { min: [-2, -2, -2], max: [2, 2, 2] },
    voxel: 0.22, brick: 4, apron: 1, bits, levels: 2, lip: 1, guard: 1e-5, pad: 1,
    ...extra,
  });
}

function scan(map, field, label) {
  let worst = -Infinity, under = 0, nOut = 0, nBrick = 0;
  const hit = {};
  const lo = -2.4, hi = 2.4;
  for (let i = 0; i < 2500; i++) {
    const x = rand(lo, hi), y = rand(lo, hi), z = rand(lo, hi);
    const e = field(x, y, z);
    const s = sampleBrick(map, x, y, z, { hit, lod: false });
    if (e < -1e-3) continue;
    nOut++;
    const err = s - e;
    if (err > worst) worst = err;
    if (e - s > under) under = e - s;
    if (hit.path === 'brick' || hit.path === 'apron') nBrick++;
  }
  ok(worst <= 1e-3, `${label}: no overestimate outside (worst ${worst.toExponential(2)}, ${nOut} pts, brick/apron ${nBrick})`);
  console.log(`     underestimate up to ${under.toFixed(4)} m  (E=${map.levels[0].E.toFixed(4)})`);
  return worst;
}

// ---- sphere, both bit depths, finest level and the coarse LOD
{
  const field = sphere(1.15);
  for (const bits of [8, 16]) {
    const map = bakeScene(field, bits);
    ok(map.stats.near > 0 && map.stats.residentBricks === map.stats.near, `${bits}-bit bake keeps every near brick (${map.stats.near})`);
    scan(map, field, `${bits}-bit sphere L0`);
    let worst = -Infinity, n = 0;
    for (let i = 0; i < 800; i++) {
      const x = rand(-2.2, 2.2), y = rand(-2.2, 2.2), z = rand(-2.2, 2.2);
      const e = field(x, y, z);
      if (e < -1e-3) continue;
      const s = sampleBrick(map, x, y, z, { level: 1 });
      if (s - e > worst) worst = s - e;
      n++;
    }
    ok(worst <= 1e-3, `${bits}-bit sphere L1 conservative (worst ${worst.toExponential(2)}, ${n} pts)`);
  }
}

// ---- union of a box and a sphere (still an exact SDF)
{
  const a = box(0.7, 0.45, 0.7), b = sphere(0.55);
  const field = (x, y, z) => Math.min(a(x, y, z), b(x - 0.8, y, z));
  const map = bakeScene(field, 16);
  scan(map, field, 'union');
}

// ---- shared face: apron voxel of one brick equals the owned voxel of its neighbour
{
  const map = bakeScene(sphere(1.15), 16);
  const L = map.levels[0];
  let pairs = 0, mismatch = 0;
  const N = L.N, apron = L.apron, brick = L.brick;
  for (const b of L.bricks) {
    const [bx, by, bz] = b.coord;
    const nxt = L.brickByCoord.get(((bx + 1) & 255) | ((by & 255) << 8) | ((bz & 255) << 16));
    if (!nxt) continue;
    pairs++;
    const iA = apron + brick - 1;
    const iB = 0;
    for (let k = 0; k < N; k++) for (let j = 0; j < N; j++) {
      const ca = b.codes[(k * N + j) * N + iA];
      const cb = nxt.codes[(k * N + j) * N + iB];
      if (ca !== cb) mismatch++;
    }
  }
  ok(pairs > 0 && mismatch === 0, `shared face codes match (${pairs} pairs, ${mismatch} mismatches)`);
}

// ---- gradient across a brick face agrees with the exact gradient (16-bit sphere)
{
  const field = sphere(1.15);
  const map = bakeScene(field, 16);
  const L = map.levels[0];
  const h = L.voxel;
  let dots = 0, n = 0;
  const grad = (fn, x, y, z, e) => {
    const g = [fn(x + e, y, z) - fn(x - e, y, z), fn(x, y + e, z) - fn(x, y - e, z), fn(x, y, z + e) - fn(x, y, z - e)];
    const l = Math.hypot(...g) || 1;
    return g.map((v) => v / l);
  };
  for (const b of L.bricks) {
    const bs = h * L.brick;
    const faceX = L.origin[0] + (b.coord[0] + 1) * bs;
    const y = L.origin[1] + (b.coord[1] + 0.5) * bs;
    const z = L.origin[2] + (b.coord[2] + 0.5) * bs;
    const x = faceX - 0.2 * h;
    const e = field(x, y, z);
    if (Math.abs(e) < 0.15 || e < 0) continue;
    const hit = {};
    sampleBrick(map, x, y, z, { hit, lod: false });
    if (hit.path !== 'brick' && hit.path !== 'apron') continue;
    const gs = grad((x2, y2, z2) => sampleBrick(map, x2, y2, z2, { lod: false }), x, y, z, 0.15 * h);
    const ge = grad(field, x, y, z, 0.15 * h);
    const dot = gs[0] * ge[0] + gs[1] * ge[1] + gs[2] * ge[2];
    dots += dot; n++;
    if (n >= 8) break;
  }
  ok(n >= 3 && dots / n > 0.9, `border gradients follow the field (mean cos ${n ? (dots / n).toFixed(3) : 'n/a'}, ${n} faces)`);
}

// ---- atlas round-trip and a tight budget
{
  const field = sphere(1.15);
  const map = bakeScene(field, 8);
  const { atlas, atlasW } = map.gpu;
  let bad = 0, checked = 0;
  const residents = [];
  for (const L of map.levels) for (const b of L.bricks) {
    const id = (b.coord[2] * L.grid[1] + b.coord[1]) * L.grid[0] + b.coord[0];
    if (L.slot[id] > 0) residents.push(b);
  }
  residents.forEach((b, slot) => {
    for (let k = 0; k < 3; k++) for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) {
      const vi = i + map.N * (j + map.N * k);
      const got = readAtlasCode(atlas, atlasW, map.layout, slot, i, j, k);
      if (got !== b.codes[vi]) bad++;
      checked++;
    }
  });
  ok(checked > 0 && bad === 0, `atlas codes round-trip (${checked} texels)`);

  const bytes = map.brickBytes * 2;
  applyBudget(map, bytes, [0, 0, 1.2], 1);
  ok(map.resident <= 2 && map.resident >= 1, `budget keeps ${map.resident} brick(s) under ${bytes} bytes`);
  let worst = -Infinity;
  for (let i = 0; i < 600; i++) {
    const x = rand(-2, 2), y = rand(-2, 2), z = rand(-2, 2);
    const e = field(x, y, z);
    if (e < -1e-3) continue;
    const s = sampleBrick(map, x, y, z, { lod: false });
    if (s - e > worst) worst = s - e;
  }
  ok(worst <= 1e-3, `evicted map stays conservative (worst ${worst.toExponential(2)})`);
}

// ---- footprint picks the coarse level once the pixel is larger than the voxel
{
  const map = bakeScene(sphere(1), 8);
  ok(levelForFootprint(map, 0) === 0, 'zero footprint stays on the finest level');
  ok(levelForFootprint(map, map.levels[0].voxel * map.lodBias) === 1, 'footprint at the bias steps up a level');
  ok(map.stats.gpuBytes > 0 && map.stats.cpuBytes >= map.stats.residentPayload, 'stats report cpu and gpu bytes');
  console.log(`     example stats ${JSON.stringify({ gpu: map.stats.gpuBytes, cpu: map.stats.cpuBytes, E: +map.stats.maxInterpError.toFixed(4) })}`);
}

// ---- open air: a small solid in a tall domain. No sample may go negative away from the surface
// (a marcher reads that as a hit), and a sphere trace through the map lands on the surface.
{
  const field = sphere(0.6);
  const map = bakeBrickMap(field, {
    bounds: { min: [-4, -4, -4], max: [4, 4, 4] }, voxel: 0.1, brick: 8, apron: 1, bits: 16, levels: 2,
    lip: 1, bandVoxels: 6, guard: 1e-5, pad: 1,
  });
  const E = map.levels[0].E;
  let falseHits = 0, over = -Infinity, n = 0, emptyNeg = 0;
  for (let i = 0; i < 20000; i++) {
    const x = rand(-4, 4), y = rand(-4, 4), z = rand(-4, 4);
    const e = field(x, y, z);
    const hit = {};
    const s = sampleBrick(map, x, y, z, { lod: false, hit });
    if (e > 3 * E && s <= 0) falseHits++;
    if (hit.path === 'empty' && s <= 0) emptyNeg++;
    if (e >= 0) { n++; if (s - e > over) over = s - e; }
  }
  ok(falseHits === 0 && emptyNeg === 0, `no negative sample in open air (${falseHits} beyond 3E, ${emptyNeg} in empty cells)`);
  ok(over <= 2.1e-3, `open-air samples stay a lower bound up to the empty-cell floor (worst ${over.toExponential(2)}, ${n} pts)`);
  let worst = 0, missed = 0, steps = 0;
  for (let i = 0; i < 400; i++) {
    const o = [rand(-3.9, 3.9), rand(-3.9, 3.9), 3.9];
    const tgt = [rand(-0.3, 0.3), rand(-0.3, 0.3), rand(-0.3, 0.3)];
    const l = Math.hypot(tgt[0] - o[0], tgt[1] - o[1], tgt[2] - o[2]);
    const d = [(tgt[0] - o[0]) / l, (tgt[1] - o[1]) / l, (tgt[2] - o[2]) / l];
    let t = 0, hitT = -1;
    for (let k = 0; k < 400; k++, steps++) {
      const sv = sampleBrick(map, o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t, { lod: false });
      if (sv < 1e-3) { hitT = t; break; }
      t += sv;
      if (t > 12) break;
    }
    if (hitT < 0) { missed++; continue; }
    const err = Math.abs(field(o[0] + d[0] * hitT, o[1] + d[1] * hitT, o[2] + d[2] * hitT));
    if (err > worst) worst = err;
  }
  ok(missed === 0 && worst <= 2 * E + 0.01, `sphere trace through open air lands within 2E of the surface (worst ${worst.toFixed(3)} m, E ${E.toFixed(3)}, ${missed} missed, ${(steps / 400).toFixed(1)} steps/ray)`);
}

console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
