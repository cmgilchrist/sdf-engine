// node engine/restir/test/metrics.test.mjs  — FLIP / SSIM / PSNR sanity on procedural images, PNG write/read round trip.
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { flip, ssim, mse, psnr, relMse, writePng, magma } from '../tools/metrics.mjs';
import { readPng } from '../../tools/png.mjs';

let n = 0;
const test = (name, fn) => {
  try { fn(); n++; console.log('ok - ' + name); } catch (e) { process.exitCode = 1; console.log('not ok - ' + name + '\n  ' + String(e.message).split('\n').join('\n  ')); }
};
const rng = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const W = 96, H = 64;
const image = (fn, w = W, h = H) => {
  const rgba = Buffer.alloc(w * h * 4, 255);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const c = fn(x, y); for (let k = 0; k < 3; k++) rgba[(y * w + x) * 4 + k] = Math.min(255, Math.max(0, Math.round(c[k]))); }
  return { w, h, rgba };
};
const solid = (v) => image(() => [v, v, v]);
const scene = (x, y) => [40 + 1.8 * x, 60 + 2.2 * y + 30 * Math.sin(x / 5), 200 - x - y + ((x >> 4) + (y >> 4)) % 2 * 40];   // gradients + blocks
const noisy = (amp, seed = 7) => { const r = rng(seed); return image((x, y) => scene(x, y).map((v) => v + (r() * 2 - 1) * amp)); };
const checker = (dx) => image((x, y) => { const v = (((x + dx) >> 3) + (y >> 3)) % 2 ? 230 : 25; return [v, v, v]; });
const base = image(scene);

test('identical images: FLIP 0, SSIM 1, PSNR Infinity, MSE 0', () => {
  const f = flip(base, base);
  assert.equal(f.mean, 0); assert.equal(Math.max(...f.map), 0); assert.equal(f.map.length, W * H);
  assert.ok(Math.abs(ssim(base, base) - 1) < 1e-6, 'ssim ' + ssim(base, base));
  assert.equal(psnr(base, base), Infinity); assert.equal(mse(base, base), 0); assert.equal(relMse(base, base), 0);
});
test('more noise scores worse in every metric', () => {
  const lo = noisy(4), mid = noisy(16), hi = noisy(48);
  const F = [lo, mid, hi].map((i) => flip(base, i).mean), S = [lo, mid, hi].map((i) => ssim(base, i)), P = [lo, mid, hi].map((i) => psnr(base, i));
  const E = [lo, mid, hi].map((i) => mse(base, i)), R = [lo, mid, hi].map((i) => relMse(base, i));
  assert.ok(0 < F[0] && F[0] < F[1] && F[1] < F[2] && F[2] < 1, 'flip ' + F);
  assert.ok(1 > S[0] && S[0] > S[1] && S[1] > S[2], 'ssim ' + S);
  assert.ok(P[0] > P[1] && P[1] > P[2] && isFinite(P[0]), 'psnr ' + P);
  assert.ok(E[0] < E[1] && E[1] < E[2], 'mse ' + E); assert.ok(R[0] < R[1] && R[1] < R[2], 'relMse ' + R);
});
test('PSNR / MSE closed form (uniform offset of 5 -> MSE 25)', () => {
  assert.equal(mse(solid(100), solid(105)), 25);
  assert.ok(Math.abs(psnr(solid(100), solid(105)) - 10 * Math.log10(65025 / 25)) < 1e-12);
});
test('FLIP black vs white is close to 1 and uniform', () => {
  const f = flip(solid(0), solid(255));
  assert.ok(f.mean > 0.9 && f.mean <= 1, 'mean ' + f.mean);
  assert.ok(Math.max(...f.map) - Math.min(...f.map) < 1e-5, 'not uniform');
  assert.ok(Math.abs(flip(solid(255), solid(0)).mean - f.mean) < 1e-6, 'asymmetric');
});
test('FLIP grows with a uniform colour offset and is symmetric', () => {
  const a = flip(solid(120), solid(124)).mean, b = flip(solid(120), solid(150)).mean, c = flip(solid(120), solid(250)).mean;
  assert.ok(0 < a && a < b && b < c && c < 1, [a, b, c].join(' '));
  const x = noisy(20, 3);
  assert.ok(Math.abs(flip(base, x).mean - flip(x, base).mean) < 1e-6);
});
test('SSIM is symmetric and within [-1, 1]', () => {
  const x = noisy(30, 11), s = ssim(base, x);
  assert.ok(Math.abs(s - ssim(x, base)) < 1e-9); assert.ok(s >= -1 && s <= 1);
  const inv = ssim(checker(0), checker(8));   // inverted checker: strongly negative structure term
  assert.ok(inv < 0 && inv >= -1, 'inverted ' + inv);
});
test('1 px shifted checker: FLIP strictly between 0 and 1, error concentrated on the edges', () => {
  const f = flip(checker(0), checker(1));
  assert.ok(f.mean > 0.01 && f.mean < 0.9, 'mean ' + f.mean);
  for (const v of f.map) assert.ok(v >= 0 && v <= 1);
  const at = (x, y) => f.map[y * W + x];
  // x = 47 changes value, x = 44 does not (it still gets some error: the feature filters reach +-9 px at 67 ppd)
  assert.ok(at(47, 28) > 1.5 * at(44, 28), `edge ${at(47, 28)} vs cell centre ${at(44, 28)}`);
  assert.ok(flip(checker(0), checker(1)).mean < flip(checker(0), checker(4)).mean, 'larger shift is not worse');
});
test('FLIP is viewing-distance aware (fine noise matters less at higher ppd)', () => {
  const x = noisy(24, 5);
  assert.ok(flip(base, x, { ppd: 134 }).mean < flip(base, x, { ppd: 67 }).mean && flip(base, x, { ppd: 67 }).mean < flip(base, x, { ppd: 30 }).mean);
});
test('size mismatch throws', () => {
  const small = image(scene, 32, 32);
  assert.throws(() => flip(base, small)); assert.throws(() => ssim(base, small)); assert.throws(() => mse(base, small));
});
test('writePng -> readPng round trip is lossless', () => {
  const r = rng(99), img = image(() => [r() * 255, r() * 255, r() * 255], 37, 23), file = path.join(os.tmpdir(), `metrics-test-${process.pid}.png`);
  try {
    writePng(file, img.w, img.h, img.rgba);
    const back = readPng(file);
    assert.equal(back.w, 37); assert.equal(back.h, 23); assert.ok(Buffer.compare(back.rgba, img.rgba) === 0, 'pixels differ');
    writePng(file, 2, 1, new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255]));
    assert.deepEqual([...readPng(file).rgba], [1, 2, 3, 255, 4, 5, 6, 255]);
  } finally { fs.rmSync(file, { force: true }); }
  assert.throws(() => writePng(file, 2, 2, Buffer.alloc(3)));
});
test('magma endpoints', () => { assert.deepEqual(magma(0), [0, 0, 4]); assert.deepEqual(magma(1), [252, 253, 191]); assert.deepEqual(magma(-1), magma(0)); });
test('1920x1080 pair runs in seconds', () => {
  const r = rng(1), big = image((x, y) => [x & 255, y & 255, (x + y) & 255], 1920, 1080), big2 = image((x, y) => [(x & 255) + r() * 20, y & 255, (x + y) & 255], 1920, 1080);
  const t0 = Date.now(), f = flip(big, big2).mean, t1 = Date.now(), s = ssim(big, big2), t2 = Date.now();
  console.log(`  # flip ${f.toFixed(4)} in ${t1 - t0} ms, ssim ${s.toFixed(4)} in ${t2 - t1} ms`);
  assert.ok(t2 - t0 < 60000, 'too slow');
});
console.log(process.exitCode ? 'FAILED' : `metrics.test: ${n} tests passed`);
