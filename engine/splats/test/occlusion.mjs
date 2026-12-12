// Mutual occlusion smoke. A small SwiftShader shot of the demo: with splats the room is brighter,
// the backdrop pixel changes, and the sphere-centre pixel (SDF in front of the walls) stays put.
//   node engine/splats/test/occlusion.mjs
// Env: CHROME, ANGLE (default swiftshader), HEADED=1, PORT.
import { chromium } from 'playwright-core';
import fs from 'fs';
import path from 'path';
import { startServer } from '../../tools/serve.mjs';

const out = path.resolve(process.env.OUT || '/tmp/splat-occlusion');
fs.mkdirSync(out, { recursive: true });
const angle = process.env.ANGLE || 'swiftshader';
const W = 160, H = 90;

let fails = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) fails++; };

let srv = null, port = +(process.env.PORT || 0);
if (!port) { port = 5600 + Math.floor(Math.random() * 300); srv = await startServer(port); }
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }),
  headless: !process.env.HEADED,
  args: [
    `--use-angle=${angle}`, '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu',
    '--disable-gpu-vsync', '--enable-unsafe-webgpu', '--enable-features=Vulkan',
    ...(angle === 'swiftshader' ? ['--enable-unsafe-swiftshader'] : []),
  ],
});

async function shoot(splats) {
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  const q = new URLSearchParams({
    shot: 'room', t: '0.4', spp: '1', quality: 'high', count: '4000',
    w: String(W), h: String(H), clean: '1', taa: '0', dpr: '1', splats: splats ? '1' : '0',
  });
  await page.goto(`http://127.0.0.1:${port}/examples/splats/preview.html?${q}`, { waitUntil: 'domcontentloaded', timeout: 180000 });
  await page.waitForFunction(() => window.__labReady === true, null, { timeout: 180000 });
  const info = await page.evaluate(() => ({ info: window.__labInfo, err: window.__splatError || null }));
  const shot = await page.evaluate(() => {
    const r = window.__splat.readback();
    return { w: r.w, h: r.h, pixels: Array.from(r.pixels) };
  });
  await page.locator('canvas').screenshot({ path: path.join(out, splats ? 'with.png' : 'without.png') });
  await page.close();
  return { ...shot, info: info.info, err: info.err, errors };
}

function lum(px, i) {
  return 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
}
function at(px, w, h, x, yTop) {
  const x0 = Math.max(0, Math.min(w - 1, Math.round(x)));
  const yGL = Math.max(0, Math.min(h - 1, h - 1 - Math.round(yTop)));
  return (yGL * w + x0) * 4;
}

try {
  const A = await shoot(true);
  const B = await shoot(false);
  ok(!A.err && !A.errors.length, `with-splats loaded (${A.err || A.errors[0] || 'clean'})`);
  ok(!B.err && !B.errors.length, `sdf-only loaded (${B.err || B.errors[0] || 'clean'})`);
  ok(A.w === W && A.h === H && B.w === W && B.h === H, `buffer ${A.w}x${A.h} and ${B.w}x${B.h}`);
  const a = A.pixels, b = B.pixels;
  let sumA = 0, sumB = 0, n = A.w * A.h;
  for (let i = 0; i < n; i++) { sumA += lum(a, i * 4); sumB += lum(b, i * 4); }
  const meanA = sumA / n, meanB = sumB / n;
  ok(meanA > meanB + 8, `room raises mean luminance ${meanA.toFixed(1)} vs sdf-only ${meanB.toFixed(1)}`);
  const chk = A.info && A.info.check;
  ok(!!chk && chk.ok && chk.indexMismatch === 0, `GPU self-check (${chk ? `index mismatches ${chk.indexMismatch}, pos err ${chk.posMaxErr}, radius err ${chk.radiusMaxRelErr.toExponential(1)}` : 'none'})`);
  if (chk) {
    ok(Math.abs(chk.visibleFrac - chk.visibleFracCpu) < 0.01 && chk.visibleFrac > 0.1, `visible fraction GPU ${chk.visibleFrac.toFixed(3)} CPU ${chk.visibleFracCpu.toFixed(3)}`);
    ok(chk.coverage > 0.5, `splat coverage ${chk.coverage.toFixed(3)} (mean radius ${chk.meanRadiusPx.toFixed(2)} px)`);
  }
  const probe = A.info && A.info.probe;
  ok(!!probe, 'probe pixel published');
  if (probe) {
    const ia = at(a, A.w, A.h, probe.sphere[0], probe.sphere[1]);
    const ib = at(b, B.w, B.h, probe.sphere[0], probe.sphere[1]);
    let sd = 0;
    for (let c = 0; c < 3; c++) sd += Math.abs(a[ia + c] - b[ib + c]);
    ok(sd / 3 < 8, `sphere centre stays (mean |d| ${(sd / 3).toFixed(2)}) at ${probe.sphere.map((v) => v.toFixed(1)).join(',')}`);
    const ja = at(a, A.w, A.h, probe.backdrop[0], probe.backdrop[1]);
    const jb = at(b, B.w, B.h, probe.backdrop[0], probe.backdrop[1]);
    let bd = 0;
    for (let c = 0; c < 3; c++) bd += Math.abs(a[ja + c] - b[jb + c]);
    ok(bd / 3 > 15, `backdrop changes (mean |d| ${(bd / 3).toFixed(2)})`);
  }
} finally {
  await browser.close();
  if (srv) await new Promise((r) => srv.close(r));
}
console.log(`fails ${fails}`);
process.exit(fails ? 1 : 0);
