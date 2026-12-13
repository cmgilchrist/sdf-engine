// Headless video render: node tools/video.mjs <asset> [--view turntable-build] [--seconds 10] [--fps 24] [--w 960 --h 540]
//   [--spp 4] [--q low|high] [--q key=value ...] [--<key> <value> ...] [--jobs N] [--pages 1] [--port 5180]
//   [--out <asset>/media/<view>.mp4] [--frames-dir DIR] [--gpu]
// Renders http://localhost:<port>/<asset>/preview.html?shot=<view>&t=<i/fps>&w=&h=&spp= for i in [0, seconds*fps)
// Unknown --key value options and --q key=value pairs are appended to the URL (e.g. --mode desert -> &mode=desert).
// --gpu is not a URL param. Windows NVIDIA RTX PRO 4000 Blackwell Laptop GPU renders use ANGLE Vulkan (env ANGLE overrides the backend).
// Without it, rendering uses SwiftShader.
// into a temp folder (resumable: frames already rendered with the same args are skipped), then encodes with ffmpeg
// (H.264, yuv420p, crf 20, +faststart). Frames are never deleted. Env: CHROME (browser executable; not used with --gpu).
import { chromium } from 'playwright-core';
import { startServer } from './serve.mjs';
import { spawn, spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------- args ----------
const argv = process.argv.slice(2);
const opt = {}; const pos = []; const qList = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    let k, v;
    const eq = a.indexOf('=');
    if (eq > 0) { k = a.slice(2, eq); v = a.slice(eq + 1); }
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) { k = a.slice(2); v = argv[++i]; }
    else { k = a.slice(2); v = true; }
    if (k === 'q' && typeof v === 'string') qList.push(v); else opt[k] = v;
  } else pos.push(a);
}
// Default view per asset (anything else needs --view).
const DEFAULT_VIEW = { 'examples/sandworm': 'turntable-build', 'examples/chase': 'director', 'examples/creature': 'follow' };
const KNOWN = new Set(['view', 'seconds', 'fps', 'w', 'h', 'spp', 'q', 'jobs', 'pages', 'port', 'out', 'frames-dir', 'help', 'gpu']);
if (opt.help || opt.h === true || !pos[0]) {
  console.log(`usage: node tools/video.mjs <asset> [--view turntable-build] [--seconds 10] [--fps 24] [--w 960 --h 540] [--spp 4]
       [--q low|high] [--q key=value] [--<key> <value>] [--jobs N] [--pages P] [--port 5180]
       [--out <asset>/media/<view>.mp4] [--frames-dir DIR] [--gpu]
  --view   shot view (default: ${Object.entries(DEFAULT_VIEW).map(([a, v]) => a + ' -> ' + v).join(', ')})
  extra URL params: --mode desert, --stage loop, or --q mode=desert (repeatable)
  --gpu    Windows RTX PRO 4000 Blackwell: channel chrome, ANGLE Vulkan (env ANGLE overrides), --enable-gpu --ignore-gpu-blocklist --force_high_performance_gpu. Without it, rendering uses SwiftShader.
  --jobs   browser processes rendering in parallel (default ${defaultJobs()})
  --pages  pages per browser (default 1; SwiftShader runs one GPU process per browser, so prefer more --jobs)
  Re-running with the same asset/view/fps/w/h/spp/q resumes into the same temp frame folder.`);
  process.exit(pos[0] ? 0 : 1);
}
function defaultJobs() { return Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2))); }
const num = (k, d) => { const v = opt[k]; if (v == null || v === true) return d; const n = Number(v); if (!Number.isFinite(n)) { console.error(`--${k} must be a number`); process.exit(1); } return n; };

const asset = pos[0].replace(/[\\/]+$/, '');
const view = typeof opt.view === 'string' ? opt.view : DEFAULT_VIEW[path.basename(asset)];
if (!view) { console.error(`--view <name> is required for '${asset}' (no default view).`); process.exit(1); }
const seconds = num('seconds', 10);
const fps = num('fps', 24);
const W = Math.round(num('w', 960)), H = Math.round(num('h', 540));
const spp = Math.round(num('spp', 4));
// --q low|high is the quality preset; --q key=value and unknown --key value options become extra URL params.
const extra = {};
let quality = null;
for (const v of qList) { const eq = v.indexOf('='); if (eq > 0) extra[v.slice(0, eq)] = v.slice(eq + 1); else quality = v; }
for (const [k, v] of Object.entries(opt)) if (!KNOWN.has(k)) extra[k] = v === true ? '1' : String(v);
const jobs = Math.max(1, Math.round(num('jobs', defaultJobs())));
const pagesPer = Math.max(1, Math.round(num('pages', 1)));
const port = Math.round(num('port', 5180));
const out = path.resolve(typeof opt.out === 'string' ? opt.out : path.join(root, asset, 'media', `${view}.mp4`));
const nFrames = Math.max(1, Math.round(seconds * fps));
const pageFile = path.join(root, asset, 'preview.html');
if (!fs.existsSync(pageFile)) { console.error(`No preview page: ${pageFile}`); process.exit(1); }

// Frame folder keyed by everything that changes pixels (not seconds: a longer clip reuses the frames it shares).
const key = { asset, view, fps, W, H, spp, quality, ...(Object.keys(extra).length ? { extra } : {}) };
const hash = crypto.createHash('sha1').update(JSON.stringify(key)).digest('hex').slice(0, 10);
const framesDir = path.resolve(typeof opt['frames-dir'] === 'string' ? opt['frames-dir'] : path.join(os.tmpdir(), `sdf-video-${asset.replace(/[^\w-]+/g, '_')}-${view}-${hash}`));
fs.mkdirSync(framesDir, { recursive: true });
fs.writeFileSync(path.join(framesDir, 'args.json'), JSON.stringify({ ...key, seconds, nFrames }, null, 1));
const framePath = (i) => path.join(framesDir, `frame_${String(i).padStart(5, '0')}.png`);
const fmtT = (i) => String(+(i / fps).toFixed(6));
const fmtDur = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}h${String(m).padStart(2, '0')}m` : m ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${s}s`; };

const isDone = (i) => { try { return fs.statSync(framePath(i)).size > 0; } catch { return false; } };
const todo = [];
for (let i = 0; i < nFrames; i++) if (!isDone(i)) todo.push(i);
console.log(`${asset}/${view}: ${nFrames} frames @ ${fps} fps, ${W}x${H}, spp ${spp}${quality ? ', q ' + quality : ''}${Object.keys(extra).length ? ', ' + new URLSearchParams(extra) : ''}`);
console.log(`frames: ${framesDir}`);
console.log(`${nFrames - todo.length} already rendered, ${todo.length} to go; ${jobs} browser(s) x ${pagesPer} page(s)`);

// ---------- render ----------
if (todo.length) {
  const srv = await startServer(port);
  const exe = process.env.CHROME || (fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : null);
  const launch = () => chromium.launch(opt.gpu ? {
    channel: 'chrome',
    args: [`--use-angle=${process.env.ANGLE || 'vulkan'}`, '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu'],
  } : {
    ...(exe ? { executablePath: exe } : { channel: 'chrome' }),
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox'],
  });
  const queue = todo.slice();
  const retries = new Map();
  const failed = [];
  const t0 = Date.now();
  let done = 0, frameSecSum = 0;
  const progress = (i, sec, info) => {
    done++; frameSecSum += sec;
    const el = (Date.now() - t0) / 1000;
    const rate = done / el; // frames/s across all workers
    const left = todo.length - done - failed.length;
    process.stdout.write(`[${String(done).padStart(String(todo.length).length)}/${todo.length}] frame ${i} t=${fmtT(i)}  ${sec.toFixed(1)}s` +
      `  avg ${(el / done).toFixed(2)}s/frame wall  elapsed ${fmtDur(el)}  ETA ${fmtDur(left / rate)}${info?.spp != null && info.spp !== spp ? `  (page spp ${info.spp})` : ''}\n`);
  };

  const worker = async (wid) => {
    let browser = null;
    const pages = [];
    const ensure = async () => {
      if (browser && browser.isConnected()) return;
      browser = await launch();
      pages.length = 0;
      for (let k = 0; k < pagesPer; k++) {
        const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
        page.on('console', (m) => { if (m.type() === 'error') console.log(`  [w${wid} console]`, m.text().slice(0, 600)); });
        page.on('pageerror', (e) => console.log(`  [w${wid} pageerror]`, e.message));
        pages.push(page);
      }
    };
    const runPage = async (page) => {
      while (queue.length) {
        const i = queue.shift();
        const q = new URLSearchParams({ shot: view, t: fmtT(i), w: W, h: H, spp, ...(quality ? { q: quality } : {}), ...extra });
        const url = `http://localhost:${port}/${asset.split(/[\\/]+/).join('/')}/preview.html?${q}`;
        const ft = Date.now();
        try {
          await page.goto(url, { timeout: 600000 });
          await page.waitForFunction(() => window.__labReady === true, null, { timeout: 600000, polling: 100 });
          const info = await page.evaluate(() => window.__labInfo || {});
          const part = framePath(i).replace(/\.png$/, '.part.png');
          await page.screenshot({ path: part });
          fs.renameSync(part, framePath(i)); // atomic: an interrupted render never leaves a truncated frame_*.png
          progress(i, (Date.now() - ft) / 1000, info);
        } catch (e) {
          const n = (retries.get(i) || 0) + 1; retries.set(i, n);
          console.log(`  frame ${i} failed (try ${n}): ${String(e.message).split('\n')[0]}`);
          if (n < 2) queue.push(i); else failed.push(i); // retry once
          if (!browser.isConnected()) throw new Error('browser disconnected');
        }
      }
    };
    while (queue.length) {
      try { await ensure(); await Promise.all(pages.map(runPage)); }
      catch (e) { console.log(`  worker ${wid}: ${e.message}; relaunching browser`); try { await browser?.close(); } catch {} browser = null; }
    }
    try { await browser?.close(); } catch {}
  };
  // Stagger browser start-up a little so shader compiles don't all collide.
  await Promise.all(Array.from({ length: Math.min(jobs, todo.length) }, (_, w) => new Promise((r) => setTimeout(r, w * 300)).then(() => worker(w))));
  srv.close();
  const el = (Date.now() - t0) / 1000;
  console.log(`rendered ${done} frames in ${fmtDur(el)} (${(el / Math.max(1, done)).toFixed(2)} s/frame wall, ${(frameSecSum / Math.max(1, done)).toFixed(2)} s/frame per page)`);
  if (failed.length) {
    console.error(`FAILED frames: ${failed.sort((a, b) => a - b).join(', ')} — re-run the same command to retry them (frames kept in ${framesDir}).`);
    process.exit(2);
  }
}

// ---------- encode ----------
const missing = [];
for (let i = 0; i < nFrames; i++) if (!isDone(i)) missing.push(i);
if (missing.length) { console.error(`Missing frames: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? ' …' : ''} — re-run to render them.`); process.exit(2); }

const probe = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', shell: false });
if (probe.error || probe.status !== 0) {
  console.error('\nffmpeg was not found on PATH, so the video was not encoded.');
  console.error(`The ${nFrames} rendered frames are kept in:\n  ${framesDir}`);
  if (process.platform === 'win32') console.error('Install ffmpeg on Windows with:\n  winget install ffmpeg\n(or: winget install Gyan.FFmpeg; then open a new terminal so PATH updates) and re-run the same command — frames are reused, only encoding runs.');
  else if (process.platform === 'darwin') console.error('Install ffmpeg with:  brew install ffmpeg   then re-run the same command (frames are reused).');
  else console.error('Install ffmpeg (e.g. sudo apt install ffmpeg) and re-run the same command (frames are reused).');
  process.exit(3);
}
fs.mkdirSync(path.dirname(out), { recursive: true });
const ffArgs = ['-hide_banner', '-loglevel', 'error', '-stats', '-y',
  '-framerate', String(fps), '-start_number', '0', '-i', path.join(framesDir, 'frame_%05d.png'),
  '-frames:v', String(nFrames),
  '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', // yuv420p needs even dimensions
  '-c:v', 'libx264', '-preset', 'slow', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out];
console.log(`ffmpeg → ${out}`);
const code = await new Promise((r) => { const p = spawn('ffmpeg', ffArgs, { stdio: 'inherit', shell: false }); p.on('error', () => r(-1)); p.on('close', r); });
if (code !== 0) { console.error(`ffmpeg failed (exit ${code}); frames kept in ${framesDir}`); process.exit(4); }
const sz = fs.statSync(out).size;
console.log(`wrote ${out}  (${(sz / 1024 / 1024).toFixed(2)} MB, ${nFrames} frames, ${(nFrames / fps).toFixed(2)} s)`);
