// Copyright (c) 2026 Colin M. Gilchrist, MIT (see /LICENSE).
// node engine/scene/bake/test/bake.test.mjs  (plain node, no deps; exits non-zero on failure)
//   (a) bakedFieldGLSL == the sandworm's bakeGLSL byte for byte (real meta + no-bake stub)
//   (b) half round trip / rounding / packHalf clamp
//   (c) sampleBakedJS on the sandworm's baked base: voxel centres = stored values, outside rule, trilinear midpoint
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { toHalf, fromHalf, packHalf, bakedFieldGLSL, bakedTextureEntry, sampleBakedJS } from '../index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SW = path.join(here, '..', '..', '..', 'examples', 'sandworm');
let fails = 0, passes = 0;
const ok = (c, msg) => { if (c) passes++; else { fails++; console.error('FAIL', msg); } };

// ---------------------------------------------------------------- (a) GLSL byte identity
const sw = await import(pathToFileURL(path.join(SW, 'bake.js')).href);
const { BAKE_META } = await import(pathToFileURL(path.join(SW, 'baked', 'base.meta.js')).href);
const RULE = '// ----------------------------------------------------------------';
const swOpts = {
  fn: 'sw_baseBaked', tex: 'swBaseTex', ready: 'swBaseTexReady', consts: 'SW_BAKE',
  title: (m) => m ? `${RULE} baked base (sandworm/bake.js, baked/base.json)\n// plinth + hoodoos at build >= 5.6, his frame (mm): voxel (i,j,k) centre = SW_BAKE_LO + SW_BAKE_VOX * (i,j,k)`
    : `${RULE} baked base (sandworm/bake.js): no bake on disk`,
};
const firstDiff = (a, b) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return i; };
for (const [label, meta] of [['real meta', BAKE_META], ['null', null], ['meta without err/margin', { ...BAKE_META, err: undefined, margin: undefined }]]) {
  const want = sw.bakeGLSL(meta), got = bakedFieldGLSL({ meta, ...swOpts });
  ok(want === got, `(a) GLSL identity, ${label}: first diff at ${firstDiff(want, got)}: ${JSON.stringify(got.slice(firstDiff(want, got) - 20, firstDiff(want, got) + 40))}`);
}
ok(sw.BAKE_GLSL === bakedFieldGLSL({ meta: BAKE_META, ...swOpts }), '(a) BAKE_GLSL identity');
ok(JSON.stringify(sw.BAKE_TEXTURES) === JSON.stringify(bakedTextureEntry({ meta: BAKE_META, tex: 'swBaseTex', file: 'baked/base.r16f.bin' })), '(a) textures3d entry identity');
ok(JSON.stringify(bakedTextureEntry({ meta: null, tex: 'x', file: 'y' })) === '{}', '(a) textures3d entry, no bake');
// generic variants: default names, topAxis null / 'y'
const gen = bakedFieldGLSL({ meta: BAKE_META });
ok(/float bakedFieldPure\(vec3 p\)/.test(gen) && /float bakedField\(vec3 p, out bool exact\)/.test(gen) && /texture\(bakedFieldTex,/.test(gen) && /const float bakedFieldTexReady = 0\.0;/.test(gen), '(a) generic default names');
ok(/g\.z > BAKED_FIELD_N\.z - 1\.0/.test(gen), '(a) default topAxis z');
ok(/outside > 0\.0 \? outside \+ BAKED_FIELD_MARGIN\n/.test(bakedFieldGLSL({ meta: BAKE_META, topAxis: null })), '(a) topAxis null');
ok(/g\.y > BAKED_FIELD_N\.y - 1\.0/.test(bakedFieldGLSL({ meta: { ...BAKE_META, topAxis: 'y' } })), '(a) meta.topAxis y');
let threw = false; try { bakedFieldGLSL({ meta: BAKE_META, topAxis: 'w' }); } catch (e) { threw = true; } ok(threw, '(a) bad topAxis throws');

// ---------------------------------------------------------------- (b) halves
let rt = 0;
for (let h = 0; h < 65536; h++) { const v = fromHalf(h); if (Number.isNaN(v)) continue; if (toHalf(v) !== h) rt++; }
ok(rt === 0, `(b) half round trip: ${rt} mismatches`);
ok(toHalf(1) === 0x3c00 && toHalf(-2) === 0xc000 && toHalf(0.5) === 0x3800 && toHalf(65504) === 0x7bff && toHalf(1e6) === 0x7c00, '(b) half constants');
ok(toHalf(1 + 2 ** -11) === 0x3c00 && toHalf(1 + 3 * 2 ** -11) === 0x3c02 && toHalf(1 + 2 ** -11 + 2 ** -20) === 0x3c01, '(b) round to nearest even');
ok(toHalf(2 ** -24) === 1 && toHalf(2 ** -25) === 0 && toHalf(3 * 2 ** -25) === 2 && fromHalf(0x8000) === 0 && Object.is(fromHalf(0x8000), -0), '(b) denormals / signed zero');
const ph = packHalf(new Float32Array([-50, -1.25, 0, 3.5, 50]), 10);
ok(Array.from(ph, fromHalf).join() === '-10,-1.25,0,3.5,10', `(b) packHalf clamp: ${Array.from(ph, fromHalf)}`);

// ---------------------------------------------------------------- (c) sampleBakedJS on the sandworm base bake
const buf = fs.readFileSync(path.join(SW, 'baked', 'base.r16f.bin'));
const [nx, ny, nz] = BAKE_META.size, V = BAKE_META.voxel, O = BAKE_META.origin;
ok(buf.length === nx * ny * nz * 2, '(c) bin size');
const halves = new Uint16Array(nx * ny * nz); const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
for (let i = 0; i < halves.length; i++) halves[i] = dv.getUint16(i * 2, true);   // little-endian
const raw = sampleBakedJS(BAKE_META, halves, { err: 0 }), pure = sampleBakedJS(BAKE_META, halves);
const stored = (i, j, k) => fromHalf(dv.getUint16((i + nx * (j + ny * k)) * 2, true));
const centre = (i, j, k) => [O[0] + V * i, O[1] + V * j, O[2] + V * k];
// hand-checked voxels: corner (far: clamped band), plinth interior, a hoodoo-height cell, top face
const hand = [[0, 0, 0], [142, 142, 3], [142, 142, 10], [33, 132, 40], [234, 165, 60], [100, 150, 40], [nx - 1, ny - 1, nz - 1], [142, 142, nz - 1]];
for (const [i, j, k] of hand) {
  const want = stored(i, j, k), got = raw(...centre(i, j, k));
  console.log(`  voxel (${i},${j},${k}) at ${centre(i, j, k).map((v) => +v.toFixed(2))}: stored ${want}, sampled ${+got.toFixed(6)}`);
  ok(Math.abs(got - want) < 1e-4, `(c) voxel centre (${i},${j},${k}): ${got} vs ${want}`);
  ok(Math.abs(pure(...centre(i, j, k)) - (want - BAKE_META.err)) < 1e-4, `(c) err subtracted at (${i},${j},${k})`);
}
ok(stored(0, 0, 0) === BAKE_META.band, '(c) far corner holds +band');
ok(stored(142, 142, 3) < 0, '(c) plinth interior is negative');
// literal values (read off the file once by hand: halves 0xba66, 0x3666, 0x3f1c, 0x3ec9)
ok(Math.abs(raw(...centre(142, 142, 3)) + 0.7998046875) < 1e-6 && Math.abs(raw(...centre(142, 142, 10)) - 0.39990234375) < 1e-6, '(c) literal plinth values');
ok(Math.abs(raw(...centre(33, 132, 40)) - 1.77734375) < 1e-6 && Math.abs(raw(...centre(234, 165, 60)) - 1.6962890625) < 1e-6, '(c) literal hoodoo-height values');
// trilinear midpoint of a cell = mean of its 8 corners
{ const [i, j, k] = [120, 130, 20]; let s = 0; for (let c = 0; c < 8; c++) s += stored(i + (c & 1), j + ((c >> 1) & 1), k + (c >> 2));
  const p = centre(i + 0.5, j + 0.5, k + 0.5); ok(Math.abs(raw(...p) - s / 8) < 1e-4, `(c) cell midpoint ${raw(...p)} vs ${s / 8}`); }
// outside rule: above the top face >= band; past a side face: outside + margin
{ const top = centre(142, 142, nz - 1); top[2] += 5; ok(Math.abs(raw(...top) - Math.max(5 + BAKE_META.margin, BAKE_META.band)) < 1e-9, '(c) above top: max(o + margin, band)');
  const side = centre(0, 142, 10); side[0] -= 3; ok(Math.abs(raw(...side) - (3 + BAKE_META.margin)) < 1e-9, '(c) past side: o + margin');
  const sideN = sampleBakedJS({ ...BAKE_META, topAxis: null }, halves, { err: 0 }); ok(Math.abs(sideN(...top) - (5 + BAKE_META.margin)) < 1e-9, '(c) topAxis null: o + margin above top'); }

console.log(`${passes} passed, ${fails} failed`);
if (fails) process.exit(1);
