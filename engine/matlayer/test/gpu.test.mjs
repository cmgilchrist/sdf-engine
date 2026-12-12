// engine/matlayer GPU smoke test (headless Chrome; SwiftShader unless GATE_GPU=1):
//   node engine/matlayer/test/gpu.test.mjs [filter]
// Renders every showcase demo through the real engine pipeline at a tiny size and checks that
//   * each quality preset's program compiles and links with the layer spliced in (no console / page errors),
//   * the image is not empty, and the layer changes it (after differs from before=1).
// Uses tools/gate-shot.mjs (one browser per shot). The sandworm example's baked texture is a git-lfs object; without
// it the model logs a load error and falls back to its exact field, which is not a failure of this test.
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { readPng } from '../../tools/png.mjs';

const engine = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const filter = process.argv[2] || '';
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'matlayer-gpu-'));
const W = 192, H = 108;
const CASES = [
  { demo: 'gallery', view: 'gallery', t: 1, quality: ['draft', 'high', 'ultra'] },
  { demo: 'gallery', view: 'decals', t: 3, quality: ['high'] },
  { demo: 'primitives', view: 'blends', t: 0, quality: ['high'] },
  { demo: 'sandworm', view: 'turntable', t: 0, quality: ['high'] },
];
let fails = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) fails++; };
const IGNORE = /swBaseTex: loading/;   // git-lfs pointer instead of the baked texture (see header)

function shot(name, query) {
  const png = path.join(out, name + '.png');
  const r = spawnSync(process.execPath, [path.join(engine, 'tools/gate-shot.mjs'), engine, 'examples/materials-showcase/preview.html', query, png, '0'],
    { encoding: 'utf8', maxBuffer: 1 << 24, timeout: 20 * 60000 });
  let res = {};
  try { res = JSON.parse((r.stdout || '').trim().split('\n').filter((l) => l.startsWith('{')).pop()); } catch { res = { errors: ['no result: ' + (r.stderr || r.stdout || '').slice(0, 300)] }; }
  const errors = (res.errors || []).filter((e) => !IGNORE.test(e));
  if (res.info?.error) errors.push(res.info.error);
  return { png, errors, img: fs.existsSync(png) ? readPng(png) : null };
}
const mean = (img) => { let s = 0; for (let i = 0; i < img.rgba.length; i += 4) s += img.rgba[i] + img.rgba[i + 1] + img.rgba[i + 2]; return s / (img.w * img.h * 3); };
const diff = (a, b) => { let s = 0; for (let i = 0; i < a.rgba.length; i += 4) s += Math.abs(a.rgba[i] - b.rgba[i]) + Math.abs(a.rgba[i + 1] - b.rgba[i + 1]) + Math.abs(a.rgba[i + 2] - b.rgba[i + 2]); return s / (a.w * a.h * 3); };

for (const c of CASES) {
  if (filter && !`${c.demo}-${c.view}`.includes(filter)) continue;
  const q = (extra) => `demo=${c.demo}&shot=${c.view}&t=${c.t}&w=${W}&h=${H}&spp=1${extra}`;
  const before = shot(`${c.demo}-${c.view}-before`, q('&before=1'));
  ok(before.img && !before.errors.length, `${c.demo}/${c.view} before: renders${before.errors.length ? ' ERR ' + before.errors.join(' | ') : ''}`);
  for (const quality of c.quality) {
    const after = shot(`${c.demo}-${c.view}-${quality}`, q(`&quality=${quality}`));
    ok(after.img && !after.errors.length, `${c.demo}/${c.view} ${quality}: compiles and renders${after.errors.length ? ' ERR ' + after.errors.join(' | ').slice(0, 1500) : ''}`);
    if (!after.img) continue;
    const m = mean(after.img), d = before.img ? diff(after.img, before.img) : 0;
    ok(m > 2 && d > 1, `${c.demo}/${c.view} ${quality}: image mean ${m.toFixed(1)}, differs from the un-skinned scene by ${d.toFixed(1)} / 255`);
  }
}
fs.rmSync(out, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nall matlayer GPU tests passed');
process.exit(fails ? 1 : 0);
