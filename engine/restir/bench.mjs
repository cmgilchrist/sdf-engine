// GPU benchmark of the ReSTIR many-lights demo (examples/manylights/preview.html?bench=1): per page mode and quality preset,
// RUNS fresh pages render the live demo (orbit camera, moving lights) and report per-frame GPU milliseconds
// (EXT_disjoint_timer_query_webgl2 summed over all passes; 'finish' = wall time of render + gl.finish without the extension).
// Usage: node engine/restir/bench.mjs
// Prints exactly one JSON line per demo/preset to stdout (everything else goes to stderr):
//   {"demo":"manylights-restir","preset":"high","w":1920,"h":1080,"lights":1024,"runs":3,"gpuMsMean":..,"gpuMsP95":..,"fps":..,
//    "means":[..],"timer":"query","gpu":"..","internal":"1920x1080","passMs":{..}|null}
//   gpuMsMean = the smallest per-run mean; gpuMsP95 / fps / passMs are those of that run. A failed entry has "error"; exit code 1.
// Env: W, H (viewport = render size, default 1920x1080), RUNS (3), PRESETS (high; comma list of draft,high,ultra),
//      DEMOS (restir,plain: the page modes), LIGHTS (1024), FRAMES (300), WARM (60), PASSMS=1 (per-pass timers: one pass is timed
//      per frame, round-robin, so a timed 'frame' is a cycle of ~15 frames; FRAMES defaults to 24 cycles then, and
//      gpuMsMean is the sum of the per-pass means: take totals and p95 from a run without PASSMS),
//      OUT (directory: also writes bench.json there), EXTRA (extra query string, e.g. "scale=0.75&candidates=4"),
//      HEADED=1 (visible window; recommended on Windows laptops), CHROME (executable; default: installed Google Chrome),
//      PORT (existing server; otherwise the script starts its own), ANGLE (vulkan | d3d11 | gl | swiftshader; default vulkan
//      on Windows, gl elsewhere).
import { chromium } from 'playwright-core';
import fs from 'fs';
import path from 'path';
import { startServer } from '../tools/serve.mjs';

const env = process.env;
const list = (v, d) => (v || d).split(',').map((s) => s.trim()).filter(Boolean);
const W = +(env.W || 1920), H = +(env.H || 1080), RUNS = Math.max(1, +(env.RUNS || 3));
const presets = list(env.PRESETS, 'high'), demos = list(env.DEMOS, 'restir,plain');
const LIGHTS = +(env.LIGHTS || 1024), FRAMES = +(env.FRAMES || (env.PASSMS === '1' ? 24 : 300)), WARM = +(env.WARM || 60);
const extra = (env.EXTRA || '').replace(/^[?&]+/, '');
// Vulkan on Windows: D3D11 (Chrome's default) compiles big SDF shaders for minutes, and gl picks the iGPU on hybrid laptops
const angle = env.ANGLE || (process.platform === 'win32' ? 'vulkan' : 'gl');
const log = (...a) => console.error(...a);
const first = (e) => String(e?.message || e).split('\n')[0];

let srv = null, browser = null, failed = false;
const entries = [];
try {
  let port = +(env.PORT || 0);
  if (!port) { port = 5300 + Math.floor(Math.random() * 600); srv = await startServer(port); }
  const exe = env.CHROME || (process.platform === 'linux' && fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : null);
  browser = await chromium.launch({
    ...(exe ? { executablePath: exe } : { channel: 'chrome' }),
    headless: !env.HEADED,
    args: [`--use-angle=${angle}`, '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu', '--disable-gpu-vsync',
      '--disable-frame-rate-limit', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      '--enable-unsafe-webgpu', '--enable-features=Vulkan', ...(angle === 'swiftshader' ? ['--enable-unsafe-swiftshader'] : [])],
  });

  // one run = one fresh page (a busy GPU process can stall navigation of a long-running page)
  async function run(mode, quality) {
    const q = new URLSearchParams({ bench: 1, mode, quality, lights: LIGHTS, frames: FRAMES, warm: WARM, ...(env.PASSMS === '1' ? { passms: 1 } : {}) });
    const url = `http://localhost:${port}/examples/manylights/preview.html?${q}${extra ? '&' + extra : ''}`;
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    const errs = [];
    page.on('console', (m) => { if (m.type() === 'error') { errs.push(m.text().slice(0, 300)); log('  [console]', m.text().slice(0, 300)); } });
    page.on('pageerror', (e) => { errs.push(e.message); log('  [pageerror]', e.message); });
    try {
      await page.goto(url, { waitUntil: 'commit', timeout: 300000 });
      const t0 = Date.now(), limit = 900000;
      let last = -1, b = null;
      for (;;) {   // poll (no waitForFunction: progress goes to stderr, and a page error ends the wait early)
        b = await page.evaluate(() => window.__bench || null);
        if (b?.done) break;
        if (b?.error) throw new Error(`page: ${b.error}`);
        if (!b && errs.length && Date.now() - t0 > 20000) throw new Error(`page error: ${errs[0]}`);
        if (Date.now() - t0 > limit) throw new Error(`timeout after ${limit / 1000}s (${b ? b.frames + ' frames' : 'bench never started'})`);
        if (b && b.frames !== last && Date.now() - t0 > 5000) { last = b.frames; log(`    ... ${b.frames} frames, ${((Date.now() - t0) / 1000).toFixed(0)}s`); }
        await page.waitForTimeout(250);
      }
      if (b.error) throw new Error(`page: ${b.error}`);
      // the page gives up after warm + 4 x frames ticks; with an unthrottled rAF on a slow GPU the timer queries may not have resolved by then
      if (!Number.isFinite(b.gpuMsMean)) throw new Error(`bench finished with ${b.frames ?? 0} timed frames and no gpuMsMean (timer '${b.timer}': the page stopped before its timer queries resolved)`);
      if (b.frames < FRAMES) log(`    note: only ${b.frames} of ${FRAMES} frames were timed`);
      return b;
    } finally { await page.close({ runBeforeUnload: false }).catch(() => {}); }
  }

  const r3 = (x) => (Number.isFinite(x) ? +x.toFixed(3) : null);
  for (const mode of demos) for (const preset of presets) {
    const head = { demo: `manylights-${mode}`, preset, w: W, h: H };
    const runs = [];
    let error = null;
    for (let i = 0; i < RUNS && !error; i++) {
      try {
        const b = await run(mode, preset);
        runs.push(b);
        log(`  ${head.demo} ${preset} run ${i + 1}/${RUNS}: ${r3(b.gpuMsMean)} ms mean, ${r3(b.gpuMsP95)} ms p95, ${r3(b.fps)} fps (${b.timer}, ${b.frames} frames)`);
      } catch (e) { error = first(e); log(`  ${head.demo} ${preset} run ${i + 1}/${RUNS} FAILED: ${error}`); }
    }
    let entry;
    if (error) { failed = true; entry = { ...head, lights: LIGHTS, runs: runs.length, error, means: runs.map((b) => r3(b.gpuMsMean)) }; }
    else {
      const best = runs.reduce((a, b) => (b.gpuMsMean < a.gpuMsMean ? b : a)), info = best.info || {};
      const size = (s) => (s && s.w ? `${s.w}x${s.h}` : null);
      entry = {
        ...head, lights: info.lights ?? LIGHTS, runs: runs.length, gpuMsMean: r3(best.gpuMsMean), gpuMsP95: r3(best.gpuMsP95), fps: r3(best.fps),
        means: runs.map((b) => r3(b.gpuMsMean)), timer: best.timer ?? null, gpu: info.gpu ?? null, internal: size(info.internal),
        passMs: best.passMs ? Object.fromEntries(Object.entries(best.passMs).map(([k, v]) => [k, r3(v)])) : null,
      };
      const o = size(info.output);
      if (o && o !== `${W}x${H}`) log(`  note: the page reports an output size of ${o}, not the ${W}x${H} viewport`);
    }
    entries.push(entry);
    console.log(JSON.stringify(entry));
  }
  if (env.OUT) {
    const out = path.resolve(env.OUT);
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'bench.json'), JSON.stringify({ w: W, h: H, lights: LIGHTS, frames: FRAMES, warm: WARM, runs: RUNS, angle, extra, entries }, null, 2));
    log(`-> ${path.join(out, 'bench.json')}`);
  }
} catch (e) { failed = true; log(`bench failed: ${first(e)}`); }
finally {
  await browser?.close().catch(() => {});
  srv?.close();
}
process.exitCode = failed ? 1 : 0;
