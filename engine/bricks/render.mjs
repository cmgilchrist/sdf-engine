// Stills and a short clip of the brick-map demo.
//   node bricks/render.mjs
// Env: OUT (default /tmp/bricks-render), W H (1920x1080), FPS (30), SECONDS (8), SPP (4 still uses max(SPP, 8)),
//      BQ (high), QUALITY (high), CHROME, HEADED=1, ANGLE, PORT.
// One page load bakes the field. Frames call window.__brickFrame so the bake is not repeated.
// ffmpeg (libx264, yuv420p) writes <OUT>/<demo>.mp4. Stills are <OUT>/<demo>-<view>.png.
import { chromium } from 'playwright-core';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { startServer } from '../tools/serve.mjs';

const outDir = path.resolve(process.env.OUT || '/tmp/bricks-render');
const W = +(process.env.W || 1920);
const H = +(process.env.H || 1080);
const fps = +(process.env.FPS || 30);
const seconds = +(process.env.SECONDS || 8);
const spp = Math.max(1, +(process.env.SPP || 4));
const bq = process.env.BQ || 'high';
const quality = process.env.QUALITY || 'high';
const angle = process.env.ANGLE || (process.platform === 'win32' ? 'vulkan' : (process.env.SWIFTSHADER === '1' ? 'swiftshader' : 'gl'));
const demos = (process.env.DEMOS || 'brick,hybrid').split(',').map((s) => s.trim()).filter(Boolean);
const evalOf = { brick: 0, hybrid: 2, analytic: 1 };

fs.mkdirSync(outDir, { recursive: true });
let srv = null;
let port = +(process.env.PORT || 0);
if (!port) { port = 5600 + Math.floor(Math.random() * 400); srv = await startServer(port); }

const args = [
  `--use-angle=${angle}`, '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu',
  '--disable-gpu-vsync', '--disable-frame-rate-limit',
];
if (angle === 'swiftshader') args.push('--enable-unsafe-swiftshader', '--enable-webgl', '--disable-gpu-sandbox');
if (angle === 'vulkan') args.push('--enable-unsafe-webgpu', '--enable-features=Vulkan');
const exe = process.env.CHROME || (fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : null);

const browser = await chromium.launch({
  ...(exe ? { executablePath: exe } : { channel: 'chrome' }),
  headless: !process.env.HEADED,
  args,
});

const nFrames = Math.max(1, Math.round(seconds * fps));
try {
  for (const demo of demos) {
    const page = await browser.newPage({ viewport: { width: W, height: H } });
    page.on('console', (m) => { if (m.type() === 'error') console.error('  [console]', m.text().slice(0, 400)); });
    page.on('pageerror', (e) => console.error('  [pageerror]', e.message));
    const q = new URLSearchParams({ view: 'orbit', quality, bq, eval: String(evalOf[demo] ?? 0), dpr: '1', taa: '0' });
    await page.goto(`http://127.0.0.1:${port}/examples/bricks/preview.html?${q}`, { timeout: 180000, waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__brickReady === true, null, { timeout: 300000 });
    const stats = await page.evaluate(() => window.__brickStats);
    console.log(`${demo}: bake ${stats.via} ${(stats.bakeMs / 1000).toFixed(2)} s, ${stats.residentBricks} bricks, ${(stats.gpuBytes / 1048576).toFixed(2)} MB`);

    for (const view of ['wide', 'close']) {
      const info = await page.evaluate(async ({ view, spp, quality }) => window.__brickFrame({ t: 0, spp, view, quality }), { view, spp: Math.max(spp, 8), quality });
      const file = path.join(outDir, `${demo}-${view}.png`);
      await page.screenshot({ path: file });
      console.log(`  ${path.basename(file)}  render ${(info.ms / 1000).toFixed(1)} s`);
    }

    const framesDir = path.join(outDir, `${demo}-frames`);
    fs.mkdirSync(framesDir, { recursive: true });
    for (let i = 0; i < nFrames; i++) {
      const t = i / fps;
      const framePath = path.join(framesDir, `frame_${String(i).padStart(5, '0')}.png`);
      if (fs.existsSync(framePath) && fs.statSync(framePath).size > 0) continue;
      await page.evaluate(async ({ t, spp, quality }) => window.__brickFrame({ t, spp, view: 'orbit', quality }), { t, spp, quality });
      await page.screenshot({ path: framePath });
      if (i % fps === 0) console.log(`  ${demo} frame ${i}/${nFrames}`);
    }
    const mp4 = path.join(outDir, `${demo}.mp4`);
    const ff = spawnSync('ffmpeg', [
      '-y', '-framerate', String(fps), '-i', path.join(framesDir, 'frame_%05d.png'),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-movflags', '+faststart', mp4,
    ], { encoding: 'utf8' });
    if (ff.status !== 0) {
      console.error(ff.stderr?.slice(-800));
      throw new Error(`ffmpeg failed for ${demo}`);
    }
    console.log(`  ${mp4}`);
    await page.close();
  }
} finally {
  await browser.close();
  srv?.close();
}
