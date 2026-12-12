// Stills and a short video of the ReSTIR many-lights demo (examples/manylights/preview.html in shot mode).
// Usage: node engine/restir/render.mjs
//   stills: <OUT>/manylights-<view>-<mode>.png for every view in STILLS and mode in MODES (+ -reference.png with REF_SPP)
//   video:  one page renders SECONDS * FPS consecutive frames (the pipeline is temporal, so frames are rendered in order on
//           the same page) into <OUT>/frames/manylights-<view>/f%05d.png, then ffmpeg (H.264, yuv420p, crf 18, +faststart)
//           -> <OUT>/manylights-<view>.mp4. Frames are kept.
// Prints progress to stderr and one JSON summary line to stdout. Exit code 1 if anything failed.
// Env: OUT (restir-out), W, H (1920x1080), QUALITY (high), LIGHTS (1024), STILLS (hall,aisle,close), MODES (restir,plain),
//      T (still time in seconds, 4), WARM (warm-up frames before a still / the first video frame, 32), REF_SPP (also write
//      the converged reference stills with this many samples), VIDEO_VIEW (orbit), SECONDS (8), FPS (30), NOVIDEO=1,
//      NOSTILLS=1, EXTRA (extra query string for every page, e.g. "scale=0.75"),
//      GPU=1 (real GPU: ANGLE vulkan on Windows, gl elsewhere; default is SwiftShader, which runs anywhere but slowly),
//      ANGLE (backend override with GPU=1), HEADED=1 (visible window), CHROME (executable; default: installed Google Chrome).
import { chromium } from 'playwright-core';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { startServer } from '../tools/serve.mjs';

const env = process.env;
const list = (v, d) => (v ?? d).split(',').map((s) => s.trim()).filter(Boolean);
const out = path.resolve(env.OUT || 'restir-out');
const W = +(env.W || 1920), H = +(env.H || 1080);
const quality = env.QUALITY || 'high', LIGHTS = +(env.LIGHTS || 1024);
const stills = env.NOSTILLS ? [] : list(env.STILLS, 'hall,aisle,close'), modes = list(env.MODES, 'restir,plain');
const T = +(env.T ?? 4), WARM = +(env.WARM ?? 32), REF_SPP = +(env.REF_SPP || 0);
const videoView = env.VIDEO_VIEW || 'orbit', SECONDS = +(env.SECONDS || 8), FPS = +(env.FPS || 30);
const extra = (env.EXTRA || '').replace(/^[?&]+/, '');
const TIMEOUT = 3600000;   // per page load / frame: SwiftShader needs minutes per 1080p frame
const log = (...a) => console.error(...a);
const first = (e) => String(e?.message || e).split('\n')[0];
const fmtDur = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}h${String(m).padStart(2, '0')}m` : m ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${s}s`; };

const summary = { out, w: W, h: H, quality, lights: LIGHTS, stills: [], video: null, errors: [] };
let srv = null, browser = null;
try {
  fs.mkdirSync(out, { recursive: true });
  const port = 5300 + Math.floor(Math.random() * 600);
  srv = await startServer(port);
  const exe = env.CHROME || (process.platform === 'linux' && fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : null);
  const angle = env.ANGLE || (process.platform === 'win32' ? 'vulkan' : 'gl');
  browser = await chromium.launch({
    ...(exe ? { executablePath: exe } : { channel: 'chrome' }),
    headless: !env.HEADED,
    args: env.GPU
      ? [`--use-angle=${angle}`, '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu', '--disable-gpu-vsync', '--disable-frame-rate-limit',
        '--disable-background-timer-throttling', '--disable-renderer-backgrounding', ...(angle === 'swiftshader' ? ['--enable-unsafe-swiftshader'] : [])]
      : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox'],
  });

  // Opens a shot-mode page and waits for the warmed-up frame; returns { page, info }. The caller closes the page.
  async function openShot(view, t, params) {
    const q = new URLSearchParams({ shot: view, t, w: W, h: H, warm: WARM, quality, lights: LIGHTS, ...params });
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    const errs = [];
    page.on('console', (m) => { if (m.type() === 'error') log('  [console]', m.text().slice(0, 400)); });
    page.on('pageerror', (e) => { errs.push(e.message); log('  [pageerror]', e.message); });
    try {
      await page.goto(`http://localhost:${port}/examples/manylights/preview.html?${q}${extra ? '&' + extra : ''}`, { timeout: TIMEOUT });
      const t0 = Date.now();
      for (;;) {   // poll, so an uncaught page error fails fast instead of waiting out the timeout
        const s = await page.evaluate(() => ({ ready: window.__labReady === true, info: window.__labInfo || null }));
        if (s.ready) { if (s.info?.error) throw new Error(`page: ${s.info.error}`); return { page, info: s.info || {} }; }
        if (s.info?.error) throw new Error(`page: ${s.info.error}`);
        if (errs.length && Date.now() - t0 > 20000) throw new Error(`page error: ${errs[0]}`);
        if (Date.now() - t0 > TIMEOUT) throw new Error('timeout waiting for __labReady');
        await page.waitForTimeout(100);
      }
    } catch (e) { await page.close().catch(() => {}); throw e; }
  }
  const snap = (page, file) => page.locator('canvas').first().screenshot({ path: file, timeout: 300000 });

  // ---------- stills ----------
  const jobs = [];
  for (const view of stills) {
    for (const mode of modes) jobs.push({ view, mode, params: { mode } });
    if (REF_SPP > 0) jobs.push({ view, mode: 'reference', params: { mode: 'reference', spp: REF_SPP } });
  }
  for (const [k, j] of jobs.entries()) {
    const file = path.join(out, `manylights-${j.view}-${j.mode}.png`), t0 = Date.now();
    try {
      const { page, info } = await openShot(j.view, T, j.params);
      try { await snap(page, file); } finally { await page.close().catch(() => {}); }
      summary.stills.push({ file, view: j.view, mode: j.mode, t: T, gpuMs: info.gpuMs ?? null, frames: info.frames ?? null });
      log(`[still ${k + 1}/${jobs.length}] ${path.basename(file)}  ${((Date.now() - t0) / 1000).toFixed(1)}s${info.gpuMs != null ? `  (GPU ${(+info.gpuMs).toFixed(2)} ms/frame)` : ''}`);
    } catch (e) { summary.errors.push(`still ${j.view}-${j.mode}: ${first(e)}`); log(`[still ${k + 1}/${jobs.length}] ${j.view}-${j.mode} FAILED: ${first(e)}`); }
  }

  // ---------- video ----------
  if (!env.NOVIDEO) {
    const n = Math.max(1, Math.round(SECONDS * FPS));
    const dir = path.join(out, 'frames', `manylights-${videoView}`), mp4 = path.join(out, `manylights-${videoView}.mp4`);
    const frame = (i) => path.join(dir, `f${String(i).padStart(5, '0')}.png`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      log(`video: ${videoView}, ${n} frames @ ${FPS} fps, ${W}x${H} -> ${dir}`);
      const { page } = await openShot(videoView, 0, { mode: 'restir' });
      const gpu = [];
      try {
        page.setDefaultTimeout(TIMEOUT);
        const t0 = Date.now();
        for (let i = 0; i < n; i++) {
          const r = await page.evaluate((t) => window.__manylights.frame(t), i / FPS);
          if (Number.isFinite(r?.gpuMs)) gpu.push(r.gpuMs);
          await snap(page, frame(i));
          if ((i + 1) % 10 === 0 || i === n - 1) {
            const el = (Date.now() - t0) / 1000, per = el / (i + 1);
            log(`  [${String(i + 1).padStart(String(n).length)}/${n}] t=${(i / FPS).toFixed(2)}  ${per.toFixed(2)} s/frame  elapsed ${fmtDur(el)}  ETA ${fmtDur(per * (n - i - 1))}`);
          }
        }
      } finally { await page.close().catch(() => {}); }
      const ff = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
      if (ff.error || ff.status !== 0) throw new Error(`ffmpeg was not found on PATH; the ${n} frames are kept in ${dir}`);
      const code = await new Promise((r) => {
        const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-framerate', String(FPS), '-start_number', '0', '-i', path.join(dir, 'f%05d.png'),
          '-frames:v', String(n), '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2',   // yuv420p needs even dimensions
          '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4], { stdio: ['ignore', 2, 2] });
        p.on('error', () => r(-1)); p.on('close', r);
      });
      if (code !== 0) throw new Error(`ffmpeg failed (exit ${code}); frames kept in ${dir}`);
      summary.video = { file: mp4, view: videoView, frames: n, fps: FPS, seconds: +(n / FPS).toFixed(3), framesDir: dir,
        gpuMs: gpu.length ? +(gpu.reduce((a, b) => a + b, 0) / gpu.length).toFixed(3) : null, bytes: fs.statSync(mp4).size };
      log(`wrote ${mp4}  (${(summary.video.bytes / 1024 / 1024).toFixed(2)} MB, ${n} frames)`);
    } catch (e) { summary.errors.push(`video ${videoView}: ${first(e)}`); log(`video FAILED: ${first(e)}`); }
  }
} catch (e) { summary.errors.push(first(e)); log(`render failed: ${first(e)}`); }
finally {
  await browser?.close().catch(() => {});
  srv?.close();
}
console.log(JSON.stringify(summary));
process.exitCode = summary.errors.length ? 1 : 0;
