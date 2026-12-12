// Quality comparison of the many-lights demo: ReSTIR vs plain light sampling against the converged reference, scored with
// FLIP / SSIM / PSNR (./metrics.mjs). Per view it renders (examples/manylights/preview.html in shot mode, same time t,
// WARM warm-up frames each):
//   reference     mode=reference&spp=REF_SPP
//   restir        the preset as is                      restir-raw     without denoiser and TAA
//   plain-N       mode=plain&plainSamples=N (N in PLAIN) plain-N-raw    without denoiser and TAA (first and last N)
// Usage: node engine/restir/tools/compare.mjs
// Writes <OUT>/<view>-<config>.png, FLIP error maps (magma) <OUT>/<view>-<config>-flip.png for restir and the plain config
// with the same shadow-ray count, <OUT>/compare.json and <OUT>/compare.md (the table is also printed to stdout).
// Marks per view the plain config with equal shadow rays per pixel and, when GPU timings exist, the "equal time" one
// (GPU ms closest to restir's, at most 1.1x). Exit code 1 if anything failed.
// Env: OUT (restir-compare), W, H (640x360), VIEWS (hall,close), QUALITY (high), LIGHTS (1024), T (seconds, 4),
//      WARM (frames, 32), REF_SPP (256), PLAIN (1,2,4,8: plainSamples to test),
//      GPU=1 (real GPU: ANGLE vulkan on Windows, gl elsewhere; default is SwiftShader, whose timings are not representative),
//      ANGLE (backend override with GPU=1), HEADED=1 (visible window), CHROME (executable; default: installed Google Chrome).
import { chromium } from 'playwright-core';
import fs from 'fs';
import path from 'path';
import { startServer } from '../../tools/serve.mjs';
import { readPng } from '../../tools/png.mjs';
import { flip, ssim, psnr, writePng, magma } from './metrics.mjs';
import { RESTIR_PRESETS, normalizeRestirQuality } from '../presets.js';

const env = process.env;
const list = (v, d) => (v ?? d).split(',').map((s) => s.trim()).filter(Boolean);
const out = path.resolve(env.OUT || 'restir-compare');
const W = +(env.W || 640), H = +(env.H || 360);
const views = list(env.VIEWS, 'hall,close'), quality = env.QUALITY || 'high', LIGHTS = +(env.LIGHTS || 1024);
const T = +(env.T ?? 4), WARM = +(env.WARM ?? 32), REF_SPP = +(env.REF_SPP || 256);
const plainN = [...new Set(list(env.PLAIN, '1,2,4,8').map(Number).filter((n) => n >= 1))];
const TIMEOUT = 3600000;
const log = (...a) => console.error(...a);
const first = (e) => String(e?.message || e).split('\n')[0];

// shadow rays per lighting pixel (lightScale 0.5: a quarter of the pixels, for restir and plain alike): ReSTIR traces the optional initial-candidate ray plus the final one; plain traces one per sample
const restirRays = (RESTIR_PRESETS[normalizeRestirQuality(quality)].initVis ? 1 : 0) + 1;
const RAW = { denoise: 0, taa: 0 };
const configs = [
  { name: 'restir', rays: restirRays, params: { mode: 'restir' } },
  { name: 'restir-raw', rays: restirRays, params: { mode: 'restir', ...RAW } },
  ...plainN.map((n) => ({ name: `plain-${n}`, rays: n, plain: true, params: { mode: 'plain', plainSamples: n } })),
  ...[...new Set([plainN[0], plainN[plainN.length - 1]])].filter((n) => n != null)
    .map((n) => ({ name: `plain-${n}-raw`, rays: n, params: { mode: 'plain', plainSamples: n, ...RAW } })),
];

const rows = [], errors = [];
let srv = null, browser = null, gpuName = null;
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

  // One shot: fresh page, wait for the warmed-up frame, screenshot the canvas; returns __labInfo.
  async function shoot(view, params, file) {
    const q = new URLSearchParams({ shot: view, t: T, w: W, h: H, warm: WARM, quality, lights: LIGHTS, ...params });
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    const errs = [];
    page.on('console', (m) => { if (m.type() === 'error') log('  [console]', m.text().slice(0, 400)); });
    page.on('pageerror', (e) => { errs.push(e.message); log('  [pageerror]', e.message); });
    try {
      await page.goto(`http://localhost:${port}/examples/manylights/preview.html?${q}`, { timeout: TIMEOUT });
      const t0 = Date.now();
      for (;;) {   // poll, so an uncaught page error fails fast instead of waiting out the timeout
        const s = await page.evaluate(() => ({ ready: window.__labReady === true, info: window.__labInfo || null }));
        if (s.info?.error) throw new Error(`page: ${s.info.error}`);
        if (s.ready) {
          await page.locator('canvas').first().screenshot({ path: file, timeout: 300000 });
          gpuName ||= await page.evaluate(() => { try { const gl = document.createElement('canvas').getContext('webgl2'), x = gl.getExtension('WEBGL_debug_renderer_info'); return gl.getParameter(x ? x.UNMASKED_RENDERER_WEBGL : gl.RENDERER); } catch { return null; } });
          return s.info || {};
        }
        if (errs.length && Date.now() - t0 > 20000) throw new Error(`page error: ${errs[0]}`);
        if (Date.now() - t0 > TIMEOUT) throw new Error('timeout waiting for __labReady');
        await page.waitForTimeout(100);
      }
    } finally { await page.close().catch(() => {}); }
  }

  for (const view of views) {
    const refFile = path.join(out, `${view}-reference.png`);
    let ref = null, t0 = Date.now();
    try {
      await shoot(view, { mode: 'reference', spp: REF_SPP }, refFile);
      ref = readPng(refFile);
      log(`[${view}] reference (${REF_SPP} spp)  ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    } catch (e) { errors.push(`${view} reference: ${first(e)}`); log(`[${view}] reference FAILED: ${first(e)}`); continue; }
    const mine = [];
    for (const c of configs) {
      const file = path.join(out, `${view}-${c.name}.png`);
      t0 = Date.now();
      try {
        const info = await shoot(view, c.params, file);
        const img = readPng(file), f = flip(ref, img);
        const row = { view, config: c.name, rays: c.rays, gpuMs: Number.isFinite(info.gpuMs) ? +(+info.gpuMs).toFixed(3) : null,
          flip: +f.mean.toFixed(5), ssim: +ssim(ref, img).toFixed(5), psnr: +psnr(ref, img).toFixed(3), file, marks: [] };
        Object.defineProperties(row, { map: { value: f.map }, plain: { value: !!c.plain } });   // not serialised
        mine.push(row);
        log(`[${view}] ${c.name.padEnd(12)} FLIP ${row.flip.toFixed(4)}  SSIM ${row.ssim.toFixed(4)}  PSNR ${row.psnr.toFixed(2)} dB  GPU ${row.gpuMs ?? '-'} ms  ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      } catch (e) { errors.push(`${view} ${c.name}: ${first(e)}`); log(`[${view}] ${c.name} FAILED: ${first(e)}`); }
    }
    // equal rays: the denoised plain config with restir's shadow-ray count (nearest count if that N was not tested)
    const restir = mine.find((r) => r.config === 'restir'), plains = mine.filter((r) => r.plain);
    const eqRays = plains.reduce((a, r) => (!a || Math.abs(r.rays - restirRays) < Math.abs(a.rays - restirRays) ? r : a), null);
    if (eqRays) eqRays.marks.push(eqRays.rays === restirRays ? 'equal rays' : 'nearest rays');
    // equal time: the denoised plain config whose GPU ms is closest to restir's without exceeding 1.1x
    if (restir?.gpuMs != null) {
      const eqTime = plains.filter((r) => r.gpuMs != null && r.gpuMs <= 1.1 * restir.gpuMs)
        .reduce((a, r) => (!a || Math.abs(r.gpuMs - restir.gpuMs) < Math.abs(a.gpuMs - restir.gpuMs) ? r : a), null);
      if (eqTime) eqTime.marks.push('equal time');
    }
    for (const r of [restir, eqRays]) {
      if (!r) continue;
      const rgba = new Uint8Array(ref.w * ref.h * 4);
      for (let i = 0; i < r.map.length; i++) { const [cr, cg, cb] = magma(r.map[i]); rgba[i * 4] = cr; rgba[i * 4 + 1] = cg; rgba[i * 4 + 2] = cb; rgba[i * 4 + 3] = 255; }
      r.flipMap = path.join(out, `${view}-${r.config}-flip.png`);
      writePng(r.flipMap, ref.w, ref.h, rgba);
    }
    rows.push(...mine);
  }
} catch (e) { errors.push(first(e)); log(`compare failed: ${first(e)}`); }
finally {
  await browser?.close().catch(() => {});
  srv?.close();
}

const timed = rows.some((r) => r.gpuMs != null);
const md = [
  `# Many lights: ReSTIR vs plain light sampling`,
  '',
  `${W}x${H}, quality ${quality}, ${LIGHTS} lights, t = ${T} s, ${WARM} warm-up frames, reference ${REF_SPP} spp. Renderer: ${gpuName || 'unknown'}${env.GPU ? '' : ' (software)'}.`,
  '',
  '| view | config | shadow rays/px | GPU ms | FLIP (lower better) | SSIM | PSNR | |',
  '|---|---|---:|---:|---:|---:|---:|---|',
  ...rows.map((r) => `| ${r.view} | ${r.config} | ${r.rays} | ${r.gpuMs == null ? '-' : r.gpuMs.toFixed(2)} | ${r.flip.toFixed(4)} | ${r.ssim.toFixed(4)} | ${Number.isFinite(r.psnr) ? r.psnr.toFixed(2) : 'inf'} | ${r.marks.map((m) => `${m} as restir`).join(', ')} |`),
  '',
  `All metrics are against \`<view>-reference.png\`. \`-raw\` = denoiser and TAA off. "equal rays" marks the plain configuration that traces ` +
    `as many shadow rays per pixel as restir (${restirRays} at ${quality}); "equal time" marks the plain configuration whose GPU time is closest to ` +
    `restir's without exceeding 1.1x${timed ? '' : ' (no GPU timings in this run, so none is marked)'}. FLIP error maps: \`<view>-<config>-flip.png\`.`,
  '',
  env.GPU
    ? 'Timings are GPU timer queries (mean ms per frame over the warm-up frames).'
    : 'Note: this run was software-rendered (SwiftShader). Its timings are not representative of a GPU, so the "equal time" row is only indicative: rerun on the target GPU with `GPU=1` (the image metrics do not depend on the backend).',
  ...(errors.length ? ['', 'Errors:', ...errors.map((e) => `- ${e}`)] : []),
  '',
].join('\n');
try {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'compare.md'), md);
  fs.writeFileSync(path.join(out, 'compare.json'), JSON.stringify({ w: W, h: H, quality, lights: LIGHTS, t: T, warm: WARM, refSpp: REF_SPP, gpu: gpuName, software: !env.GPU, restirRays, rows, errors }, null, 2));
  log(`-> ${path.join(out, 'compare.md')}`);
} catch (e) { errors.push(first(e)); log(`write failed: ${first(e)}`); }
console.log(md);
process.exitCode = errors.length || !rows.length ? 1 : 0;
