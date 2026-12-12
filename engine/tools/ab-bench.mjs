// Part of the engine tools. Example: node tools/ab-bench.mjs --a ../old/engine --b . --out ab-out --filter chase --presets high
// A/B GPU benchmark + quality capture on a real GPU (Chrome, ANGLE Vulkan by default).
//   node ab-bench.mjs --a <engine dir> --b <engine dir> --out <dir> [--scenes gate-scenes.json] [--filter x,y] [--w 1920 --h 1080]
//        [--presets draft,high,ultra] [--spp 16] [--reps 5] [--ref-spp 1024] [--ref-w 1280 --ref-h 720] [--no-ref]
// Per scene and preset: both trees in separate tabs of one browser, alternating renderShot({spp, seed:1}) reps times,
// (the last timed render of each tree is saved to <out>/parity/<scene>.<preset>.{a,b}.png for a pixel diff), median ms per sample -> fps-equivalent (1000/ms) at a fixed internal resolution (no adaptive scale, no idle frames).
// Quality capture (tree b, and a when --ref-a): at ref size, an ultra reference at --ref-spp and each preset's still at its
// normal spp plus its 1-sample moving frame are saved as PNGs (score them with FLIP/SSIM offline). Writes <out>/ab.json.
import http from 'http'; import fs from 'fs'; import path from 'path'; import { createRequire } from 'module'; import { fileURLToPath } from 'url';
const A = process.argv.slice(2); const arg = (k, d) => { const i = A.indexOf('--' + k); return i >= 0 ? A[i + 1] : d; }; const has = (k) => A.includes('--' + k);
const here = path.dirname(fileURLToPath(import.meta.url));
const ta = path.resolve(arg('a')), tb = path.resolve(arg('b')), out = path.resolve(arg('out', 'ab-out'));
const scenes = JSON.parse(fs.readFileSync(arg('scenes', path.join(tb, 'tools/gate-scenes.json')), 'utf8')).filter((s) => !arg('filter') || arg('filter').split(',').some((f) => s.id.includes(f)));
const W = +arg('w', 1920), H = +arg('h', 1080), spp = +arg('spp', 16), reps = +arg('reps', 5), presets = arg('presets', 'draft,high,ultra').split(',');
const refSpp = +arg('ref-spp', 1024), RW = +arg('ref-w', 1280), RH = +arg('ref-h', 720), stillSpp = Object.fromEntries(arg('still-spp', 'draft:16,high:64,ultra:128').split(',').map((x) => [x.split(':')[0], +x.split(':')[1]]));
fs.mkdirSync(out, { recursive: true });
let chromium; for (const r of [here, tb, ta]) { try { chromium = createRequire(path.join(r, 'x.js'))('playwright-core').chromium; break; } catch {} }
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.bin': 'application/octet-stream', '.wasm': 'application/wasm' };
function serve(root) { const s = http.createServer((req, res) => { let u; try { u = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); return res.end(); } const f = path.join(root, u); if (!f.startsWith(root)) { res.writeHead(403); return res.end(); } fs.readFile(f, (e, b) => { if (e) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(b); }); }); return new Promise((r) => s.listen(0, '127.0.0.1', () => r(s))); }
const sa = await serve(ta), sb = await serve(tb);
const angle = arg('angle', process.platform === 'win32' ? 'vulkan' : 'gl');
const browser = await chromium.launch({ channel: 'chrome', headless: !process.env.HEADED, args: ['--use-angle=' + angle, '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu', '--disable-gpu-vsync', '--disable-frame-rate-limit', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', ...(angle === 'swiftshader' ? ['--enable-unsafe-swiftshader'] : [])] });
const results = []; const log = (...x) => console.log(new Date().toISOString().slice(11, 19), ...x);
async function open(srv, sc, w, h) { const p = await browser.newPage({ viewport: { width: w, height: h } }); const errs = []; p.on('pageerror', (e) => errs.push(e.message.slice(0, 300))); const q = new URLSearchParams({ shot: sc.view, t: sc.t, w, h, spp: 1 }); await p.goto('http://127.0.0.1:' + srv.address().port + '/' + sc.page + '?' + q, { timeout: 600000 }); await p.waitForFunction(() => window.__labReady === true, null, { timeout: 600000, polling: 250 }); p._errs = errs; return p; }
const shot = (p, o) => p.evaluate(async (o) => { const r = await window.__rayLab.sr.renderShot({ tileHeight: 4096, tileMs: 1e9, ...o }); return { ms: r.ms, spp: r.spp }; }, o);
for (const sc of scenes) {
  let pa, pb;
  try { pa = await open(sa, sc, W, H); pb = await open(sb, sc, W, H); } catch (e) { log('FAIL open', sc.id, e.message.split('\n')[0]); results.push({ id: sc.id, error: e.message.slice(0, 200) }); await pa?.close(); continue; }
  const gpu = await pb.evaluate(() => { const g = document.createElement('canvas').getContext('webgl2'); const x = g.getExtension('WEBGL_debug_renderer_info'); return x ? g.getParameter(x.UNMASKED_RENDERER_WEBGL) : ''; });
  for (const q of presets) {
    const ma = [], mb = [];
    try {
      await shot(pa, { spp: 2, seed: 1, quality: q }); await shot(pb, { spp: 2, seed: 1, quality: q });
      for (let i = 0; i < reps; i++) { const x = await shot(pa, { spp, seed: 1, quality: q }); ma.push(x.ms / x.spp); const y = await shot(pb, { spp, seed: 1, quality: q }); mb.push(y.ms / y.spp); }
    } catch (e) { log('FAIL time', sc.id, q, e.message.split('\n')[0]); }
    if (ma.length) { const d = path.join(out, 'parity'); fs.mkdirSync(d, { recursive: true }); await pa.screenshot({ path: path.join(d, sc.id + '.' + q + '.a.png') }); await pb.screenshot({ path: path.join(d, sc.id + '.' + q + '.b.png') }); }
    const med = (v) => v.length ? v.slice().sort((a, b) => a - b)[v.length >> 1] : null;
    const mn = (v) => v.length ? Math.min(...v) : null;
    const r = { id: sc.id, preset: q, w: W, h: H, aMs: mn(ma), bMs: mn(mb), aMed: med(ma), bMed: med(mb), aFps: ma.length ? 1000 / med(ma) : null, bFps: mb.length ? 1000 / med(mb) : null, gpu };
    results.push(r); log(sc.id, q, 'A', r.aMs?.toFixed(2), 'B', r.bMs?.toFixed(2), 'ms/sample (min of reps)', 'med', r.aMed?.toFixed(2), r.bMed?.toFixed(2));
  }
  await pa.close(); await pb.close();
  if (!has('no-ref')) {
    for (const [tag, srv] of [['b', sb], ...(has('ref-a') ? [['a', sa]] : [])]) {
      let p; try {
        p = await open(srv, sc, RW, RH); const d = path.join(out, 'q-' + tag); fs.mkdirSync(d, { recursive: true });
        await shot(p, { spp: refSpp, seed: 7, quality: 'ultra' }); await p.screenshot({ path: path.join(d, sc.id + '.ref.png') });
        for (const q of presets) { await shot(p, { spp: stillSpp[q] || 64, seed: 1, quality: q }); await p.screenshot({ path: path.join(d, sc.id + '.' + q + '.png') });
          await shot(p, { spp: 1, seed: 1, quality: q, moving: true }); await p.screenshot({ path: path.join(d, sc.id + '.' + q + '-moving.png') }); }
        log('quality set', tag, sc.id);
      } catch (e) { log('FAIL quality', tag, sc.id, e.message.split('\n')[0]); }
      await p?.close();
    }
  }
  fs.writeFileSync(path.join(out, 'ab.json'), JSON.stringify(results, null, 1));
}
await browser.close(); sa.close(); sb.close(); log('done', out);
