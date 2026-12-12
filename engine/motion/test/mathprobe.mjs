// node vs Chrome: first divergent wander step + which Math functions differ. Box: flock /tmp/sdf-chrome.lock node ...
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import { startServer } from '../../tools/serve.mjs';
import { probe } from './mathprobe.js';
const n = probe();
const srv = await startServer(0);
const exe = process.env.CHROME || (fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : null);
const browser = await chromium.launch({ ...(exe ? { executablePath: exe } : { channel: 'chrome' }), args: ['--disable-gpu'] });
const page = await browser.newPage();
await page.goto(`http://localhost:${srv.address().port}/motion/test/mathprobe.html`);
await page.waitForFunction(() => window.__probeDone === true, null, { timeout: 120000 });
const w = await page.evaluate(() => window.__probe);
console.log('chrome', await browser.version(), 'node v8', process.versions.v8);
await browser.close(); srv.close();
console.log('first divergent step:', n.steps.findIndex((h, i) => h !== w.steps[i]));
for (const k of Object.keys(n.fns)) console.log(k.padEnd(7), n.fns[k] === w.fns[k] ? 'same' : 'DIFF');
