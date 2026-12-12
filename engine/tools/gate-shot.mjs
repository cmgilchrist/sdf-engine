// One gate render (spawned by gate.mjs / quality tools; optionally under a lock file):
//   node gate-shot.mjs <engineRoot> <pagePath> <query> <out.png> <timeSpp> [overlayDir]
// [extraJson]: JSON list of further renders on the same page (programs stay compiled):
//   [{ quality, spp, moving, seed, out }] -> each re-renders via __rayLab.sr.renderShot and screenshots to out (quality.mjs).
// overlayDir: files there are served in place of (or in addition to) <engineRoot>'s (e.g. files a reference tree lacks).
// Serves <engineRoot> on a free port, opens <pagePath>?<query> in Chrome/SwiftShader, waits for window.__labReady,
// screenshots the canvas, then (if <timeSpp> > 0) re-renders the same shot with programs already compiled and reports the
// pure frame time: ms per sample. Prints one JSON line on stdout: { info, frameMs, wallMs, errors }.
import http from 'http';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
const [root, pagePath, query, out, timeSppS, overlayArg, extraArg] = process.argv.slice(2);
const overlay = overlayArg && overlayArg !== '-' ? overlayArg : null;
const extra = extraArg ? JSON.parse(extraArg) : [];
const timeSpp = +timeSppS || 0;
// playwright-core: from this tools folder's engine (npm install), else from the rendered tree
let chromium;
for (const r of [path.dirname(fileURLToPath(import.meta.url)), root]) {
  try { chromium = createRequire(path.join(r, 'x.js'))('playwright-core').chromium; break; } catch {}
}
if (!chromium) { console.log(JSON.stringify({ errors: ['playwright-core not found'] })); process.exit(2); }
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.wasm': 'application/wasm', '.bin': 'application/octet-stream' };
const srv = http.createServer((req, res) => {
  let u; try { u = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); return res.end(); }
  let f = path.join(root, u);
  if (!f.startsWith(root)) { res.writeHead(403); return res.end(); }
  if (overlay && fs.existsSync(path.join(overlay, u))) f = path.join(overlay, u);
  fs.readFile(f, (e, b) => { if (e) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(b); });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;
const exe = process.env.CHROME || (fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);
// GATE_GPU=1 (gate --gpu): the real GPU (ANGLE default backend) instead of SwiftShader
const gpuArgs = process.env.GATE_GPU ? ['--use-angle=' + (process.env.ANGLE || (process.platform === 'win32' ? 'vulkan' : 'gl')), '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu']
  : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox'];
const browser = await chromium.launch({ ...(exe ? { executablePath: exe } : { channel: 'chrome' }), args: gpuArgs });
const q = new URLSearchParams(query);
const W = +(q.get('w') || 480), H = +(q.get('h') || 270);
const page = await browser.newPage({ viewport: { width: W, height: H } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message.slice(0, 400)));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 400)); });
const t0 = Date.now();
let res = { errors };
try {
  await page.goto(`http://127.0.0.1:${port}/${pagePath}?${query}`, { timeout: 900000 });
  await page.waitForFunction(() => window.__labReady === true, null, { timeout: 900000, polling: 250 });
  const info = await page.evaluate(() => window.__labInfo || {});
  await page.screenshot({ path: out });
  let frameMs = null;
  if (timeSpp > 0 && !info.error) {
    frameMs = await page.evaluate(async (n) => {
      const sr = window.__rayLab?.sr; if (!sr?.renderShot) return null;
      const r = await sr.renderShot({ spp: n, seed: 1 }); return r.ms / Math.max(1, r.spp);
    }, timeSpp).catch((e) => { errors.push('timing: ' + e.message.slice(0, 200)); return null; });
  }
  const extras = [];
  for (const x of extra) {
    const r = await page.evaluate(async (o) => {
      const sr = window.__rayLab?.sr; if (!sr?.renderShot) return { error: 'no __rayLab.sr' };
      const r = await sr.renderShot({ spp: o.spp, seed: o.seed ?? 0, quality: o.quality, moving: !!o.moving });
      return { spp: r.spp, ms: r.ms, quality: r.quality };
    }, x).catch((e) => ({ error: e.message.slice(0, 200) }));
    if (!r.error) await page.screenshot({ path: x.out });
    extras.push({ ...x, ...r });
  }
  res = { info, frameMs, wallMs: Date.now() - t0, errors, extras };
} catch (e) { errors.push('shot: ' + e.message.split('\n')[0]); }
await browser.close(); srv.close();
console.log(JSON.stringify(res));
