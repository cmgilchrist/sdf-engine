// Material-layer benchmark driver: opens the materials showcase in bench mode (?bench=1, see examples/materials-showcase/bench.js)
// in Chrome on the real GPU and collects GPU ms per frame for each demo x quality preset. Every run is a fresh page; the best
// run (lowest mean) is reported. Starts its own static server unless PORT points at a running one.
// stdout: ONE JSON line per demo / preset (/ before):
//   { module: 'matlayer', demo, preset, before, w, h, runs, gpuMsMean (min of the runs' means), gpuMsP95 + fps (of that best run),
//     means: [per run], method ('timer-query' | 'sync'), gpu, frames }      or, on failure, { ..., error: 'timeout', framesSeen }
// stderr: progress, page console errors / pageerrors (prefixed with two spaces). Exit code 1 if anything failed.
// Usage: node matlayer/bench.mjs
// Env: W, H (viewport, default 1920x1080), DEMOS (gallery,sandworm,primitives), PRESETS (high; any of draft,high,ultra), RUNS (3),
//      FRAMES (300 measured frames), WARM (60 frames skipped first), VIEW (optional view name, passed as &view=), BEFORE=1 (also
//      bench each demo with &before=1 = without the material layer, so the cost of the layer is visible), TIMEOUT (seconds per
//      run, default 600), OUT (optional dir: writes bench.json with all runs), HEADED=1 (visible window; recommended on Windows
//      laptops), CHROME (executable; default: installed Google Chrome), PORT (existing server),
//      ML (layer knob overrides passed as &ml=, e.g. ML=curvature:0,bump:0,triMinWeight:0.1), TEX (texture-array size, &tex=),
//      ANGLE (vulkan | d3d11 | gl | swiftshader; default vulkan on Windows, gl elsewhere; swiftshader = software smoke test).
import { chromium } from 'playwright-core';
import fs from 'fs';
import path from 'path';
import { startServer } from '../tools/serve.mjs';

const env = process.env;
const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
const W = +(env.W || 1920), H = +(env.H || 1080);
const demos = list(env.DEMOS || 'gallery,sandworm,primitives');
const presets = list(env.PRESETS || 'high');
const RUNS = Math.max(1, +(env.RUNS || 3)), FRAMES = +(env.FRAMES || 300), WARM = +(env.WARM ?? 60);
const view = env.VIEW || '';
const withBefore = env.BEFORE === '1';
const timeoutMs = +(env.TIMEOUT || 600) * 1000;
const out = env.OUT ? path.resolve(env.OUT) : null;
// Vulkan on Windows: D3D11 (Chrome's default) compiles the big SDF shader for minutes, and gl picks the Intel iGPU on hybrid laptops
const angle = env.ANGLE || (process.platform === 'win32' ? 'vulkan' : 'gl');
const log = (...a) => console.error(...a);

let srv = null, port = +(env.PORT || 0);
if (!port) { port = 5300 + Math.floor(Math.random() * 600); srv = await startServer(port); }

const exe = env.CHROME || (process.platform === 'linux' && fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : null);
const browser = await chromium.launch({
  ...(exe ? { executablePath: exe } : { channel: 'chrome' }),
  headless: !env.HEADED,
  args: [`--use-angle=${angle}`, '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu', '--disable-gpu-vsync',
    '--disable-frame-rate-limit', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--enable-unsafe-webgpu', '--enable-features=Vulkan', ...(angle === 'swiftshader' ? ['--enable-unsafe-swiftshader'] : [])],
});

// One run = one fresh page (a busy GPU process can stall navigation of a long-running page; programs compile again).
async function run(url) {
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  page.on('console', (m) => { if (m.type() === 'error') log('  [console]', m.text().slice(0, 300)); });
  page.on('pageerror', (e) => log('  [pageerror]', e.message));
  const t0 = Date.now();
  try {
    await page.goto(url, { waitUntil: 'commit', timeout: timeoutMs });
    await page.waitForFunction(() => window.__bench?.done === true, null, { timeout: Math.max(1000, timeoutMs - (Date.now() - t0)), polling: 100 });
    const b = await page.evaluate(() => window.__bench);
    if (!Number.isFinite(b.gpuMsMean)) return { error: 'no samples', framesSeen: b.frames ?? 0 };
    return { ...b, seconds: +((Date.now() - t0) / 1000).toFixed(1) };
  } catch (e) {
    const framesSeen = await page.evaluate(() => window.__bench?.frames ?? 0).catch(() => 0);
    const timeout = /timeout/i.test(e.name + ' ' + e.message);
    if (!timeout) log(`  run failed: ${e.message.split('\n')[0]}`);
    return { error: timeout ? 'timeout' : 'failed', framesSeen };
  } finally {
    await page.close({ runBeforeUnload: false }).catch(() => {});
  }
}

const all = [];
let failed = false;
log(`matlayer bench: ${W}x${H}, ANGLE ${angle}, demos ${demos.join(',')}, presets ${presets.join(',')}, ${RUNS} run(s) x ${FRAMES} frames (+${WARM} warm-up)${withBefore ? ', before + after' : ''}`);
for (const demo of demos) for (const preset of presets) for (const before of withBefore ? [true, false] : [false]) {
  const q = new URLSearchParams({ demo, quality: preset, bench: '1', frames: FRAMES, warm: WARM, ...(view ? { view } : {}), ...(before ? { before: '1' } : {}),
    ...(env.ML && !before ? { ml: env.ML } : {}), ...(env.TEX ? { tex: env.TEX } : {}) });
  const url = `http://localhost:${port}/examples/materials-showcase/preview.html?${q}`;
  const label = `${demo} ${preset}${before ? ' (before)' : ''}`;
  const runs = [];
  let err = null;
  for (let i = 0; i < RUNS; i++) {
    const r = await run(url);
    all.push({ demo, preset, before, run: i, ...r });
    if (r.error) { err = r; log(`[${label}] run ${i + 1}/${RUNS}: ${r.error} after ${r.framesSeen} measured frames`); break; }   // the other runs of this config would fail the same way
    runs.push(r);
    log(`[${label}] run ${i + 1}/${RUNS}: ${r.gpuMsMean} ms mean, ${r.gpuMsP95} ms p95, ${r.fps} fps (${r.method}, ${r.w}x${r.h}, ${r.frames} frames, ${r.seconds} s) on "${r.gpu}"`);
  }
  const best = runs.reduce((a, b) => (a && a.gpuMsMean <= b.gpuMsMean ? a : b), null);
  const line = { module: 'matlayer', demo, preset, before, w: best?.w ?? W, h: best?.h ?? H, runs: runs.length,
    ...(best ? { gpuMsMean: best.gpuMsMean, gpuMsP95: best.gpuMsP95, fps: best.fps, means: runs.map((r) => r.gpuMsMean), method: best.method, gpu: best.gpu, frames: best.frames } : {}),
    ...(err ? { error: err.error, framesSeen: err.framesSeen } : {}) };
  if (err) failed = true;
  console.log(JSON.stringify(line));
}
await browser.close();
srv?.close();

if (out) {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'bench.json'), JSON.stringify({ module: 'matlayer', angle, W, H, frames: FRAMES, warm: WARM, view: view || null, runs: all }, null, 2));
  log(`-> ${path.join(out, 'bench.json')}`);
}
process.exit(failed ? 1 : 0);
