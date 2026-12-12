// Viewer parity + speed gate: render the same library entries with two viewer roots (A = reference,
// B = candidate) at a fixed size / sample count / view / pose and compare pixels and ms per sample.
//
// usage: node tools/gate.mjs --a <viewerRootA> --b <viewerRootB> --library <dir> --models m1,m2
//          [--out <dir>] [--size 480x270] [--spp 4] [--qualities balanced,high] [--views iso-front-left,detail,pose]
//          [--reps 3] [--noise 0.05] [--port 5460]
// The library folder is served read-only at /library/ for both viewers (never copied). Each viewer root
// must contain tools/shoot.html (window.shoot API). Headless Chrome with SwiftShader (run under the box
// lock: flock /tmp/sdf-chrome.lock node tools/gate.mjs ...). Prints one JSON line per shot and a summary;
// PASS = mean|d| <= 0.5/255 and px>16 <= 0.05 % and ms/sample(B) <= ms/sample(A) * (1 + noise).
import http from 'http';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const A = path.resolve(opt('a', path.resolve(here, '..')));
const B = path.resolve(opt('b', path.resolve(here, '..')));
const LIB = path.resolve(opt('library', path.resolve(here, '../../library')));
const MODELS = opt('models', 'arm').split(',');
const OUT = path.resolve(opt('out', 'gate-out'));
const [W, H] = opt('size', '480x270').split('x').map(Number);
const SPP = +opt('spp', 4);
const QUALS = opt('qualities', 'balanced,high').split(',');
const VIEWS = opt('views', 'iso-front-left,detail,pose').split(',');
const REPS = +opt('reps', 3);
const PORT = +opt('port', 5460);
const NOISE = +opt('noise', 0.05); // allowed ms/sample ratio slack (shared-box timing noise)
fs.mkdirSync(OUT, { recursive: true });

function loadPlaywright() {
  for (const root of [B, A, path.resolve(here, '../../../engine'), process.cwd()]) {
    try { return createRequire(path.join(root, 'package.json'))('playwright-core'); } catch { /* next */ }
  }
  throw new Error('playwright-core not found (npm i playwright-core in a viewer root)');
}
const { chromium } = loadPlaywright();

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.bin': 'application/octet-stream', '.png': 'image/png' };
function safeJoin(base, rel) {
  const f = path.resolve(base, '.' + path.posix.normalize('/' + decodeURIComponent(rel)));
  return f === base || f.startsWith(base + path.sep) ? f : null;
}
// serves <root> at / and LIB at /library/ (index.json generated from subfolders with manifest.json)
function serve(root, port) {
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    let f;
    if (u.pathname === '/library/index.json') {
      const ids = fs.readdirSync(LIB).filter((d) => fs.existsSync(path.join(LIB, d, 'manifest.json')));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(ids.map((id) => ({ id, displayName: id }))));
    }
    const eng = path.resolve(root, '../../engine'); // refactored viewers import engine/stepsdf via /engine/
    if (u.pathname.startsWith('/library/')) f = safeJoin(LIB, u.pathname.slice('/library/'.length));
    else if (u.pathname.startsWith('/engine/') && fs.existsSync(eng)) f = safeJoin(eng, u.pathname.slice('/engine/'.length));
    else f = safeJoin(root, u.pathname.endsWith('/') ? u.pathname + 'index.html' : u.pathname);
    let st = null;
    try { st = f && fs.statSync(f); } catch { /* missing */ }
    if (!st || !st.isFile()) {
      if (f && fs.existsSync(f + '.gz')) { // sdf.bin.gz entries
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return fs.createReadStream(f + '.gz').pipe(zlib.createGunzip()).pipe(res);
      }
      res.writeHead(404); return res.end('not found');
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-store' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((r) => srv.listen(port, '127.0.0.1', () => r(srv)));
}

const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({
  env, ...(process.env.CHROME || fs.existsSync('/usr/bin/google-chrome') ? { executablePath: process.env.CHROME || '/usr/bin/google-chrome' } : { channel: 'chrome' }),
  args: process.env.GATE_GPU ? ['--use-angle=' + (process.env.ANGLE || (process.platform === 'win32' ? 'vulkan' : 'gl')), '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu']
    : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--use-gl=angle'], // GATE_GPU=1: real GPU (Vulkan on Windows)
});

// mid-range pose for every joint: 30 % from home towards the upper limit (continuous: +37 deg)
const poseFor = (axes) => Object.fromEntries(axes.map((a) => [a.name, a.continuous ? a.home + 37 : a.home + (a.max - a.home) * 0.3]));

async function openViewer(root, tag, port, model, quality) {
  const srv = await serve(root, port);
  const page = await browser.newPage({ viewport: { width: W, height: H } });
  const errs = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/404/.test(m.text())) errs.push(m.text()); });
  const t0 = Date.now();
  await page.goto(`http://127.0.0.1:${port}/tools/shoot.html?model=${encodeURIComponent(model)}&w=${W}&h=${H}&quality=${quality}`);
  const info = await page.evaluate(() => window.shoot.ready);
  return { tag, srv, page, errs, info, loadMs: Date.now() - t0 };
}

async function capture(v, name) {
  const png = await v.page.evaluate(() => window.shoot.capture());
  const file = path.join(OUT, `${v.tag}-${name}.png`);
  fs.writeFileSync(file, Buffer.from(png.split(',')[1], 'base64'));
  const px = await v.page.evaluate(async (url) => {
    const im = new Image(); im.src = url; await im.decode();
    const c = document.createElement('canvas'); c.width = im.width; c.height = im.height;
    const g = c.getContext('2d'); g.drawImage(im, 0, 0);
    return Array.from(g.getImageData(0, 0, im.width, im.height).data);
  }, png);
  return { file, px };
}

// Both viewers stay open; per view the timed renders alternate A, B, A, B, ... (REPS each) and the
// best ms/sample of each side is compared, so shared-box load hits both sides alike.
async function shootPair(model, quality) {
  const va = await openViewer(A, 'a', PORT, model, quality);
  const vb = await openViewer(B, 'b', PORT + 1, model, quality);
  const out = [];
  for (const view of VIEWS) {
    const pose = view === 'pose' ? poseFor(va.info.axes) : Object.fromEntries(va.info.axes.map((a) => [a.name, a.home]));
    const best = { a: Infinity, b: Infinity };
    for (const v of [va, vb]) {
      await v.page.evaluate(([vw, p]) => { window.shoot.setAxes(p); window.shoot.setView(vw); }, [view === 'pose' ? 'iso-rear-right' : view, pose]);
      await v.page.evaluate(() => window.shoot.renderSamples(1)); // compile + warm
    }
    for (let r = 0; r < REPS; r++) {
      for (const v of r % 2 ? [vb, va] : [va, vb]) {
        const res = await v.page.evaluate((n) => window.shoot.renderSamples(n), SPP);
        best[v.tag] = Math.min(best[v.tag], res.msPerSample);
      }
    }
    const name = `${model}-${quality}-${view}`;
    out.push({ view, a: { ms: best.a, ...(await capture(va, name)) }, b: { ms: best.b, ...(await capture(vb, name)) } });
  }
  for (const v of [va, vb]) {
    await v.page.close(); v.srv.close();
    if (v.errs.length) console.error(`[${v.tag}] console errors:`, v.errs.slice(0, 3).join(' | '));
  }
  return { loadMsA: va.loadMs, loadMsB: vb.loadMs, shots: out };
}

function diff(a, b) {
  let sum = 0, big = 0, n = 0;
  for (let i = 0; i < a.length; i += 4) {
    let m = 0;
    for (let k = 0; k < 3; k++) { const d = Math.abs(a[i + k] - b[i + k]); sum += d; m = Math.max(m, d); }
    if (m > 16) big++;
    n++;
  }
  return { meanAbs: sum / (n * 3), pxOver16Pct: (100 * big) / n };
}

let pass = true;
const rows = [];
for (const model of MODELS) {
  for (const quality of QUALS) {
    const r = await shootPair(model, quality);
    for (const { view, a: sa, b: sb } of r.shots) {
      const d = diff(sa.px, sb.px);
      const speed = sb.ms / sa.ms;
      const ok = d.meanAbs <= 0.5 && d.pxOver16Pct <= 0.05 && speed <= 1 + NOISE;
      pass &&= ok;
      const row = {
        model, quality, view, size: `${W}x${H}`, spp: SPP, reps: REPS, meanAbs: +d.meanAbs.toFixed(4), pxOver16Pct: +d.pxOver16Pct.toFixed(4),
        msPerSampleA: +sa.ms.toFixed(1), msPerSampleB: +sb.ms.toFixed(1), speedRatio: +speed.toFixed(3),
        loadMsA: r.loadMsA, loadMsB: r.loadMsB, pass: ok,
      };
      rows.push(row);
      console.log(JSON.stringify(row));
    }
  }
}
fs.writeFileSync(path.join(OUT, 'gate.json'), JSON.stringify(rows, null, 1));
console.log(pass ? 'GATE PASS' : 'GATE FAIL');
await browser.close();
process.exit(pass ? 0 : 1);
