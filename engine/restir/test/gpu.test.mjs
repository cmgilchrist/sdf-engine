// GPU smoke + correctness test of the ReSTIR pipeline (headless Chrome, SwiftShader unless GPU=1):
//   node engine/restir/test/gpu.test.mjs            (env: CHROME, GPU=1, FRAMES=96, SHOT=<png of the last canvas>)
// Renders a small SDF scene with 24 mixed lights (./gpu-page.js) and checks that
//   - every program of every configuration compiles and draws without GL errors,
//   - 'plain' light sampling with area sampling converges to the reference (same estimator),
//   - ReSTIR in unbiased mode (1/Z MIS with visibility) converges to the reference: mean within 3 %,
//   - the biased mode stays within its documented energy loss (mean ratio 0.80 .. 1.03),
//   - the live pipelines (denoiser + TAA) produce a lit image.
import { chromium } from 'playwright-core';
import fs from 'fs';
import path from 'path';
import { startServer } from '../../tools/serve.mjs';

const port = 5900 + Math.floor(Math.random() * 300);
const srv = await startServer(port);
const exe = process.env.CHROME || (fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);
const args = process.env.GPU ? ['--use-angle=' + (process.env.ANGLE || (process.platform === 'win32' ? 'vulkan' : 'gl')), '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu']
  : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox'];
const browser = await chromium.launch({ ...(exe ? { executablePath: exe } : { channel: 'chrome' }), headless: !process.env.HEADED, args });
const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (process.env.VERBOSE && m.type() === 'log') console.log('  [page]', m.text().slice(0, 400)); if (m.type() === 'error' || m.type() === 'warning') errors.push(`console ${m.type()}: ${m.text().slice(0, 2000)}`); });
let res = null;
try {
  await page.goto(`http://localhost:${port}/restir/test/gpu.html?frames=${+(process.env.FRAMES || 96)}`, { timeout: 600000 });
  await page.waitForFunction(() => window.__restirTest?.done === true, null, { timeout: 1500000, polling: 250 });
  res = await page.evaluate(() => window.__restirTest);
  if (process.env.SHOT) await page.locator('#c').screenshot({ path: process.env.SHOT });
} catch (e) { errors.push('test: ' + e.message.split('\n')[0]); }
await browser.close();
srv.close();

let fails = 0;
const check = (ok, name, detail = '') => { console.log(`${ok ? 'ok' : 'not ok'} - ${name}${detail ? '  (' + detail + ')' : ''}`); if (!ok) fails++; };
const f = (x, d = 3) => (x == null ? '-' : (+x).toFixed(d));
for (const e of [...errors, ...(res?.errors || [])]) console.log('  ' + e);
check(errors.length === 0 && res && res.errors.length === 0, 'no page, shader or console errors');
const R = res?.runs || {};
for (const [k, r] of Object.entries(R)) console.log(`  ${k.padEnd(28)} ${JSON.stringify({ mean: r.mean != null ? +f(r.mean, 4) : undefined, ratio: r.ratio != null ? +f(r.ratio) : undefined, relL1: r.relL1 != null ? +f(r.relL1) : undefined, mean8: r.mean8 != null ? +f(r.mean8, 1) : undefined, gpuMs: r.gpuMs != null ? +f(r.gpuMs, 2) : undefined, timed: r.timed, ms: r.ms, glErr: r.glErr })}`);
check(Object.values(R).length >= 11 && Object.values(R).every((r) => r.glErr === 0), 'all configurations drew without GL errors');
check(R.reference?.mean > 0.01, 'reference is lit', `mean ${f(R.reference?.mean, 4)}`);
const near = (r, lo, hi) => r && r.ratio >= lo && r.ratio <= hi;
check(near(R['plain-area'], 0.97, 1.03) && R['plain-area'].relL1 < 0.06, 'plain light sampling converges to the reference', `ratio ${f(R['plain-area']?.ratio)}, relL1 ${f(R['plain-area']?.relL1)}`);
check(near(R['restir-unbiased-notemporal'], 0.97, 1.03), 'ReSTIR unbiased (spatial only) matches the reference mean', `ratio ${f(R['restir-unbiased-notemporal']?.ratio)}, relL1 ${f(R['restir-unbiased-notemporal']?.relL1)}`);
check(near(R['restir-unbiased'], 0.97, 1.03) && R['restir-unbiased'].relL1 < 0.08, 'ReSTIR unbiased (temporal + spatial) matches the reference', `ratio ${f(R['restir-unbiased']?.ratio)}, relL1 ${f(R['restir-unbiased']?.relL1)}`);
check(near(R['restir-biased-area'], 0.80, 1.03), 'ReSTIR biased stays within the documented energy loss', `ratio ${f(R['restir-biased-area']?.ratio)}, relL1 ${f(R['restir-biased-area']?.relL1)}`);
check(near(R['restir-biased-cone'], 0.75, 1.10), 'cone soft shadows stay close to the area reference', `ratio ${f(R['restir-biased-cone']?.ratio)}, relL1 ${f(R['restir-biased-cone']?.relL1)}`);
check(near(R['plain-cone'], 0.85, 1.10), 'plain sampling with cone shadows stays close to the area reference', `ratio ${f(R['plain-cone']?.ratio)}, relL1 ${f(R['plain-cone']?.relL1)}`);
const rel = (a, b) => (R[a] && R[b] ? R[a].mean / R[b].mean : NaN);
check(Math.abs(rel('restir-half-cone', 'restir-biased-cone') - 1) < 0.04, 'half-resolution lighting (High default) keeps the energy of full-resolution lighting, cone', `mean ratio ${f(rel('restir-half-cone', 'restir-biased-cone'))}, vs reference ${f(R['restir-half-cone']?.ratio)}, relL1 ${f(R['restir-half-cone']?.relL1)}`);
check(Math.abs(rel('restir-half-area', 'restir-biased-area') - 1) < 0.04 && near(R['restir-half-area'], 0.80, 1.03), 'half-resolution lighting keeps the energy of full-resolution lighting, area', `mean ratio ${f(rel('restir-half-area', 'restir-biased-area'))}, vs reference ${f(R['restir-half-area']?.ratio)}, relL1 ${f(R['restir-half-area']?.relL1)}`);
check(Math.abs(rel('plain-half-cone', 'plain-cone') - 1) < 0.04, 'half-resolution plain sampling keeps the energy of full-resolution plain sampling', `mean ratio ${f(rel('plain-half-cone', 'plain-cone'))}`);
check(R['live-toggle']?.glErr === 0, 'run-time lightScale / quality / mode / resize switches draw without GL errors', `lighting sizes ${(R['live-toggle']?.sizes || []).join(' ')}`);
for (const k of ['live-draft', 'live-high', 'live-ultra', 'live-plain', 'live-toggle']) check(R[k]?.mean8 > 4 && R[k]?.nan === 0, `${k} produces a lit image`, `mean ${f(R[k]?.mean8, 1)} / 255`);
if (process.env.JSON_OUT) fs.writeFileSync(path.resolve(process.env.JSON_OUT), JSON.stringify(res, null, 1));
process.exitCode = fails ? 1 : 0;
