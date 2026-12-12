// Brick-map bench. One JSON line per demo, the minimum of RUNS mean GPU times.
//   node bricks/bench.mjs
// Env: W H (default 1920x1080), PRESET (high), RUNS (3), DEMOS (brick,hybrid,analytic),
//      BQ (high), CHROME, HEADED=1, ANGLE (vulkan on Windows, gl elsewhere), PORT, OUT (optional json file).
// Launch matches tools/gpu-probe.mjs, plus WebGPU/Vulkan flags when ANGLE is vulkan.
// After the timing each demo runs the page's numeric self-check (window.__brickProbe, bricks/probe.js): a
// CHECK line on stderr and a `check` object in the JSON. A time measured on a failed check is not a result.
// The page (?bench=1) fills window.__bench = {frames, gpuMsMean, gpuMsP95, fps}.
import { chromium } from 'playwright-core';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { startServer } from '../tools/serve.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const W = +(process.env.W || 1920);
const H = +(process.env.H || 1080);
const preset = process.env.PRESET || 'high';
const runs = Math.max(1, +(process.env.RUNS || 3));
const bq = process.env.BQ || 'high';
const demos = (process.env.DEMOS || 'brick,hybrid,analytic').split(',').map((s) => s.trim()).filter(Boolean);
const evalOf = { brick: 0, hybrid: 2, analytic: 1 };
const angle = process.env.ANGLE || (process.platform === 'win32' ? 'vulkan' : 'gl');

let srv = null;
let port = +(process.env.PORT || 0);
if (!port) { port = 5400 + Math.floor(Math.random() * 500); srv = await startServer(port); }

const args = [
  `--use-angle=${angle}`, '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu',
  '--disable-gpu-vsync', '--disable-frame-rate-limit', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
];
if (angle === 'swiftshader') args.push('--enable-unsafe-swiftshader');
if (angle === 'vulkan') args.push('--enable-unsafe-webgpu', '--enable-features=Vulkan');

const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }),
  headless: !process.env.HEADED,
  args,
});

const lines = [];
try {
  for (const demo of demos) {
    const evalV = evalOf[demo];
    if (evalV == null) { console.error(`unknown demo ${demo}`); process.exitCode = 1; continue; }
    const means = [];
    let stats = null;
    let check = null;
    const rows = [];
    for (let r = 0; r < runs; r++) {
      const page = await browser.newPage({ viewport: { width: W, height: H } });
      page.on('pageerror', (e) => console.error('  [pageerror]', e.message));
      const q = new URLSearchParams({
        ...(process.env.BAKE ? { bake: process.env.BAKE } : {}),
        ...(process.env.COLS ? { cols: process.env.COLS } : {}), ...(process.env.ROWS ? { rows: process.env.ROWS } : {}),
        bench: '1', view: 'orbit', quality: preset, q: preset, bq, eval: String(evalV), dpr: '1', taa: '0',
      });
      const url = `http://127.0.0.1:${port}/examples/bricks/preview.html?${q}`;
      await page.goto(url, { timeout: 180000, waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.__bench && window.__bench.frames > 0, null, { timeout: 300000 });
      const bench = await page.evaluate(() => window.__bench);
      stats = await page.evaluate(() => window.__brickStats || null);
      if (r === runs - 1) check = await page.evaluate(() => (window.__brickProbe ? window.__brickProbe() : window.__brickCheck || null));
      means.push(bench.gpuMsMean);
      rows.push(bench);
      console.error(`  ${demo} ${preset} run ${r + 1}: mean ${bench.gpuMsMean.toFixed(2)} ms  p95 ${bench.gpuMsP95.toFixed(2)}  fps ${bench.fps.toFixed(1)}  (${bench.source}, ${bench.frames} frames)`);
      await page.close();
    }
    const minMean = Math.min(...means);
    const best = rows[means.indexOf(minMean)];
    const line = {
      demo, preset, bq, w: W, h: H, runs,
      gpuMsMean: +minMean.toFixed(3),
      gpuMsP95: +best.gpuMsP95.toFixed(3),
      fps: +(1000 / minMean).toFixed(2),
      source: best.source,
      frames: best.frames,
      bakeMs: stats?.bakeMs ?? null,
      residentBricks: stats?.residentBricks ?? null,
      gpuBytes: stats?.gpuBytes ?? null,
      allocatedBytes: stats?.allocatedBytes ?? null,
      count: stats?.count ?? null,
      bake: stats?.via ?? null,
      check: check ? {
        ok: !!check.ok,
        hitBrick: check.probe?.hitBrick ?? null, hitExact: check.probe?.hitExact ?? null, maskDiff: check.probe?.maskDiff ?? null,
        surfErrMean: check.probe?.surfErrMean ?? null, surfErrMax: check.probe?.surfErrMax ?? null, overMax: check.probe?.overMax ?? null,
        imageDiff: check.image?.meanAbs ?? null, imageRef: check.image?.ref ?? null,
        gpuFieldMaxAbs: check.gpuField?.maxAbs ?? null, gpuError: check.gpuError ?? null,
        why: check.probe?.why?.length ? check.probe.why : undefined,
      } : null,
    };
    console.error(`CHECK ${demo} ${line.check?.ok ? 'ok' : 'FAILED'} ${JSON.stringify(line.check)}`);
    if (!line.check?.ok) process.exitCode = 2;
    lines.push(line);
    console.log(JSON.stringify(line));
  }
} finally {
  await browser.close();
  srv?.close();
}

if (process.env.OUT) {
  const out = path.resolve(process.env.OUT);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}
