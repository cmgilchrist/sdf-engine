// Frame-time sweep over animation time: per t, moving frames (no accumulation) at a pinned internal scale, TAA off,
// GPU timer ms and GPU-synced wall ms. Finds the worst frames of an animation, which phase-averaged probes hide.
//   node tools/frame-sweep.mjs <page> [--view follow] [--t0 8 --t1 20 --dt 0.25] [--w 1920 --h 1080] [--preset high]
//        [--scale 1] [--reps 3] [--out sweep.json]
// Each t is measured --reps times in separate passes over the whole range; the table keeps the min per t
// (other GPU or CPU load only adds time). Run on the target GPU; software rendering does not predict it.
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { startServer } from './serve.mjs';
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const page0 = argv.find((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--')));
const W = +arg('w', 1920), H = +arg('h', 1080), t0 = +arg('t0', 8), t1 = +arg('t1', 20), dt = +arg('dt', 0.25);
const reps = +arg('reps', 3), scale = +arg('scale', 1), preset = arg('preset', 'high'), view = arg('view', 'follow');
const angle = arg('angle', process.platform === 'win32' ? 'vulkan' : 'gl');
const port = 5900 + Math.floor(Math.random() * 400); const srv = await startServer(port);
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), headless: !process.env.HEADED,
  args: ['--use-angle=' + angle, '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu', '--disable-gpu-vsync',
    '--disable-frame-rate-limit', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', ...(angle === 'swiftshader' ? ['--enable-unsafe-swiftshader'] : [])] });
const page = await browser.newPage({ viewport: { width: W, height: H } });
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
const url = 'http://127.0.0.1:' + port + '/' + page0.replace(/^\//, '') + (page0.includes('?') ? '&' : '?') + new URLSearchParams({ view, preset });
await page.goto(url, { timeout: 600000 });
await page.waitForFunction(() => window.__rayLab && window.__rayLab.drawn > 2, null, { timeout: 600000, polling: 250 });
const gpu = await page.evaluate(() => { const gl = document.createElement('canvas').getContext('webgl2'); const e = gl.getExtension('WEBGL_debug_renderer_info'); return e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : '?'; });
const ts = []; for (let t = t0; t <= t1 + 1e-9; t += dt) ts.push(+t.toFixed(3));
const best = new Map();
for (let r = 0; r < reps; r++) {
  for (const t of ts) {
    const m = await page.evaluate(async ({ t, scale }) => {
      const l = window.__rayLab, sr = l.sr;
      l.pause?.(); l.setTime(t);
      sr.taa = false; sr.pinScale = scale;
      const raf = () => new Promise((res) => requestAnimationFrame(res));
      for (let i = 0; i < 6; i++) { sr.markChanged(); await raf(); }
      const g = [];
      for (let i = 0; i < 10; i++) { sr.markChanged(); await raf(); if (Number.isFinite(sr.gpuMs)) g.push(sr.gpuMs); }
      sr.sync(); const tb = performance.now();
      for (let i = 0; i < 8; i++) { sr.markChanged(); sr.render(); }
      sr.sync(); const syncMs = (performance.now() - tb) / 8;
      g.sort((a, b) => a - b);
      return { gpuMs: g.length ? g[g.length >> 1] : null, syncMs };
    }, { t, scale });
    const b = best.get(t);
    if (!b) best.set(t, m);
    else best.set(t, { gpuMs: Math.min(b.gpuMs ?? 1e9, m.gpuMs ?? 1e9), syncMs: Math.min(b.syncMs, m.syncMs) });
  }
}
const rows = ts.map((t) => ({ t, ...best.get(t) }));
const worst = rows.reduce((a, b) => (b.syncMs > a.syncMs ? b : a));
const mean = rows.reduce((s, r) => s + r.syncMs, 0) / rows.length;
console.log('GPU: ' + gpu + '\npage ' + url + '  ' + W + 'x' + H + ' scale ' + scale + ' TAA off, min of ' + reps);
for (const r of rows) console.log(String(r.t).padEnd(7) + ' gpu ' + (r.gpuMs ?? 0).toFixed(2).padStart(6) + ' ms   sync ' + r.syncMs.toFixed(2).padStart(6) + ' ms');
console.log('mean sync ' + mean.toFixed(2) + ' ms (' + (1000 / mean).toFixed(0) + ' fps); worst t ' + worst.t + ' sync ' + worst.syncMs.toFixed(2) + ' ms (' + (1000 / worst.syncMs).toFixed(0) + ' fps)');
fs.writeFileSync(arg('out', 'sweep.json'), JSON.stringify({ gpu, url, W, H, scale, reps, rows, mean, worst }, null, 2));
await browser.close(); srv.close?.();
