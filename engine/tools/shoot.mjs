// Headless screenshot rig: node tools/shoot.mjs [filter]   (env: W, H, SHOT_PORT, CHROME)
// Each preview page honours ?shot=<view>&t=<seconds>&w=&h= and sets window.__labReady when the frame is final.
// Optional per-spec `spp` (raymarched raylab pages) is passed through as &spp=; `q` adds extra URL params.
import { chromium } from 'playwright-core';
import { startServer } from './serve.mjs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = +(process.env.SHOT_PORT || 5179);
const filter = process.argv[2] || '';
const W = +(process.env.W || 1280), H = +(process.env.H || 720);
fs.mkdirSync(path.join(root, 'shots'), { recursive: true });
const specs = JSON.parse(fs.readFileSync(path.join(root, 'tools/shots.json'), 'utf8'));
const srv = await startServer(port);
// Browser: $CHROME if set, else /usr/bin/google-chrome on Linux, else the installed Google Chrome (Windows / macOS).
const exe = process.env.CHROME || (fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : null);
const browser = await chromium.launch({
  ...(exe ? { executablePath: exe } : { channel: 'chrome' }),
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox'],
});
const page = await browser.newPage({ viewport: { width: W, height: H } });
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log('  [console]', m.type(), m.text().slice(0, 1200)); });
page.on('pageerror', (e) => console.log('  [pageerror]', e.message));
const tAll = Date.now(); let nOk = 0; const failed = [];
for (const s of specs) {
  const name = `${s.page}-${s.name}`;
  const v2 = !!s.dir; // layout: <dir>/preview.html -> <dir>/shots/<name>.png (+ copy in shots/)
  if (filter && !name.includes(filter)) continue;
  const q = new URLSearchParams({ shot: s.view || s.name, t: s.t ?? 0, ...(s.spp != null ? { spp: s.spp } : {}), ...(s.q || {}) });
  const t0 = Date.now();
  const url = v2 ? `http://localhost:${port}/${s.dir}/preview.html?${q}` : `http://localhost:${port}/preview/${s.page}.html?${q}`;
  let ok = false;
  for (let k = 0; k < 3 && !ok; k++) { try { await page.goto(url, { timeout: 600000 }); ok = true; } catch (e) { console.log('  goto retry', name, e.message.split('\n')[0]); } }
  if (!ok) { console.log('  FAILED', name); failed.push(name); continue; }
  try { await page.waitForFunction(() => window.__labReady === true, null, { timeout: 600000 }); }
  catch (e) { console.log('  timeout', name); failed.push(name); continue; }
  const info = await page.evaluate(() => window.__labInfo || {});
  if (v2) { fs.mkdirSync(path.join(root, s.dir, 'shots'), { recursive: true }); await page.screenshot({ path: path.join(root, s.dir, 'shots', s.name + '.png') }); fs.copyFileSync(path.join(root, s.dir, 'shots', s.name + '.png'), path.join(root, 'shots', name + '.png')); }
  else await page.screenshot({ path: path.join(root, 'shots', name + '.png') });
  nOk++;
  console.log(`${name}.png  ${((Date.now() - t0) / 1000).toFixed(1)}s${info.ms != null ? `  (render ${(info.ms / 1000).toFixed(1)}s)` : ''}`, JSON.stringify(info));
}
await browser.close();
srv.close();
console.log(`${nOk} shot(s) in ${((Date.now() - tAll) / 1000).toFixed(1)}s${failed.length ? `; FAILED: ${failed.join(', ')}` : ''}`);
if (failed.length) process.exitCode = 1;
