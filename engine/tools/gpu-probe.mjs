// GPU probe: opens a live raylab page in Chrome on the real GPU (no SwiftShader) and measures, per quality preset:
//   still  - camera parked, animation paused: frame rate while accumulating, time to 16 / 64 spp
//   orbit  - continuous left-drag orbit (simulated mouse), animation paused
//   orbit+anim - drag orbit while the model's main animation (build loop) plays
// For each phase: mean fps, 5th-percentile fps (frame-time p95), GPU ms (EXT_disjoint_timer_query), internal resolution
// and scale (min / mean), samples. Prints a table, writes <OUT>/probe.json + <OUT>/probe-table.txt and one screenshot
// per preset and phase. Starts its own static server unless PORT points at a running one.
// Per-pass GPU ms (the renderer's timer queries, ?passms=1 -> window.__labPassMs) are averaged per phase into passMs and printed
// as a second table (PASSMS=0 turns them off).
// Usage: node tools/gpu-probe.mjs [path=/examples/sandworm/preview.html] [seconds=8]
// Env: W, H (viewport, default 1920x1080), PRESETS (draft,high,ultra), VIEW (turntable), OUT (probe), HEADED=1 (visible
//      window; recommended on Windows laptops), CHROME (executable; default: installed Google Chrome), PORT (existing server),
//      ANGLE (vulkan | d3d11 | gl | swiftshader; default vulkan on Windows, gl elsewhere).
import { chromium } from 'playwright-core';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { startServer } from './serve.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const p = process.argv[2] || '/examples/sandworm/preview.html';
const secs = +(process.argv[3] || 8);
const W = +(process.env.W || 1920), H = +(process.env.H || 1080);
const out = path.resolve(process.env.OUT || 'probe');
const presets = (process.env.PRESETS || 'draft,high,ultra').split(',').map((s) => s.trim()).filter(Boolean);
const view = process.env.VIEW || 'turntable';
const passms = process.env.PASSMS !== '0';
// Vulkan on Windows: D3D11 (Chrome's default) compiles the big SDF shader for minutes, and gl picks the Intel iGPU on hybrid laptops
const angle = process.env.ANGLE || (process.platform === 'win32' ? 'vulkan' : 'gl');
fs.mkdirSync(out, { recursive: true });

let srv = null, port = +(process.env.PORT || 0);
if (!port) { port = 5300 + Math.floor(Math.random() * 600); srv = await startServer(port); }

const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }),
  headless: !process.env.HEADED,
  args: [`--use-angle=${angle}`, '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu', '--disable-gpu-vsync',
    '--disable-frame-rate-limit', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', ...(angle === 'swiftshader' ? ['--enable-unsafe-swiftshader'] : [])],
});
// one fresh page per preset (a busy GPU process can stall navigation of a long-running page)
let page = null;
async function openPage() {
  if (page) await page.close({ runBeforeUnload: false }).catch(() => {});
  page = await browser.newPage({ viewport: { width: W, height: H } });
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log('  [console]', m.text().slice(0, 300)); });
  page.on('pageerror', (e) => console.log('  [pageerror]', e.message));
}

// In-page sampler: one record per frame the lab actually DREW (lab.drawn counts sr.render() calls that drew; rAF ticks
// without a draw, e.g. a converged still, are not frames). Timestamps are the lab's own draw times.
const SAMPLER = () => {
  const lab = window.__rayLab;
  window.__probe = { rec: [], on: false, seen: lab.drawn };
  const tick = () => {
    requestAnimationFrame(tick);
    const pr = window.__probe;
    if (!pr.on || lab.drawn === pr.seen) return;
    pr.seen = lab.drawn;
    const sr = lab.sr, s = sr.internalSize;
    pr.rec.push({ t: lab.lastDrawn, drawn: lab.drawn, gpu: sr.gpuMs, scale: sr.scale, w: s.w, h: s.h, spp: sr.sampleCount, pass: window.__labPassMs ? { ...window.__labPassMs } : null });
  };
  requestAnimationFrame(tick);
};

async function measure(label, seconds, during = null) {
  await page.evaluate(() => { window.__probe.rec = []; window.__probe.seen = window.__rayLab.drawn; window.__probe.t0 = performance.now(); window.__probe.on = true; });
  const t0 = Date.now();
  if (during) await during(seconds * 1000);
  else await page.waitForTimeout(seconds * 1000);
  const { rec, span, pt0 } = await page.evaluate(() => { const p = window.__probe; p.on = false; return { rec: p.rec, span: performance.now() - p.t0, pt0: p.t0 }; });
  const r = { phase: label, seconds: +((Date.now() - t0) / 1000).toFixed(1) };
  if (rec.length < 2) return { ...r, fps: +((rec.length * 1000) / span).toFixed(2), frames: rec.length, sppEnd: rec[0]?.spp ?? null };
  const dts = [];
  for (let i = 1; i < rec.length; i++) dts.push(rec[i].t - rec[i - 1].t);
  const frames = rec[rec.length - 1].drawn - rec[0].drawn + 1;
  const sorted = [...dts].sort((a, b) => a - b);
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  const gpus = rec.map((x) => x.gpu).filter((x) => Number.isFinite(x));
  const scales = rec.map((x) => x.scale);
  const last = rec[rec.length - 1];
  const gpuMs = gpus.length ? gpus.reduce((a, b) => a + b, 0) / gpus.length : null;
  const passMs = {};
  for (const x of rec) for (const [k, v] of Object.entries(x.pass || {})) if (Number.isFinite(v)) (passMs[k] ||= []).push(v);
  for (const k of Object.keys(passMs)) passMs[k] = +(passMs[k].reduce((a, b) => a + b, 0) / passMs[k].length).toFixed(3);
  return {
    ...r, frames, fps: +((frames * 1000) / span).toFixed(1), fpsP5: +Math.min(1000 / p95, (frames * 1000) / span).toFixed(1),
    ms: +(span / Math.max(frames, 1)).toFixed(2), gpuMs: gpuMs == null ? null : +gpuMs.toFixed(2), gpuFps: gpuMs ? +(1000 / gpuMs).toFixed(0) : null,
    scaleMin: +Math.min(...scales).toFixed(2), scaleMean: +(scales.reduce((a, b) => a + b, 0) / scales.length).toFixed(2),
    res: `${last.w}x${last.h}`, sppEnd: last.spp,
    t16: firstTime(rec, 16, pt0), t64: firstTime(rec, 64, pt0), ...(Object.keys(passMs).length ? { passMs } : {}),
  };
}
function firstTime(rec, n, t0) { const x = rec.find((r) => r.spp >= n); return x ? +((x.t - t0) / 1000).toFixed(2) : null; }

// Continuous orbit drag: horizontal sweeps back and forth across the middle of the canvas, one move per ~frame.
async function dragFor(ms) {
  const cx = W * 0.5, cy = H * 0.55, amp = W * 0.18;
  await page.mouse.move(cx - amp, cy);
  await page.mouse.down();
  const t0 = Date.now();
  let k = 0;
  while (Date.now() - t0 < ms) {
    const ph = (k++ * 0.045) % (2 * Math.PI);
    await page.mouse.move(cx + amp * Math.sin(ph), cy + 18 * Math.sin(ph * 0.5));
    await page.waitForTimeout(8);
  }
  await page.mouse.up();
}

const shot = (f) => page.screenshot({ path: path.join(out, f), timeout: 120000 }).catch((e) => console.log(`  screenshot ${f} failed: ${e.message.split('\n')[0]}`));
const results = [];
let gpuName = '', banner = null;
for (const q of presets) {
  const url = `http://localhost:${port}${p}${p.includes('?') ? '&' : '?'}view=${encodeURIComponent(view)}&quality=${q}${passms ? '&passms=1' : ''}`;
  const t0 = Date.now();
  await openPage();
  try { await page.goto(url, { waitUntil: 'commit', timeout: 300000 }); }
  catch (e) { console.log(`  [${q}] navigation failed: ${e.message.split('\n')[0]}`); results.push({ preset: q, phase: 'load', error: 'navigation' }); continue; }
  try {
    await page.waitForFunction(() => window.__rayLab && window.__rayLab.frame > 3 && window.__rayLab.sr.programReady, null, { timeout: 900000, polling: 100 });
  } catch { console.log(`  [${q}] page never rendered`); results.push({ preset: q, phase: 'load', error: 'no frames' }); continue; }
  const firstS = +((Date.now() - t0) / 1000).toFixed(1);
  await page.evaluate(SAMPLER);
  const info = await page.evaluate(() => { const sr = window.__rayLab.sr, g = sr.gpuInfo || {}; return { renderer: g.renderer, vendor: g.vendor, warning: g.warning, quality: sr.quality, compileMs: sr.compileMs || null }; });
  const compileS = info.compileMs && Number.isFinite(info.compileMs[q]) ? +(info.compileMs[q] / 1000).toFixed(1) : null;
  gpuName = info.renderer || gpuName; banner = info.warning;
  console.log(`[${q}] first frames after ${firstS}s (shader compile ${compileS ?? '?'} s) on "${info.renderer}"${info.warning ? '  (SLOW GPU WARNING SHOWN)' : ''}`);
  // park the camera (FREE), pause the animation, let the compile of other programs settle
  await page.evaluate(() => { const l = window.__rayLab; l.setCamMode('free'); l.pause(); });
  await page.waitForTimeout(1500);
  await page.evaluate(() => window.__rayLab.sr.resetAccumulation());   // converge from 0 spp: t16 / t64
  const still = await measure('still', secs);
  await shot(`${q}-still.png`);
  const orbit = await measure('orbit', secs, dragFor);
  await shot(`${q}-orbit.png`);
  await page.evaluate(() => { const l = window.__rayLab; l.loop(); });
  const orbitAnim = await measure('orbit+anim', secs, dragFor);
  await page.evaluate(() => window.__rayLab.pause());
  for (const r of [still, orbit, orbitAnim]) results.push({ preset: q, firstS, compileS, ...r });
  const hud = await page.evaluate(() => document.querySelector('.rl-hud')?.textContent || '');
  console.log(`  HUD: ${hud.replace(/\n/g, ' | ')}`);
}
await browser.close();
srv?.close();

const cols = [['preset', 7], ['firstS', 7], ['compileS', 9], ['phase', 11], ['fps', 7], ['fpsP5', 7], ['ms', 7], ['gpuMs', 7], ['gpuFps', 7], ['res', 11], ['scaleMin', 9], ['scaleMean', 10], ['sppEnd', 7], ['t16', 6], ['t64', 6]];
const line = (o) => cols.map(([k, w]) => String(o[k] ?? '-').padEnd(w)).join(' ');
const table = [
  `GPU: ${gpuName}${banner ? '  [slow-GPU banner shown]' : ''}`,
  `page: ${p}?view=${view}  viewport ${W}x${H}  ${secs}s per phase  (firstS = s from navigation to first frames, compileS = program compile s; fps = frames drawn / s, gpuFps = 1000 / mean GPU ms (the GPU-bound ceiling); fpsP5 = 1 / p95 frame time; t16/t64 = s to 16/64 spp)`,
  line(Object.fromEntries(cols.map(([k]) => [k, k]))),
  ...results.map(line),
].join('\n');
const passKeys = [...new Set(results.flatMap((r) => Object.keys(r.passMs || {})))];
const passTable = passKeys.length ? ['', 'per-pass GPU ms (timer queries, mean over the phase)',
  ['preset'.padEnd(7), 'phase'.padEnd(11), ...passKeys.map((k) => k.padEnd(9))].join(' '),
  ...results.filter((r) => r.passMs).map((r) => [String(r.preset).padEnd(7), String(r.phase).padEnd(11), ...passKeys.map((k) => String(r.passMs[k] ?? '-').padEnd(9))].join(' '))].join('\n') : '';
console.log('\n' + table + passTable);
fs.writeFileSync(path.join(out, 'probe.json'), JSON.stringify({ gpu: gpuName, banner, page: p, view, W, H, secs, results }, null, 2));
fs.writeFileSync(path.join(out, 'probe-table.txt'), table + passTable + '\n');
console.log(`\n-> ${path.join(out, 'probe-table.txt')}`);
