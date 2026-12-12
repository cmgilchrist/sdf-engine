// Fluid bench: runs the live coolant demo (?bench=1) on the real GPU and prints one JSON line per demo / preset with the
// whole-frame GPU time (simulation + raymarch + TAA + display; EXT_disjoint_timer_query_webgl2 around each frame, or the
// frame interval when the extension is missing): mean and p95 at 1920x1080, repeated RUNS times, min of means.
// Usage: node engine/fluid/bench.mjs
// Env: RUNS (3), SECONDS (measured seconds per run, 12), WARMUP (s, 6: compile + script start), W, H (1920x1080),
//      PRESETS (high; e.g. draft,high,ultra), SOLVERS (mpm; e.g. mpm,pbf), VIEWS (hero), COOLANT (emulsion), FLUID (sim
//      preset override), HEADED=1 (visible window; recommended on Windows laptops), CHROME (executable; default: installed
//      Chrome), ANGLE (vulkan on Windows, gl elsewhere; swiftshader for a functional check), PORT (existing server).
import { chromium } from 'playwright-core';
import { startServer } from '../tools/serve.mjs';

const env = process.env;
const W = +(env.W || 1920), H = +(env.H || 1080);
const RUNS = +(env.RUNS || 3), SECONDS = +(env.SECONDS || 12), WARMUP = +(env.WARMUP || 6);
const presets = (env.PRESETS || 'high').split(',');
const solvers = (env.SOLVERS || 'mpm').split(',');
const views = (env.VIEWS || 'hero').split(',');
const angle = env.ANGLE || (process.platform === 'win32' ? 'vulkan' : 'gl');
let port = +(env.PORT || 0);
if (!port) { port = 5300 + Math.floor(Math.random() * 400); await startServer(port); }

const browser = await chromium.launch({
  ...(env.CHROME ? { executablePath: env.CHROME } : { channel: 'chrome' }),
  headless: !env.HEADED,
  args: [`--use-angle=${angle}`, '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu', '--disable-gpu-vsync',
    '--disable-frame-rate-limit', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--enable-unsafe-webgpu', '--enable-features=Vulkan',
    ...(angle === 'swiftshader' ? ['--enable-unsafe-swiftshader', '--enable-webgl', '--disable-gpu-sandbox'] : [])],
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
for (const view of views) for (const solver of solvers) for (const preset of presets) {
  const runs = [];
  let meta = null, error = null;
  for (let r = 0; r < RUNS; r++) {
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e)));
    try {
      const q = `bench=1&view=${view}&quality=${preset}&solver=${solver}&coolant=${env.COOLANT || 'emulsion'}${env.FLUID ? `&fluid=${env.FLUID}` : ''}`;
      await page.goto(`http://localhost:${port}/examples/coolant/preview.html?${q}`, { waitUntil: 'commit', timeout: 120000 });
      await page.waitForFunction('window.__bench && window.__bench.frames > 0 && window.__rayLab && window.__rayLab.sr.programReady', null, { timeout: 600000 });
      await sleep(WARMUP * 1000);
      await page.evaluate(() => window.__bench.reset());
      await sleep(SECONDS * 1000);
      const b = await page.evaluate(() => ({ frames: window.__bench.frames, gpuMsMean: window.__bench.gpuMsMean, gpuMsP95: window.__bench.gpuMsP95, fps: window.__bench.fps,
        timer: window.__bench.timer, info: window.__bench.info(), gpu: window.__rayLab.sr.gpuInfo.renderer, size: window.__rayLab.sr.internalSize }));
      meta = { gpu: b.gpu, timer: b.timer, internal: b.size, ...b.info };
      runs.push({ frames: b.frames, gpuMsMean: +b.gpuMsMean.toFixed(3), gpuMsP95: +b.gpuMsP95.toFixed(3), fps: +b.fps.toFixed(1) });
      if (errs.length) error = errs[0];
    } catch (e) { error = String(e).split('\n')[0]; }
    await page.close();
  }
  if (!runs.length) failed = true;
  const best = runs.length ? runs.reduce((a, b) => (b.gpuMsMean < a.gpuMsMean ? b : a)) : null;
  console.log(JSON.stringify({ demo: 'coolant', view, solver, preset, w: W, h: H, runs: runs.length,
    gpuMsMean: best?.gpuMsMean ?? null, gpuMsP95: best?.gpuMsP95 ?? null, fps: best?.fps ?? null, all: runs, ...(meta || {}), ...(error ? { error } : {}) }));
}
await browser.close();
process.exit(failed ? 1 : 0);
