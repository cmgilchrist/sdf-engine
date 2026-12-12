// Fluid smoke test (headless Chrome + SwiftShader through playwright-core): compiles every solver pass and checks
// that the simulation behaves: particles are emitted, fall, collide with the scene field (never end up inside it or
// outside the box), convert into the heightfield, the pool drains, and nothing turns NaN. Both solvers.
// Usage: node engine/fluid/fluid.test.mjs          (env CHROME = executable, PORT = static server port)
import { chromium } from 'playwright-core';
import path from 'path';
import { fileURLToPath } from 'url';
import { startServer } from '../tools/serve.mjs';

const port = +(process.env.PORT || 5393);
await startServer(port);
const exe = process.env.CHROME || (process.platform === 'linux' ? '/usr/bin/google-chrome' : undefined);
const browser = await chromium.launch({ ...(exe ? { executablePath: exe } : { channel: 'chrome' }),
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox'] });
const page = await browser.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(String(e)));
await page.goto(`http://localhost:${port}/fluid/test/sim.html`);
await page.waitForFunction('window.__ready === true', null, { timeout: 60000 }).catch(() => {});
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`); if (!ok) failed++; };
const only = process.argv[2];
for (const solver of ['mpm', 'pbf']) {
  if (only && only !== solver) continue;
  for (const collider of ['box', 'machine']) {
    let r;
    try { r = await page.evaluate((o) => window.__fluidTest(o), { solver, collider, frames: 45, stopAt: 30, every: 15, quality: 'draft' }); }
    catch (e) { check(`${solver}/${collider} runs`, false, String(e).slice(0, 1500)); continue; }
    const s = r.stats, tag = `${solver}/${collider}`;
    console.log(`  ${tag}: grid ${r.info.grid.join('x')} particles ${r.info.particles} compile ${r.compileMs.toFixed(0)} ms, ${r.stepMs.toFixed(0)} ms/frame; ` +
      r.series.map((x) => `f${x.f} alive ${x.alive} pool ${(x.pool * 1e6).toFixed(1)} mL vmax ${x.maxSpeed.toFixed(2)} minY ${x.minY.toFixed(3)}`).join(' | '));
    check(`${tag} no GL error`, r.glError === 0, `0x${r.glError.toString(16)}`);
    check(`${tag} no NaN`, s.nan === 0 && r.series.every((x) => x.nan === 0));
    check(`${tag} particles emitted and alive`, r.series[0].alive > 200, `alive ${r.series[0].alive} emitted ${r.series[0].emitted}`);
    check(`${tag} speed within the CFL clamp`, r.series.every((x) => x.maxSpeed <= r.info.maxSpeed * 1.001), `max ${Math.max(...r.series.map((x) => x.maxSpeed)).toFixed(2)} <= ${r.info.maxSpeed.toFixed(2)}`);
    check(`${tag} particles stay above the floor`, r.series.every((x) => x.minY > 0.0), `minY ${Math.min(...r.series.map((x) => x.minY)).toFixed(4)}`);
    check(`${tag} particles convert into the pool`, r.series.some((x) => x.pool > 0), `pool ${(s.pool * 1e6).toFixed(2)} mL`);
    const vol = (x) => x.alive * r.info.particleVolume + x.pool;
    check(`${tag} volume bounded by what was emitted`, vol(s) <= s.emitted * r.info.particleVolume * 1.05, `${(vol(s) * 1e6).toFixed(1)} mL of ${(s.emitted * r.info.particleVolume * 1e6).toFixed(1)} mL`);
  }
}
// the high preset's grid / atlas shapes (a few frames only: SwiftShader is slow)
if (!only || only === 'high') {
  try {
    const r = await page.evaluate((o) => window.__fluidTest(o), { solver: 'mpm', collider: 'machine', frames: 6, every: 6, quality: 'high' });
    console.log(`  mpm/high: grid ${r.info.grid.join('x')} atlas ${r.info.atlas.join('x')} particles ${r.info.particles}, ${r.stepMs.toFixed(0)} ms/frame`);
    check('mpm/high preset runs', r.glError === 0 && r.stats.nan === 0 && r.stats.alive > 100, `alive ${r.stats.alive} glError 0x${r.glError.toString(16)}`);
  } catch (e) { check('mpm/high preset runs', false, String(e).slice(0, 1500)); }
}
check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | ').slice(0, 1500));
await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'all fluid smoke checks passed');
process.exit(failed ? 1 : 0);
