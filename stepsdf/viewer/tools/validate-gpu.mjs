// GPU-vs-reference SDF validation: evaluates the viewer's shader SDF (StepSdfScene.probe) at points
// sampled per shape and compares with pipeline/sdfeval.py (via tools/ref-sdf.py).
// usage: node tools/validate-gpu.mjs --model _test [--points 2000] [--library <dir>]
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { chromium } from 'playwright-core';
import { startServer, setLibraryRoot } from './serve.mjs';

// headless Chrome must not see a (possibly stale) X/Wayland display, or ANGLE fails to create WebGL
function headlessEnv() { const e = { ...process.env }; delete e.DISPLAY; delete e.WAYLAND_DISPLAY; return e; }
const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const model = arg('model', '_test');
const npts = +arg('points', 2000);
const libraryRoot = path.resolve(arg('library', path.resolve(here, '..', '..', 'library')));
setLibraryRoot(libraryRoot);
const entry = path.join(libraryRoot, model);
const tmp = path.join(os.tmpdir(), `stepsdf-ref-${model}.bin`);
console.log(execFileSync('python3', [path.join(here, 'ref-sdf.py'), entry, String(npts), tmp], { encoding: 'utf8' }).trim());
const rec = new Float32Array(fs.readFileSync(tmp).buffer.slice(0));
const n = rec.length / 5;
const pts = new Float32Array(n * 3), ids = new Float32Array(n), ref = new Float32Array(n);
for (let i = 0; i < n; i++) { pts.set(rec.subarray(i * 5, i * 5 + 3), i * 3); ids[i] = rec[i * 5 + 3]; ref[i] = rec[i * 5 + 4]; }

const exe = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => fs.existsSync(p));
const srv = await startServer(0);
const browser = await chromium.launch({ env: headlessEnv(), executablePath: exe, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto(`http://localhost:${srv.address().port}/tools/shoot.html?model=${model}&w=64&h=64&quality=draft`);
await page.evaluate(() => window.shoot.ready);
const gpu = await page.evaluate(([p, s]) => Array.from(window.shoot._scene.probe(p, s)), [Array.from(pts), Array.from(ids)]);
await browser.close(); srv.close();

const manifest = JSON.parse(fs.readFileSync(path.join(entry, 'manifest.json'), 'utf8'));
const per = new Map();
for (let i = 0; i < n; i++) {
  const sid = ids[i];
  const o = per.get(sid) || { n: 0, maxErr: 0, sumErr: 0, signBad: 0, nearN: 0, worst: null };
  const e = Math.abs(gpu[i] - ref[i]);
  o.n++; o.sumErr += e;
  // exact shapes: compare everywhere; sign must agree away from the surface
  if (Math.abs(ref[i]) > 0.02 && Math.sign(gpu[i]) !== Math.sign(ref[i])) o.signBad++;
  // grid: the reference is only a bound outside bricks (empty cells: centre distance; outside the grid box:
  // max(boxDist, band)), so compare where both agree the point is within the band region
  const near = manifest.shapes[sid].kind === 'grid' ? Math.max(Math.abs(ref[i]), Math.abs(gpu[i])) < manifest.shapes[sid].grid.band : Math.abs(ref[i]) < 2;
  if (near) { o.nearN++; if (e > o.maxErr) { o.maxErr = e; o.worst = [pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2], ref[i], gpu[i]]; } }
  per.set(sid, o);
}
let bad = 0;
for (const [sid, o] of [...per].sort((a, b) => a[0] - b[0])) {
  const kind = manifest.shapes[sid].kind;
  const flag = o.signBad > 0 || (kind === 'exact' ? o.maxErr > 0.01 : o.maxErr > 0.5 * manifest.shapes[sid].grid.h) ? '  <-- CHECK' : '';
  if (flag) bad++;
  console.log(`shape ${String(sid).padStart(4)} ${kind.padEnd(5)} n=${o.n} meanErr=${(o.sumErr / o.n).toExponential(2)} maxErrNear=${o.maxErr.toExponential(2)} signMismatch=${o.signBad}${flag}${flag && o.worst ? ' worst(p,ref,gpu)=' + o.worst.map((v) => v.toFixed(3)).join(',') : ''}`);
}
console.log(bad ? `${bad} shape(s) need a look` : 'all shapes agree');
