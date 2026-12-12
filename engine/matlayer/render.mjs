// Material-layer media render: stills (after / before the material layer, plus side-by-side pairs) and a short video per demo
// of the materials showcase, via the page's deterministic shot mode:
//   /examples/materials-showcase/preview.html?demo=<demo>&quality=<q>&shot=<view>&t=<s>&w=&h=&spp=[&before=1]
// Stills: <OUT>/<demo>-<view>.png, <OUT>/<demo>-<view>-before.png and <OUT>/<demo>-<view>-before-after.png (ffmpeg hstack,
// before on the left). Video: frames t = i / FPS for i in [0, SECONDS * FPS) into <OUT>/frames/<demo>/f%05d.png (resumable:
// frames already rendered with the same settings are skipped; frames are never deleted afterwards), then <OUT>/<demo>.mp4
// (H.264, yuv420p, crf 18, +faststart). Prints one summary line per output file; exit code 1 if any output failed.
// Usage: node matlayer/render.mjs
// Env: OUT (output dir, default examples/materials-showcase/media-out), W, H (default 1920x1080), SPP (stills, default 16),
//      VSPP (video frames, default 2), SECONDS (8), FPS (30), DEMOS (gallery,sandworm,primitives), STILLS=0 / VIDEO=0 (skip
//      either), BEFORE=0 (skip the "before" stills and pairs), QUALITY (draft | high | ultra, default high),
//      JOBS (browser processes rendering in parallel, default min(4, cpus / 2)), GPU=1 (real GPU: ANGLE env, default vulkan on
//      Windows, gl elsewhere; default without it: SwiftShader), CHROME (executable; default: installed Google Chrome),
//      HEADED=1 (visible window), PORT (existing server).
import { chromium } from 'playwright-core';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { startServer } from '../tools/serve.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Shot table. stills: [view, t]; before: views that also get a "before" still (same t) and a before-after pair.
const SHOTS = {
  gallery: { stills: [['gallery', 1.5], ['pbr', 1.5], ['procedural', 1.5], ['wear', 1.5], ['decals', 1.5], ['displace', 1.5], ['housing', 1.5]], before: ['gallery', 'wear'], video: 'gallery' },
  sandworm: { stills: [['turntable', 0], ['maw', 0]], before: ['turntable', 'maw'], video: 'turntable' },
  primitives: { stills: [['library', 0], ['blends', 0]], before: ['library', 'blends'], video: 'library' },
};

const env = process.env;
const out = env.OUT ? path.resolve(env.OUT) : path.join(root, 'examples', 'materials-showcase', 'media-out');
const W = +(env.W || 1920), H = +(env.H || 1080);
const SPP = +(env.SPP || 16), VSPP = +(env.VSPP || 2);
const seconds = +(env.SECONDS || 8), fps = +(env.FPS || 30);
const demos = (env.DEMOS || Object.keys(SHOTS).join(',')).split(',').map((s) => s.trim()).filter(Boolean);
const doStills = env.STILLS !== '0', doVideo = env.VIDEO !== '0', doBefore = env.BEFORE !== '0';
const quality = env.QUALITY || 'high';
const jobs = Math.max(1, Math.round(+(env.JOBS || Math.min(4, Math.floor(os.cpus().length / 2)))));
const nFrames = Math.max(1, Math.round(seconds * fps));
const unknown = demos.filter((d) => !SHOTS[d]);
if (unknown.length) { console.error(`unknown demo(s): ${unknown.join(', ')} (${Object.keys(SHOTS).join(', ')})`); process.exit(1); }
fs.mkdirSync(out, { recursive: true });

const log = (...a) => console.error(...a);
const secs = (t0) => +((Date.now() - t0) / 1000).toFixed(1);
const failures = [];
const summary = (file, s, note = '') => console.log(`${file}  ${s} s${note ? '  ' + note : ''}`);
const fail = (file, why) => { failures.push(file); console.log(`${file}  FAILED: ${why}`); };
const isDone = (f) => { try { return fs.statSync(f).size > 0; } catch { return false; } };

let srv = null, port = +(env.PORT || 0);
if (!port) { port = 5300 + Math.floor(Math.random() * 600); srv = await startServer(port); }

const exe = env.CHROME || (process.platform === 'linux' && fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : null);
const angle = env.ANGLE || (process.platform === 'win32' ? 'vulkan' : 'gl');
const launch = () => chromium.launch({
  ...(exe ? { executablePath: exe } : { channel: 'chrome' }),
  headless: !env.HEADED,
  args: env.GPU === '1'
    ? [`--use-angle=${angle}`, '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu', '--disable-gpu-vsync',
      '--disable-frame-rate-limit', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      '--enable-unsafe-webgpu', '--enable-features=Vulkan', ...(angle === 'swiftshader' ? ['--enable-unsafe-swiftshader'] : [])]
    : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox'],
});

const shotUrl = ({ demo, view, t, spp, before }) => {
  const q = new URLSearchParams({ demo, quality, shot: view, t: String(+t.toFixed(6)), w: W, h: H, spp, ...(before ? { before: '1' } : {}) });
  return `http://localhost:${port}/examples/materials-showcase/preview.html?${q}`;
};

// One shot: new page, wait for the final frame, screenshot (to a .part file first: an interrupted render never leaves a truncated png).
async function shoot(browser, job, tag) {
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  page.on('console', (m) => { if (m.type() === 'error') log(`  [${tag} console]`, m.text().slice(0, 300)); });
  page.on('pageerror', (e) => log(`  [${tag} pageerror]`, e.message));
  try {
    await page.goto(shotUrl(job), { timeout: 900000 });
    await page.waitForFunction(() => window.__labReady === true, null, { timeout: 1800000, polling: 250 });
    const info = await page.evaluate(() => window.__labInfo || {});
    if (info.error) throw new Error(`page: ${info.error}`);
    const part = job.file.replace(/\.png$/, '.part.png');
    await page.screenshot({ path: part, timeout: 120000 });
    fs.renameSync(part, job.file);
  } finally {
    await page.close({ runBeforeUnload: false }).catch(() => {});
  }
}

// Renders all jobs ({ demo, view, t, spp, before, file }) with up to JOBS browsers, each pulling from the shared queue; a failed
// shot is retried up to 2 times. onDone(job, seconds) / onFail(job, message) report per shot.
async function renderAll(list, onDone, onFail) {
  const queue = list.slice(), tries = new Map();
  const worker = async (wid) => {
    let browser = null;
    while (queue.length) {
      const job = queue.shift(), t0 = Date.now();
      try {
        if (!browser || !browser.isConnected()) browser = await launch();
        await shoot(browser, job, `w${wid}`);
        onDone(job, secs(t0));
      } catch (e) {
        const n = (tries.get(job) || 0) + 1, msg = String(e.message).split('\n')[0];
        tries.set(job, n);
        log(`  ${path.basename(job.file)} failed (try ${n}): ${msg}`);
        if (n <= 2) queue.push(job); else onFail(job, msg);
        if (browser && !browser.isConnected()) browser = null;
      }
    }
    try { await browser?.close(); } catch {}
  };
  // stagger browser start-up a little so shader compiles don't all collide
  await Promise.all(Array.from({ length: Math.min(jobs, list.length) }, (_, w) => new Promise((r) => setTimeout(r, w * 300)).then(() => worker(w))));
}

const ffmpeg = (args) => {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8', shell: false });
  if (r.error) return `ffmpeg not found on PATH (${r.error.code})`;
  return r.status === 0 ? null : `ffmpeg exit ${r.status}: ${(r.stderr || '').trim().split('\n').pop()}`;
};

log(`matlayer render: ${demos.join(',')}  ${W}x${H}  quality ${quality}  ${env.GPU === '1' ? 'GPU (ANGLE ' + angle + ')' : 'SwiftShader'}  ${jobs} browser(s)  -> ${out}`);

// ---------- stills ----------
if (doStills) {
  const stills = [], pairs = [];
  for (const demo of demos) for (const [view, t] of SHOTS[demo].stills) {
    const after = path.join(out, `${demo}-${view}.png`);
    stills.push({ demo, view, t, spp: SPP, before: false, file: after });
    if (doBefore && SHOTS[demo].before.includes(view)) {
      const before = path.join(out, `${demo}-${view}-before.png`);
      stills.push({ demo, view, t, spp: SPP, before: true, file: before });
      pairs.push({ before, after, file: path.join(out, `${demo}-${view}-before-after.png`) });
    }
  }
  log(`stills: ${stills.length} shots at ${SPP} spp`);
  const ok = new Set();
  await renderAll(stills, (job, s) => { ok.add(job.file); summary(job.file, s); }, (job, msg) => fail(job.file, msg));
  for (const p of pairs) {
    if (!ok.has(p.before) || !ok.has(p.after)) { fail(p.file, 'missing still'); continue; }
    const t0 = Date.now();
    const err = ffmpeg(['-i', p.before, '-i', p.after, '-filter_complex', 'hstack=inputs=2', '-frames:v', '1', '-update', '1', p.file]);
    if (err) fail(p.file, err); else summary(p.file, secs(t0));
  }
}

// ---------- videos ----------
if (doVideo) {
  for (const demo of demos) {
    const view = SHOTS[demo].video, mp4 = path.join(out, `${demo}.mp4`), dir = path.join(out, 'frames', demo);
    const t0 = Date.now();
    fs.mkdirSync(dir, { recursive: true });
    // frames rendered with other settings are stale: drop them (seconds is not part of the key, a longer clip reuses frames)
    const key = JSON.stringify({ demo, view, fps, W, H, spp: VSPP, quality }), keyFile = path.join(dir, 'args.json');
    if (fs.existsSync(keyFile) && fs.readFileSync(keyFile, 'utf8') !== key) {
      for (const f of fs.readdirSync(dir)) if (/^f\d{5}(\.part)?\.png$/.test(f)) fs.rmSync(path.join(dir, f));
    }
    fs.writeFileSync(keyFile, key);
    const frame = (i) => path.join(dir, `f${String(i).padStart(5, '0')}.png`);
    const todo = [];
    for (let i = 0; i < nFrames; i++) if (!isDone(frame(i))) todo.push({ demo, view, t: i / fps, spp: VSPP, before: false, file: frame(i), i });
    log(`${demo} video: view ${view}, ${nFrames} frames @ ${fps} fps, ${VSPP} spp; ${nFrames - todo.length} already rendered, ${todo.length} to go`);
    let done = 0;
    const bad = [];
    await renderAll(todo, (job, s) => { done++; log(`  [${demo} ${done}/${todo.length}] frame ${job.i} t=${job.t.toFixed(3)}  ${s} s  (elapsed ${secs(t0)} s)`); }, (job) => bad.push(job.i));
    if (bad.length) { fail(mp4, `frames ${bad.sort((a, b) => a - b).join(', ')} failed (re-run to retry them; frames kept in ${dir})`); continue; }
    const err = ffmpeg(['-framerate', String(fps), '-start_number', '0', '-i', path.join(dir, 'f%05d.png'), '-frames:v', String(nFrames),
      '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2',   // yuv420p needs even dimensions
      '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4]);
    if (err) fail(mp4, `${err} (frames kept in ${dir})`);
    else summary(mp4, secs(t0), `(${nFrames} frames, ${(nFrames / fps).toFixed(2)} s @ ${fps} fps, ${(fs.statSync(mp4).size / 1024 / 1024).toFixed(2)} MB)`);
  }
}

srv?.close();
if (failures.length) log(`${failures.length} output(s) FAILED`);
process.exit(failures.length ? 1 : 0);
