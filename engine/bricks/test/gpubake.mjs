// GPU bake vs CPU bake (evaluator values, brick sets, stored codes).
//   flock /tmp/sdf-chrome.lock node bricks/test/gpubake.mjs
// Env: CHROME, ANGLE (swiftshader here; vulkan / gl / d3d11 on a real GPU), HEADED=1.
import path from 'path';
import { fileURLToPath } from 'url';
import { startServer } from '../../tools/serve.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = await import(path.join(here, '..', '..', 'node_modules', 'playwright-core', 'index.mjs'));
const port = 5910 + Math.floor(Math.random() * 80);
const srv = await startServer(port);
const angle = process.env.ANGLE || 'swiftshader';
const args = [`--use-angle=${angle}`, '--ignore-gpu-blocklist', '--enable-webgl'];
if (angle === 'swiftshader') args.push('--enable-unsafe-swiftshader', '--disable-gpu-sandbox');
if (angle === 'vulkan') args.push('--enable-features=Vulkan');
const exe = process.env.CHROME || (process.platform === 'win32' ? null : '/usr/bin/google-chrome');
const browser = await chromium.launch({ ...(exe ? { executablePath: exe } : { channel: 'chrome' }), headless: !process.env.HEADED, args });
let fails = 0;
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => { console.log('FAIL pageerror', e.message); fails++; });
  await page.goto(`http://127.0.0.1:${port}/bricks/test/gpubake.html`, { timeout: 120000, waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__gpubake, null, { timeout: 240000 });
  const r = await page.evaluate(() => window.__gpubake);
  console.log(JSON.stringify(r));
  if (r.errors?.length) { for (const e of r.errors) console.log('FAIL', e); fails += r.errors.length; }
  else console.log('ok  gpu bake matches cpu bake');
} catch (e) {
  console.log('FAIL', e.message);
  fails++;
} finally {
  await browser.close();
  srv.close();
}
if (fails) process.exit(1);
