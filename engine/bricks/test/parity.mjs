// GPU parity: GLSL brick sample vs CPU, GPU bake stays conservative, field and hash match.
//   flock /tmp/sdf-chrome.lock node bricks/test/parity.mjs
import path from 'path';
import { fileURLToPath } from 'url';
import { startServer } from '../../tools/serve.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = await import(path.join(here, '..', '..', 'node_modules', 'playwright-core', 'index.mjs'));
const port = 5710 + Math.floor(Math.random() * 200);
const srv = await startServer(port);
const exe = process.env.CHROME || '/usr/bin/google-chrome';
const browser = await chromium.launch({
  executablePath: exe,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox'],
});
let fails = 0;
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => { console.log('FAIL pageerror', e.message); fails++; });
  await page.goto(`http://127.0.0.1:${port}/bricks/test/parity.html`, { timeout: 120000, waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__parity, null, { timeout: 120000 });
  const r = await page.evaluate(() => window.__parity);
  console.log(JSON.stringify(r));
  if (r.errors?.length) { for (const e of r.errors) console.log('FAIL', e); fails += r.errors.length; }
  else console.log('ok  gpu parity');
} catch (e) {
  console.log('FAIL', e.message);
  fails++;
} finally {
  await browser.close();
  srv.close();
}
if (fails) process.exit(1);
