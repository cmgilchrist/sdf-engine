// Minimal: which GPU does Chrome's WebGL2 pick with the probe flags? Then time-to-first-HUD-fps on a page, logging as it goes.
import { chromium } from 'playwright-core';
const url = process.argv[2] || '';
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ channel: 'chrome', headless: !process.env.HEADED,
  args: ['--use-angle=d3d11', '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu'] });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
page.on('console', (m) => log('[console]', m.type(), m.text().slice(0, 400)));
page.on('pageerror', (e) => log('[pageerror]', e.message.slice(0, 400)));
await page.setContent('<canvas id=c></canvas>');
log('WebGL2 renderer:', await page.evaluate(() => { const g = document.getElementById('c').getContext('webgl2'); const x = g.getExtension('WEBGL_debug_renderer_info'); return x ? g.getParameter(x.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER); }));
if (url) {
  const t0 = Date.now(); await page.goto(url, { waitUntil: 'commit' }); log('goto committed');
  for (let i = 0; i < 60; i++) { await page.waitForTimeout(5000); const h = await page.evaluate(() => document.querySelector('.rl-hud')?.textContent || '(no hud)'); log(`${((Date.now() - t0) / 1000).toFixed(0)}s HUD:`, h.replace(/\n/g, ' | ')); if (/[1-9]\d* fps/.test(h)) break; }
  await page.screenshot({ path: process.env.SHOT || 'gpu-id.png' });
}
await browser.close();
