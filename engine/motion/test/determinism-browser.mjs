// Browser determinism: page main thread + module Web Worker (Chrome) vs node (main + worker_threads), all hashed.
// Usage (box: under the Chrome lock):  flock /tmp/sdf-chrome.lock node engine/motion/test/determinism-browser.mjs [case]
// env CHROME (default /usr/bin/google-chrome), DET_PORT (default: a free port)
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import { startServer } from '../../tools/serve.mjs';
import { runAll } from './determinism.mjs';
import { CASES as CASES_BASE } from './cases.js';

const which = process.argv[2] || 'all';
let port = +(process.env.DET_PORT || 0);   // 0: any free port
const warn = console.warn; console.warn = (...a) => { if (!String(a[0]).includes('measured slope')) warn(...a); };
const node = await runAll(which, () => {});
const srv = await startServer(port);
port = srv.address().port;
const exe = process.env.CHROME || (fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : null);
const browser = await chromium.launch({ ...(exe ? { executablePath: exe } : { channel: 'chrome' }), args: ['--disable-gpu'] });
const page = await browser.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('  [console]', m.text().slice(0, 800)); });
page.on('pageerror', (e) => console.log('  [pageerror]', e.message));
await page.goto(`http://localhost:${port}/motion/test/determinism.html?case=${which}`);
await page.waitForFunction(() => window.__detDone === true, null, { timeout: 600000 });
const web = await page.evaluate(() => window.__det);
console.log(await page.evaluate(() => document.getElementById('log').textContent));
await browser.close();
srv.close();

// Expectation: inside ONE runtime every path is identical (page == its Web Worker == scrub == host playback; node == its
// worker_threads). Across runtimes only sims on portable math (ctx.math / dmath.js, e.g. wander) must match: node's and
// Chrome's V8 libms differ in sin / cos / exp / atan2 ..., so a Math-based sim (the chase) legitimately differs node vs Chrome.
let allOk = true;
for (const [name, n] of Object.entries(node)) {
  const w = web[name];
  const nodeCols = { 'node fresh': n.fresh, 'node scrub': n.scrub, 'node worker': n.worker, 'node wfresh': n.workerFresh, 'node host': n.host };
  const webCols = { 'page fresh': w.liveFresh, 'page scrub': w.liveScrub, 'web worker': w.worker, 'web wfresh': w.workerFresh, 'page host': w.host };
  const portable = !!CASES_BASE[name]?.portable;
  console.log(`\n${name} (${portable ? 'portable math: node == Chrome required' : 'Math-based: equality required within each runtime'}; web worker mode: ${w.mode}; page host ${JSON.stringify(w.hostStats)})`);
  console.log('t'.padEnd(6) + [...Object.keys(nodeCols), ...Object.keys(webCols)].map((k) => k.padEnd(12)).join('') + ' node / chrome');
  let ok = w.mode === 'worker', cross = true;
  for (const t of Object.keys(n.fresh)) {
    const nr = n.fresh[t], wr = w.liveFresh[t];
    const row = [...Object.values(nodeCols).map((c) => (c[t] === nr ? '=' : 'DIFF')), ...Object.values(webCols).map((c) => (c[t] === wr ? '=' : 'DIFF'))];
    if (row.includes('DIFF')) ok = false;
    if (nr !== wr) cross = false;
    console.log(String(t).padEnd(6) + row.map((x) => x.padEnd(12)).join('') + ' ' + nr + (nr === wr ? ' (same in Chrome)' : ' / ' + wr));
  }
  if (portable && !cross) ok = false;
  console.log(`${name}: ${ok ? 'PASS' : 'FAIL'} (within node: ${Object.keys(n.fresh).every((t) => Object.values(nodeCols).every((c) => c[t] === n.fresh[t])) ? 'identical' : 'DIFFER'}; within Chrome: ${Object.keys(w.liveFresh).every((t) => Object.values(webCols).every((c) => c[t] === w.liveFresh[t])) ? 'identical' : 'DIFFER'}; node vs Chrome: ${cross ? 'identical' : 'differ'})`);
  allOk &&= ok;
}
console.log(allOk ? 'BROWSER DETERMINISM PASS' : 'BROWSER DETERMINISM FAIL');
process.exit(allOk ? 0 : 1);
