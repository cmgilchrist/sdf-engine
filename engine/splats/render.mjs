// Still PNGs and a short orbit mp4 of the splat demo.
//   node engine/splats/render.mjs
// Env: OUT (output directory, default splats-out), W H (default 1920x1080), SECONDS (8), FPS (30),
//      SPP (stills, default 8), COUNT, QUALITY (high), HEADED=1, CHROME, ANGLE, PORT.
//      SPLAT=<path or url> renders a capture (.splat / .ply) instead of the synthetic room; a local file
//      is handed to the page by this script and never copied. With it: FRAME (y-up | y-down), SCALE,
//      YAW PITCH ROLL (degrees), TX TY TZ, GROUND=1, and CAM=px,py,pz,tx,ty,tz[,fov] for the camera
//      (stills are then the one custom view and the clip orbits it). NAME changes the file prefix.
// One page load. Stills are room / close / wide. The clip is the orbit view, one moving sample per frame.
// Each still prints a CHECK line (selfCheck in composite.js): the GPU's own numbers for a sample of
// splats against the CPU, the fraction of splats on screen, their mean radius and the splat coverage.
// Exit code 5 when a check fails, so an unattended run cannot pass with a broken backdrop.
// ffmpeg encodes H.264 yuv420p, crf 20, +faststart (same flags as tools/video.mjs).
import { chromium } from 'playwright-core';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { startServer } from '../tools/serve.mjs';

const W = Math.round(+(process.env.W || 1920));
const H = Math.round(+(process.env.H || 1080));
const seconds = +(process.env.SECONDS || 8);
const fps = Math.round(+(process.env.FPS || 30));
const spp = Math.max(1, Math.round(+(process.env.SPP || 8)));
const quality = process.env.QUALITY || 'high';
const count = process.env.COUNT || '';
const out = path.resolve(process.env.OUT || 'splats-out');
const angle = process.env.ANGLE || (process.platform === 'win32' ? 'vulkan' : 'gl');
const nFrames = Math.max(0, Math.round(seconds * fps));
const splat = process.env.SPLAT || '';
const cam = process.env.CAM || '';
const prefix = process.env.NAME || (splat ? 'capture' : 'splats');
fs.mkdirSync(out, { recursive: true });
const framesDir = path.join(out, 'frames');
fs.mkdirSync(framesDir, { recursive: true });

let srv = null, port = +(process.env.PORT || 0);
if (!port) { port = 5500 + Math.floor(Math.random() * 400); srv = await startServer(port); }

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

const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
page.on('pageerror', (e) => console.error('[pageerror]', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.error('[console]', m.text().slice(0, 400)); });
const q = new URLSearchParams({
  clean: '1', quality, dpr: '1', w: String(W), h: String(H), taa: '0', view: 'room', live: '0',
});
if (count) q.set('count', count);
if (splat) {
  if (/^https?:/.test(splat)) q.set('splat', splat);
  else {
    const file = path.resolve(splat);
    if (!fs.existsSync(file)) throw new Error(`SPLAT not found: ${file}`);
    const route = `/__splat/${path.basename(file)}`;
    await page.route(`**${route}`, (r) => r.fulfill({ path: file, contentType: 'application/octet-stream' }));
    q.set('splat', route);
  }
  for (const [env, key] of [['FRAME', 'frame'], ['SCALE', 'scale'], ['YAW', 'yaw'], ['PITCH', 'pitch'], ['ROLL', 'roll'],
    ['TX', 'tx'], ['TY', 'ty'], ['TZ', 'tz'], ['GROUND', 'ground']]) {
    if (process.env[env]) q.set(key, process.env[env]);
  }
}
if (cam) q.set('cam', cam);
await page.goto(`http://127.0.0.1:${port}/examples/splats/preview.html?${q}`, { waitUntil: 'domcontentloaded', timeout: 600000 });
await page.waitForFunction(() => window.__labReady === true && !window.__splatError, null, { timeout: 600000 });

let failed = 0;
const r3 = (v) => (typeof v === 'number' ? +v.toPrecision(4) : v);
function report(tag, c) {
  if (!c) { console.log(`CHECK ${tag} none`); failed++; return; }
  if (!c.ok) failed++;
  console.log(`CHECK ${tag} ${c.ok ? 'ok' : 'FAIL'} ${JSON.stringify(Object.fromEntries(Object.entries(c).map(([k, v]) => [k, r3(v)])))}`);
}

async function grab(file, view, t, samples, moving, check) {
  // toDataURL in the same turn as the shot. A locator screenshot waits for the element to be
  // stable, and the live rAF on a busy software GL never goes idle.
  const dataUrl = await page.evaluate(async ({ view, t, spp, moving, check }) => {
    await window.__splat.shot({ view, t, spp, moving, check });
    const err = window.__splatError || null;
    const url = document.querySelector('canvas').toDataURL('image/png');
    return { err, url, check: check ? window.__splatCheck : null };
  }, { view, t, spp: samples, moving, check });
  if (dataUrl.err) throw new Error(dataUrl.err);
  if (check) report(path.basename(file), dataUrl.check);
  fs.writeFileSync(file, Buffer.from(dataUrl.url.replace(/^data:image\/png;base64,/, ''), 'base64'));
  console.log('wrote', file);
}

const info = await page.evaluate(() => window.__labInfo);
console.log(`cloud ${info.label}: ${info.count} splats, preset ${info.preset}, sh ${info.shDegree}, float blend ${info.floatBlend}`);
const stills = (process.env.VIEWS ? process.env.VIEWS.split(',') : (cam ? ['custom'] : ['room', 'close', 'wide']));
for (const view of stills) {
  await grab(path.join(out, `${prefix}-${view}.png`), view, 0.4, spp, false, true);
}
const orbit = cam ? 'customOrbit' : 'orbit';
for (let i = 0; i < nFrames; i++) {
  const file = path.join(framesDir, `frame_${String(i).padStart(5, '0')}.png`);
  await grab(file, orbit, i / fps, 1, true, i === 0 || i === nFrames - 1);
}

await browser.close();
if (srv) await new Promise((r) => srv.close(r));

if (!nFrames) process.exit(failed ? 5 : 0);
const probe = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
const mp4 = path.join(out, `${prefix}-orbit.mp4`);
if (probe.error || probe.status !== 0) {
  console.error(`ffmpeg was not found. Frames kept in ${framesDir}`);
  process.exit(3);
}
const ffArgs = ['-hide_banner', '-loglevel', 'error', '-stats', '-y',
  '-framerate', String(fps), '-start_number', '0', '-i', path.join(framesDir, 'frame_%05d.png'),
  '-frames:v', String(nFrames),
  '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2',
  '-c:v', 'libx264', '-preset', 'slow', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4];
const code = await new Promise((r) => {
  const p = spawn('ffmpeg', ffArgs, { stdio: 'inherit' });
  p.on('error', () => r(-1));
  p.on('close', r);
});
if (code !== 0) { console.error(`ffmpeg failed (${code}). Frames kept in ${framesDir}`); process.exit(4); }
console.log(`wrote ${mp4}`);
if (failed) { console.error(`${failed} self-check(s) failed`); process.exit(5); }
