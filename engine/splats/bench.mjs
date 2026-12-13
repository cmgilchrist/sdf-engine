// GPU bench for the splat demo. One JSON line per preset: mean / p95 GPU ms at the requested size,
// repeated RUNS times, and the minimum of those means.
//   node engine/splats/bench.mjs
// Env: W H (default 1920x1080), PRESETS (draft,high,ultra), COUNT (override splat count),
//      RUNS (default 3), FRAMES (samples to wait for, default 36), OUT (also write bench.json),
//      HEADED=1, CHROME, ANGLE (vulkan on Windows, gl elsewhere), PORT, SECONDS is not used —
//      the page records window.__bench while it orbits.
// Launch flags match tools/gpu-probe.mjs, plus WebGPU/Vulkan so a later WebGPU build can be measured
// with the same script. This machine's SwiftShader times do not predict an NVIDIA RTX PRO 4000 Blackwell Laptop GPU.
import { chromium } from 'playwright-core';
import fs from 'fs';
import path from 'path';
import { startServer } from '../tools/serve.mjs';

const W = +(process.env.W || 1920), H = +(process.env.H || 1080);
const presets = (process.env.PRESETS || 'high').split(',').map((s) => s.trim()).filter(Boolean);
const runs = Math.max(1, +(process.env.RUNS || 3));
const need = Math.max(8, +(process.env.FRAMES || 36));
const count = process.env.COUNT || '';
const out = process.env.OUT ? path.resolve(process.env.OUT) : '';
const angle = process.env.ANGLE || (process.platform === 'win32' ? 'vulkan' : 'gl');
const timeout = Math.max(60, +(process.env.TIMEOUT || 180)) * 1000;

let srv = null, port = +(process.env.PORT || 0);
if (!port) { port = 5400 + Math.floor(Math.random() * 500); srv = await startServer(port); }

const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }),
  headless: !process.env.HEADED,
  args: [
    `--use-angle=${angle}`, '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu',
    '--disable-gpu-vsync', '--disable-frame-rate-limit', '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding', '--enable-unsafe-webgpu', '--enable-features=Vulkan',
    ...(angle === 'swiftshader' ? ['--enable-unsafe-swiftshader'] : []),
  ],
});

const lines = [];
try {
  for (const preset of presets) {
    const row = { demo: 'splats', preset, w: W, h: H, count: count ? +count : null, runs: [] };
    for (let i = 0; i < runs; i++) {
      const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
      page.on('pageerror', (e) => console.error('  [pageerror]', e.message));
      page.on('console', (m) => { if (m.type() === 'error') console.error('  [console]', m.text().slice(0, 400)); });
      const q = new URLSearchParams({
        bench: '1', quality: preset, clean: '1', view: 'orbit', dpr: '1', w: String(W), h: String(H), taa: '1',
      });
      if (count) q.set('count', count);
      await page.goto(`http://127.0.0.1:${port}/examples/splats/preview.html?${q}`, { waitUntil: 'domcontentloaded', timeout });
      await page.waitForFunction((n) => window.__bench && window.__bench.frames >= n && !window.__splatError, need, { timeout });
      const err = await page.evaluate(() => window.__splatError || null);
      if (err) throw new Error(err);
      const b = await page.evaluate(() => {
        const info = window.__labInfo || {};
        const bench = window.__bench;
        const c = window.__splat.check();
        const check = c && { ok: c.ok, indexMismatch: c.indexMismatch, visibleFrac: c.visibleFrac, meanRadiusPx: c.meanRadiusPx, coverage: c.coverage };
        return { ...bench, count: info.count, sort: info.sort, check };
      });
      row.count = b.count;
      // The page's self-check (composite.js selfCheck): a time for a frame that drew nothing is no time.
      row.check = b.check;
      row.runs.push({ gpuMsMean: b.gpuMsMean, gpuMsP95: b.gpuMsP95, fps: b.fps });
      await page.close();
    }
    const means = row.runs.map((r) => r.gpuMsMean);
    const best = means.indexOf(Math.min(...means));
    row.gpuMsMean = row.runs[best].gpuMsMean;
    row.gpuMsP95 = row.runs[best].gpuMsP95;
    row.fps = row.runs[best].fps;
    lines.push(row);
    console.log(JSON.stringify(row));
  }
} finally {
  await browser.close();
  if (srv) await new Promise((r) => srv.close(r));
}
if (out) {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'bench.json'), JSON.stringify(lines, null, 1));
}
