// Fluid renders: stills (PNG) and a short clip (mp4, 30 fps, through ffmpeg) of the coolant demo. One page per view
// stays open; the simulation is stepped at 60 Hz to each frame time (window.__coolant.renderAt), so the clip shows one
// continuous run. Output: <OUT>/coolant-<view>-t<time>.png, <OUT>/coolant-<view>.mp4
// Usage: node engine/fluid/render.mjs
// Env: OUT (output dir, default ./fluid-renders), W, H (1920x1080), SPP (samples per frame, 4; stills STILL_SPP 16),
//      VIEWS (hero,tool), T0 / SECONDS (clip start and length in script seconds, 1.5 / 8), FPS (30), STILLS (script times,
//      "4,9,14"), QUALITY (high), FLUID (simulation preset, default = QUALITY), SOLVER (mpm), COOLANT (emulsion),
//      GPU=1 (real GPU: ANGLE vulkan on Windows / gl elsewhere, env ANGLE overrides; default SwiftShader), HEADED=1, CHROME,
//      VIDEO=0 (stills only), KEEP=1 (keep the frame PNGs), FROM (start the simulation dry at this script time: quick looks).
import { chromium } from 'playwright-core';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { startServer } from '../tools/serve.mjs';

const env = process.env;
const OUT = path.resolve(env.OUT || 'fluid-renders');
const W = +(env.W || 1920), H = +(env.H || 1080), SPP = +(env.SPP || 4), STILL_SPP = +(env.STILL_SPP || 16);
const FPS = +(env.FPS || 30), T0 = +(env.T0 ?? 1.5), SECONDS = +(env.SECONDS || 8);
const views = (env.VIEWS || 'hero,tool').split(',');
const stills = (env.STILLS || '4,9,14').split(',').filter(Boolean).map(Number).sort((a, b) => a - b);
const quality = env.QUALITY || 'high';
const video = env.VIDEO !== '0';
fs.mkdirSync(OUT, { recursive: true });
const port = 5300 + Math.floor(Math.random() * 400);
await startServer(port);
const angle = env.ANGLE || (process.platform === 'win32' ? 'vulkan' : 'gl');
const args = env.GPU ? [`--use-angle=${angle}`, '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu', '--enable-unsafe-webgpu', '--enable-features=Vulkan']
  : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox'];
const browser = await chromium.launch({ ...(env.CHROME ? { executablePath: env.CHROME } : process.platform === 'linux' && !env.GPU ? { executablePath: '/usr/bin/google-chrome' } : { channel: 'chrome' }),
  headless: !env.HEADED, args });

for (const view of views) {
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => console.error('page error:', String(e)));
  page.on('console', (m) => { if (m.type() === 'error') console.error('page:', m.text().slice(0, 2000)); });
  const q = `shot=${view}&t=0&w=${W}&h=${H}&spp=1&quality=${quality}&fluid=${env.FLUID || quality}&solver=${env.SOLVER || 'mpm'}&coolant=${env.COOLANT || 'emulsion'}${env.FROM ? `&from=${+env.FROM}` : ''}`;
  await page.goto(`http://localhost:${port}/examples/coolant/preview.html?${q}`, { waitUntil: 'commit', timeout: 120000 });
  await page.waitForFunction('window.__labReady === true', null, { timeout: 1800000 });
  // frame times: the clip's frames plus the stills, in time order (the simulation only runs forward)
  const jobs = [];
  if (video) for (let i = 0; i < Math.round(SECONDS * FPS); i++) jobs.push({ t: T0 + i / FPS, frame: i });
  for (const t of stills) jobs.push({ t, still: true });
  jobs.sort((a, b) => a.t - b.t || (a.still ? 1 : -1));
  const frameDir = path.join(OUT, `frames-${view}`);
  if (video) fs.mkdirSync(frameDir, { recursive: true });
  const t0 = Date.now();
  for (const j of jobs) {
    const r = await page.evaluate(([t, spp]) => window.__coolant.renderAt(t, { spp, seed: Math.round(t * 60) % 4096 }), [j.t, j.still ? STILL_SPP : SPP]);
    const file = j.still ? path.join(OUT, `coolant-${view}-t${j.t}.png`) : path.join(frameDir, `f${String(j.frame).padStart(5, '0')}.png`);
    await page.locator('canvas').first().screenshot({ path: file });
    if (j.still || j.frame % 15 === 0) console.log(`${view} t=${j.t.toFixed(2)} ${j.still ? 'still ' + path.basename(file) : 'frame ' + j.frame} (${r.ms} ms render, ${((Date.now() - t0) / 1000).toFixed(0)} s elapsed)`);
  }
  await page.close();
  if (video) {
    const mp4 = path.join(OUT, `coolant-${view}.mp4`);
    const ff = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', path.join(frameDir, 'f%05d.png'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', mp4], { stdio: 'inherit' });
    if (ff.status !== 0) console.error(`ffmpeg failed for ${view}`); else console.log(`wrote ${mp4}`);
    if (!env.KEEP) fs.rmSync(frameDir, { recursive: true, force: true });
  }
}
await browser.close();
process.exit(0);
