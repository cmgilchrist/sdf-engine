// Headless preview renderer for library entries (stills + optional axis-sweep mp4).
//
// usage: node tools/shoot.mjs --model arm [--size 1600x1000] [--frames 32] [--quality high]
//          [--views iso-front-left,iso-rear-right,front,side,top,detail] [--no-stills]
//          [--mp4] [--mp4-size 1280x720] [--mp4-seconds 8] [--fps 30] [--mp4-samples 4] [--mp4-frames N]
//          [--orbit-deg 50] [--chrome <path>] [--headed]
//          [--joints-mp4]  auto joint demo (scene.demo(): rotary indexing+spin, machine-axis sequence, generic sweep)
//                          -> previews/joints.mp4 (mp4 size/fps/samples options apply, camera orbits)
//          [--limits [--limits-size 640x400] [--limits-frames 8]] -> previews/limits.png contact sheet
//          (stills run by default only when no mp4/limits mode is requested; add --views to force them)
//
// Writes library/<model>/previews/<view>.png, previews/axis.mp4 and previews/timing.json (merged).
// Browser: --chrome / $CHROME, else /usr/bin/google-chrome, else newest ~/.cache/ms-playwright chromium,
// else the usual Chrome install paths on Windows/macOS, else whatever playwright picks.
// Rendering uses SwiftShader (software WebGL2): slow but deterministic and GPU-independent.
import { chromium } from 'playwright-core';
import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

// headless Chrome must not see a (possibly stale) X/Wayland display, or ANGLE fails to create WebGL
function headlessEnv() { const e = { ...process.env }; delete e.DISPLAY; delete e.WAYLAND_DISPLAY; return e; }
const viewerRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const engineRoot = path.resolve(viewerRoot, '..', '..', 'engine');

// ---------- args ----------
const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const eq = a.indexOf('=');
  if (eq > 0) opt[a.slice(2, eq)] = a.slice(eq + 1);
  else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) opt[a.slice(2)] = argv[++i];
  else opt[a.slice(2)] = true;
}
const USAGE = `usage: node tools/shoot.mjs --model <id> [--size 1600x1000] [--frames 32] [--quality draft|balanced|high]
         [--views iso-front-left,iso-rear-right,front,side,top,detail] [--no-stills]
         [--mp4] [--mp4-size 1280x720] [--mp4-seconds 8] [--fps 30] [--mp4-samples 4] [--mp4-frames N] [--orbit-deg 50]
         [--joints-mp4] [--limits] [--limits-size 640x400] [--limits-frames 8]
         [--library <dir>] [--out <dir>] [--chrome <path>] [--headed]`;
if (opt.help || !opt.model || opt.model === true) { console.log(USAGE); process.exit(opt.help ? 0 : 1); }
const num = (k, d) => {
  const v = opt[k]; if (v == null || v === true) return d;
  const n = Number(v); if (!Number.isFinite(n)) { console.error(`--${k} must be a number`); process.exit(1); } return n;
};
const size = (k, d) => {
  const v = typeof opt[k] === 'string' ? opt[k] : d; const m = /^(\d+)[x:,](\d+)$/i.exec(v);
  if (!m) { console.error(`--${k} must look like 1600x1000`); process.exit(1); } return [+m[1], +m[2]];
};
const model = String(opt.model);
// --library <dir>: library folder outside the repo (default ../library); --out <dir>: previews folder
const libraryRoot = path.resolve(typeof opt.library === 'string' ? opt.library : path.resolve(viewerRoot, '..', 'library'));
const [W, H] = size('size', '1600x1000');
const [MW, MH] = size('mp4-size', '1280x720');
const samples = Math.max(1, Math.round(num('frames', 32)));
const quality = typeof opt.quality === 'string' ? opt.quality : 'high';
const ALL_VIEWS = ['iso-front-left', 'iso-rear-right', 'front', 'side', 'top', 'detail'];
const views = opt['no-stills'] || (typeof opt.views !== 'string' && (opt.mp4 || opt['joints-mp4'] || opt.limits)) ? [] : typeof opt.views === 'string' ? opt.views.split(',').map((s) => s.trim()).filter(Boolean) : ALL_VIEWS;
const doMp4 = !!opt.mp4;
const doJoints = !!opt['joints-mp4'];
const doLimits = !!opt.limits;
const [LW, LH] = size('limits-size', '640x400');
const limitSamples = Math.max(1, Math.round(num('limits-frames', 8)));
const fps = num('fps', 30);
const mp4Frames = Math.max(2, Math.round(num('mp4-frames', num('mp4-seconds', 8) * fps)));
const mp4Samples = Math.max(1, Math.round(num('mp4-samples', 4)));
const orbitDeg = num('orbit-deg', 50);
const stub = false;

const entryDir = path.join(libraryRoot, model);
const outDir = typeof opt.out === 'string' ? path.resolve(opt.out) : path.join(entryDir, 'previews');
if (!stub && !fs.existsSync(path.join(entryDir, 'manifest.json'))) {
  console.error(`No library entry: ${path.join(entryDir, 'manifest.json')}`); process.exit(1);
}
if (!views.length && !doMp4 && !doJoints && !doLimits) { console.error('Nothing to do (no views, --mp4, --joints-mp4 or --limits).'); process.exit(1); }

const fmtDur = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}h${String(m).padStart(2, '0')}m` : m ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${s}s`; };

// ---------- server ----------
async function inlineServer() {
  // Minimal fallback (used only if tools/serve.mjs cannot be imported): / -> viewer/, /library/ -> ../library/.
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.bin': 'application/octet-stream' };
  const srv = http.createServer((req, res) => {
    let u; try { u = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); return res.end(); }
    const [base, rel] = u.startsWith('/library/') ? [libraryRoot, u.slice(8)] : u.startsWith('/engine/') ? [engineRoot, u.slice(7)] : [viewerRoot, u];
    const f = path.resolve(base, '.' + path.posix.normalize('/' + rel));
    if (!f.startsWith(base + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(f, (err, data) => {
      if (err) { res.writeHead(404); return res.end('404'); }
      res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(data);
    });
  });
  await new Promise((r, j) => { srv.once('error', j); srv.listen(0, r); });
  return srv;
}
let srv;
try {
  const { startServer, setLibraryRoot } = await import('./serve.mjs');
  setLibraryRoot(libraryRoot);
  srv = await startServer(0);
  if (!srv.listening) await new Promise((r) => srv.once('listening', r));
} catch (e) {
  console.log(`[shoot] serve.mjs unavailable (${e.message.split('\n')[0]}); using inline server`);
  srv = await inlineServer();
}
const port = srv.address().port;

// ---------- browser ----------
function findChrome() {
  if (typeof opt.chrome === 'string') return opt.chrome;
  if (process.env.CHROME) return process.env.CHROME;
  if (process.platform === 'linux' && fs.existsSync('/usr/bin/google-chrome')) return '/usr/bin/google-chrome';
  const cache = process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || '', 'ms-playwright')
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
      : path.join(os.homedir(), '.cache', 'ms-playwright');
  try {
    const dirs = fs.readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => +b.split('-')[1] - +a.split('-')[1]);
    for (const d of dirs) {
      for (const sub of fs.readdirSync(path.join(cache, d))) {
        const cands = [path.join(cache, d, sub, 'chrome'), path.join(cache, d, sub, 'chrome.exe'),
          path.join(cache, d, sub, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
          path.join(cache, d, sub, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')];
        for (const c of cands) if (fs.existsSync(c)) return c;
      }
    }
  } catch { /* no cache */ }
  const sys = process.platform === 'win32'
    ? [path.join(process.env['PROGRAMFILES'] || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')]
    : process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : ['/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return sys.find((p) => p && fs.existsSync(p)) || null;
}
const exe = findChrome();
const browser = await chromium.launch({ env: opt.headed ? process.env : headlessEnv(),
  ...(exe ? { executablePath: exe } : {}),
  headless: !opt.headed,
  // --gpu vulkan|d3d11|gl: render on the real GPU (e.g. a discrete NVIDIA GPU); default SwiftShader (CPU, deterministic)
  args: (opt.gpu ? [`--use-angle=${opt.gpu === true ? 'vulkan' : opt.gpu}`, ...(String(opt.gpu).startsWith('vulkan') || opt.gpu === true ? ['--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE'] : []),
      '--force_high_performance_gpu', '--ignore-gpu-blocklist', '--enable-gpu', '--enable-webgl', '--disable-gpu-watchdog', '--disable-gpu-process-crash-limit']
    : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--use-gl=angle'])
    .concat(['--disable-gpu-sandbox', '--disable-renderer-backgrounding', '--disable-background-timer-throttling']),
});
console.log(`[shoot] ${model}${stub ? ' (STUB)' : ''}  browser ${browser.version()}  ${exe || '(playwright default)'}  server :${port}`);

let pageErrors = 0;
async function openPage(w, h) {
  const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  page.setDefaultTimeout(0);
  page.setDefaultNavigationTimeout(0);
  page.on('console', (m) => {
    // 404s are logged but not fatal on their own (a missing required file makes load() throw anyway).
    if (m.type() === 'error') { if (!/^Failed to load resource/.test(m.text())) pageErrors++; console.log('  [console.error]', m.text().slice(0, 2000), m.location()?.url ? `(${m.location().url})` : ''); }
    else if (m.type() === 'warning') console.log('  [console.warn]', m.text().slice(0, 600));
  });
  page.on('pageerror', (e) => { pageErrors++; console.log('  [pageerror]', e.message); });
  page.on('crash', () => { pageErrors++; console.log('  [page crashed]'); });
  // If vendor/ lacks the minified three build (node_modules/three 0.186 ships none), serve the unminified one.
  await page.route(/\/vendor\/three\.[\w.]+\.js(\?.*)?$/, async (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    if (fs.existsSync(path.join(viewerRoot, 'vendor', name))) return route.continue();
    const alt = path.join(viewerRoot, 'node_modules', 'three', 'build', name.replace('.min.js', '.js'));
    if (!fs.existsSync(alt)) return route.continue();
    return route.fulfill({ status: 200, contentType: 'text/javascript', body: fs.readFileSync(alt) });
  });
  const q = new URLSearchParams({ model, w, h, quality, ...(stub ? { stub: 1 } : {}) });
  const t0 = Date.now();
  await page.goto(`http://localhost:${port}/tools/shoot.html?${q}`);
  await page.waitForFunction(() => window.shoot || window.shootError, null, { timeout: 0, polling: 200 });
  const info = await page.evaluate(async () => {
    if (!window.shoot) throw new Error(window.shootError);
    return await window.shoot.ready;
  });
  console.log(`[shoot] page ${w}x${h} ready in ${((Date.now() - t0) / 1000).toFixed(1)}s  renderer: ${info.renderer?.renderer}`);
  return { page, info };
}
const writeDataUrl = (file, dataUrl) => {
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const buf = Buffer.from(b64, 'base64');
  if (file) fs.writeFileSync(file, buf);
  return buf;
};


// Render frames (values(t), cam(t)) to an mp4 via ffmpeg image2pipe. Returns {totalMs, renderMsSum}.
async function writeMp4(page, out, frames, valuesAt, camAt) {
  const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-i', '-',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-movflags', '+faststart', out], { stdio: ['pipe', 'inherit', 'inherit'] });
  const ffDone = new Promise((res, rej) => { ff.on('error', rej); ff.on('close', (code) => (code === 0 ? res() : rej(new Error(`ffmpeg exited ${code}`)))); });
  ffDone.catch(() => {});
  const write = (buf) => new Promise((res, rej) => { ff.stdin.write(buf, (e) => (e ? rej(e) : res())); });
  const t0 = Date.now();
  let renderMsSum = 0;
  for (let f = 0; f < frames; f++) {
    const tf = Date.now();
    const t = f / (frames - 1);
    const png = await page.evaluate(async ({ vals, cam, n }) => {
      window.shoot.setAxes(vals);
      window.shoot.setView(cam);
      const r = await window.shoot.renderSamples(n);
      return { r, png: window.shoot.capture() };
    }, { vals: await valuesAt(t), cam: camAt(t), n: mp4Samples });
    renderMsSum += png.r.ms;
    await write(writeDataUrl(null, png.png));
    const el = (Date.now() - t0) / 1000, done = f + 1;
    console.log(`  frame ${String(done).padStart(String(frames).length)}/${frames}  ${((Date.now() - tf) / 1000).toFixed(1)}s` +
      `  (render ${(png.r.ms / 1000).toFixed(1)}s)  elapsed ${fmtDur(el)}  ETA ${fmtDur((el / done) * (frames - done))}`);
  }
  ff.stdin.end();
  await ffDone;
  return { totalMs: Date.now() - t0, renderMsSum };
}

// orbit camera about the vertical axis through center, from a preset; eased yaw over t in [0,1]
function orbitCam(preset, center, deg) {
  const rotY = (p, ang) => {
    const x = p[0] - center[0], z = p[2] - center[2], c = Math.cos(ang), s = Math.sin(ang);
    return [center[0] + c * x + s * z, p[1], center[2] - s * x + c * z];
  };
  return (t) => {
    const yaw = (deg * Math.PI / 180) * (t - Math.sin(2 * Math.PI * t) / (2 * Math.PI));
    return { position: rotY(preset.position, yaw), target: rotY(preset.target, yaw), up: [0, 1, 0], fov: preset.fov };
  };
}

fs.mkdirSync(outDir, { recursive: true });
const timingFile = path.join(outDir, 'timing.json');
let timing = {};
try { timing = JSON.parse(fs.readFileSync(timingFile, 'utf8')); } catch { /* new */ }
const saveTiming = () => fs.writeFileSync(timingFile, JSON.stringify(timing, null, 1) + '\n');

let failed = false;
try {
  // ---------- stills ----------
  if (views.length) {
    const { page, info } = await openPage(W, H);
    console.log(`[shoot] stills ${W}x${H}, ${samples} samples, quality ${quality}; axes: ${info.axes.map((a) => a.name).join(', ') || '(none)'}`);
    const stills = [];
    for (const view of views) {
      const t0 = Date.now();
      await page.evaluate((v) => window.shoot.setView(v), view);
      const r = await page.evaluate((n) => window.shoot.renderSamples(n), samples);
      const png = await page.evaluate(() => window.shoot.capture());
      const file = path.join(outDir, `${view}.png`);
      writeDataUrl(file, png);
      const ms = Date.now() - t0;
      stills.push({ view, ms: Math.round(ms), renderMs: Math.round(r.ms), msPerSample: +r.msPerSample.toFixed(1), samples: r.samples });
      console.log(`  ${view}.png  total ${(ms / 1000).toFixed(1)}s  render ${(r.ms / 1000).toFixed(1)}s  ${r.msPerSample.toFixed(0)} ms/sample  (${r.samples} samples)`);
    }
    // merge with stills of other views from earlier runs (same size/quality only)
    const prev = timing.size && timing.size[0] === W && timing.size[1] === H && timing.quality === quality ? timing.stills || [] : [];
    for (const p of prev) if (!stills.some((x) => x.view === p.view)) stills.push(p);
    stills.sort((a, b) => ALL_VIEWS.indexOf(a.view) - ALL_VIEWS.indexOf(b.view));
    Object.assign(timing, {
      date: new Date().toISOString(), model, size: [W, H], quality, frames: samples,
      browser: browser.version(), renderer: info.renderer, stub: stub || undefined, stills,
    });
    saveTiming();
    await page.close();
  }

  // ---------- mp4 ----------
  if (doMp4) {
    const { page, info } = await openPage(MW, MH);
    const axes = info.axes;
    const preset = await page.evaluate(() => window.shoot.preset('iso-front-left'));
    const center = info.bounds.center;
    const out = path.join(outDir, 'axis.mp4');
    console.log(`[shoot] mp4 ${MW}x${MH}, ${mp4Frames} frames @ ${fps} fps, ${mp4Samples} samples/frame, orbit ${orbitDeg} deg, axes: ${axes.map((a) => a.name).join(', ') || '(none)'}`);

    // Axis i follows home -> max -> min -> home inside a staggered window [s_i, s_i + L] of the timeline,
    // each leg cosine-eased (stops at the ends like a real machine), legs timed by travel distance.
    const K = axes.length;
    const L = K <= 1 ? 1 : Math.min(1, Math.max(0.3, 2.2 / (K + 1)));
    const ease = (u) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, u)));
    const sweep = axes.map((a) => {
      let lo = a.min, hi = a.max;
      if (a.type === 'rotary' && hi - lo > 360) { lo = a.home - 180; hi = a.home + 180; }
      const pts = [a.home, hi, lo, a.home];
      const seg = [Math.abs(hi - a.home), Math.abs(hi - lo), Math.abs(a.home - lo)];
      const tot = seg[0] + seg[1] + seg[2];
      return { a, pts, seg, tot };
    });
    const axisValue = (i, t) => {
      const s = sweep[i]; if (!(s.tot > 0)) return s.a.home;
      const start = K <= 1 ? 0 : (i * (1 - L)) / (K - 1);
      const u = Math.min(1, Math.max(0, (t - start) / L));
      let d = u * s.tot;
      for (let k = 0; k < 3; k++) {
        if (d <= s.seg[k] || k === 2) {
          const f = s.seg[k] > 0 ? Math.min(1, d / s.seg[k]) : 1;
          return s.pts[k] + (s.pts[k + 1] - s.pts[k]) * ease(f);
        }
        d -= s.seg[k];
      }
      return s.a.home;
    };
    // Camera: orbit about the vertical axis through bounds.center, starting at the iso-front-left preset,
    // constant elevation/distance, eased-in/out yaw.
    const rotY = (p, ang) => {
      const x = p[0] - center[0], z = p[2] - center[2], c = Math.cos(ang), s = Math.sin(ang);
      return [center[0] + c * x + s * z, p[1], center[2] - s * x + c * z];
    };
    const camAt = (t) => {
      const yaw = (orbitDeg * Math.PI / 180) * (t - Math.sin(2 * Math.PI * t) / (2 * Math.PI));
      return { position: rotY(preset.position, yaw), target: rotY(preset.target, yaw), up: [0, 1, 0], fov: preset.fov };
    };

    const { totalMs, renderMsSum } = await writeMp4(page, out, mp4Frames, (t) => { const vals = {}; axes.forEach((a, i) => { vals[a.name] = axisValue(i, t); }); return vals; }, camAt);
    timing.mp4 = {
      date: new Date().toISOString(), w: MW, h: MH, fps, frames: mp4Frames, samplesPerFrame: mp4Samples, quality, orbitDeg,
      msPerFrame: Math.round(totalMs / mp4Frames), renderMsPerFrame: Math.round(renderMsSum / mp4Frames), totalMs,
      browser: browser.version(), renderer: info.renderer, stub: stub || undefined,
    };
    if (!timing.model) Object.assign(timing, { model });
    saveTiming();
    console.log(`[shoot] wrote ${out} (${(fs.statSync(out).size / 1e6).toFixed(2)} MB) in ${fmtDur(totalMs / 1000)}`);
    await page.close();
  }

  // ---------- joints.mp4 (auto demo) ----------
  if (doJoints) {
    const { page, info } = await openPage(MW, MH);
    const demo = await page.evaluate(() => window.shoot.demo());
    const frames = Math.max(2, Math.round(num('mp4-frames', demo.duration * fps)));
    const preset = await page.evaluate(() => window.shoot.preset('iso-front-left'));
    const out = path.join(outDir, 'joints.mp4');
    console.log(`[shoot] joints.mp4 "${demo.name}" ${demo.duration.toFixed(1)}s -> ${frames} frames ${MW}x${MH} @ ${fps}, ${mp4Samples} samples/frame; joints: ${info.axes.map((a) => a.name).join(', ') || '(none)'}`);
    const { totalMs, renderMsSum } = await writeMp4(page, out, frames,
      (t) => page.evaluate((tt) => window.shoot.demoAt(tt), t * demo.duration), orbitCam(preset, info.bounds.center, orbitDeg * 0.8));
    timing.joints = { date: new Date().toISOString(), demo: demo.name, w: MW, h: MH, fps, frames, samplesPerFrame: mp4Samples, quality,
      msPerFrame: Math.round(totalMs / frames), renderMsPerFrame: Math.round(renderMsSum / frames), totalMs };
    saveTiming();
    console.log(`[shoot] wrote ${out} (${(fs.statSync(out).size / 1e6).toFixed(2)} MB) in ${fmtDur(totalMs / 1000)}`);
    await page.close();
  }

  // ---------- limits.png (contact sheet) ----------
  if (doLimits) {
    const { page, info } = await openPage(LW, LH);
    const axes = info.axes;
    if (!axes.length) console.log('[shoot] limits: model has no joints');
    else {
      const t0 = Date.now();
      await page.evaluate(() => window.shoot.setView('iso-front-left'));
      const home = Object.fromEntries(axes.map((a) => [a.name, a.home]));
      const tiles = [];
      for (const a of axes) {
        // continuous joints: limits are a wrap range; show +-90 deg so the motion is visible
        const poses = a.continuous ? [[a.home - 90, 'lower (continuous: -90°)'], [a.home + 90, 'upper (continuous: +90°)']] : [[a.min, 'lower limit'], [a.max, 'upper limit']];
        for (const [v, what] of poses) {
          const r = await page.evaluate(async ({ vals, n }) => {
            window.shoot.setAxes(vals);
            const r = await window.shoot.renderSamples(n);
            return { r, png: window.shoot.capture() };
          }, { vals: { ...home, [a.name]: v }, n: limitSamples });
          const unit = a.type === 'rotary' ? '°' : ' mm';
          tiles.push({ png: r.png, label: `${a.label || a.name}  =  ${(+v).toFixed(a.type === 'rotary' ? 0 : 1)}${unit}`, sub: `${a.name} · ${a.type} · ${what} · range [${a.min}, ${a.max}]${unit}` });
          console.log(`  ${a.name} ${what} ${v}: ${(r.r.ms / 1000).toFixed(1)}s`);
        }
      }
      const sheet = await page.evaluate(({ tiles, title }) => window.shoot.composeSheet(tiles, 2, title),
        { tiles, title: `${info.manifest.displayName || model} — joint limits` });
      const out = path.join(outDir, 'limits.png');
      writeDataUrl(out, sheet);
      timing.limits = { date: new Date().toISOString(), w: LW, h: LH, samples: limitSamples, tiles: tiles.length, totalMs: Date.now() - t0 };
      saveTiming();
      console.log(`[shoot] wrote ${out}`);
    }
    await page.close();
  }
} catch (e) {
  failed = true;
  console.log('[shoot] FAILED:', e.message);
}
await browser.close();
srv.close();
if (failed || pageErrors) { console.log(`[shoot] ${pageErrors} page error(s)`); process.exitCode = 1; }
else console.log(`[shoot] done -> ${outDir}`);
