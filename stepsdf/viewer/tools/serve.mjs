// Zero-dependency static server for the STEP-SDF viewer.
// usage: node tools/serve.mjs [port] [--open] [--library <dir>]   (default port 5190, or PORT env)
//   /            -> viewer/
//   /engine/*    -> ../../engine/*  (engine/stepsdf + engine/kinematics; the viewer's src/ shims import them)
//   /library/*   -> <dir>/*  (--library or STEPSDF_LIBRARY; default ../library, the public sample entries;
//                   point it at a private library folder instead of copying data into the tree)
//   /library/index.json -> ../library/index.json if present, else a generated listing of entries
// Import from other tools:  import { startServer } from './serve.mjs'; const srv = await startServer(0);
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const viewerRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const engineRoot = path.resolve(viewerRoot, '..', '..', 'engine');
const libArg = process.argv.indexOf('--library');
let libraryRoot = path.resolve(libArg > 0 ? process.argv[libArg + 1] : process.env.STEPSDF_LIBRARY || path.resolve(viewerRoot, '..', 'library'));
/** serve a different library folder (tools importing startServer) */
export function setLibraryRoot(dir) { libraryRoot = path.resolve(dir); manifestCache.clear(); }
const DEFAULT_PORT = +(process.argv.slice(2).find((a, i, all) => /^\d+$/.test(a) && all[i - 1] !== '--library') || process.env.PORT || 5190);

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.wasm': 'application/wasm', '.bin': 'application/octet-stream', '.woff2': 'font/woff2',
};

// Resolve `rel` under `base`; returns null if it escapes base.
function safeJoin(base, rel) {
  const f = path.resolve(base, '.' + path.posix.normalize('/' + rel));
  return f === base || f.startsWith(base + path.sep) ? f : null;
}

// ---- dynamic library index -------------------------------------------------------------------
const manifestCache = new Map(); // dir -> {mtimeMs, entry}

async function summarize(id) {
  const dir = path.join(libraryRoot, id);
  const mf = path.join(dir, 'manifest.json');
  let st;
  try { st = await fs.promises.stat(mf); } catch { return null; }
  const hit = manifestCache.get(id);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.entry;
  let m = {};
  try { m = JSON.parse(await fs.promises.readFile(mf, 'utf8')); } catch (e) { m = { error: String(e.message || e) }; }
  let hasPreviews = false;
  try { hasPreviews = (await fs.promises.readdir(path.join(dir, 'previews'))).some((n) => /\.(png|mp4)$/i.test(n)); } catch {}
  const entry = {
    id,
    displayName: m.displayName || id,
    schema: m.schema || null,
    instances: Array.isArray(m.instances) ? m.instances.length : 0,
    shapes: Array.isArray(m.shapes) ? m.shapes.length : 0,
    hasPreviews,
    ...(m.error ? { error: m.error } : {}),
  };
  manifestCache.set(id, { mtimeMs: st.mtimeMs, entry });
  return entry;
}

export async function listLibrary() {
  let dirs = [];
  try { dirs = (await fs.promises.readdir(libraryRoot, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
  const entries = (await Promise.all(dirs.map(summarize))).filter(Boolean);
  entries.sort((a, b) => (a.id.startsWith('_') - b.id.startsWith('_')) || a.id.localeCompare(b.id));
  return entries;
}

// ---- static files ------------------------------------------------------------------------------
async function sendFile(req, res, f) {
  let st;
  try { st = await fs.promises.stat(f); } catch {
    // big binaries ship gzipped (sdf.bin.gz): stream them with Content-Encoding so the browser inflates them
    try {
      const gz = f + '.gz', gst = await fs.promises.stat(gz);
      let decoded = 0;
      try { decoded = JSON.parse(await fs.promises.readFile(gz + '.json', 'utf8')).bytes || 0; } catch {}
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream',
        'Content-Encoding': 'gzip', 'Content-Length': gst.size, 'Cache-Control': 'no-store',
        ...(decoded ? { 'X-Decoded-Length': String(decoded), 'Access-Control-Expose-Headers': 'X-Decoded-Length' } : {}) });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(gz).on('error', () => res.destroy()).pipe(res);
    } catch { return notFound(res, req.url); }
  }
  if (st.isDirectory()) {
    const idx = path.join(f, 'index.html');
    if (!req.url.split('?')[0].endsWith('/')) { res.writeHead(301, { Location: req.url.replace(/(\?|$)/, '/$1') }); return res.end(); }
    return sendFile(req, res, idx);
  }
  const headers = {
    'Content-Type': TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'bytes',
  };
  const range = req.headers.range && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
  if (range && (range[1] || range[2])) {
    let start = range[1] ? +range[1] : Math.max(0, st.size - +range[2]);
    let end = range[1] && range[2] ? Math.min(+range[2], st.size - 1) : st.size - 1;
    if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(f, { start, end }).on('error', () => res.destroy()).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(f).on('error', () => res.destroy()).pipe(res);
}

function notFound(res, u) {
  if (!res.headersSent) res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end('404 ' + u);
}

async function handle(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  let u;
  try { u = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); return res.end(); }
  if (u.includes('\0')) { res.writeHead(400); return res.end(); }

  if (u === '/library/index.json' || u === '/library/' || u === '/library') {
    const file = path.join(libraryRoot, 'index.json');
    if (fs.existsSync(file)) return sendFile(req, res, file);
    const body = JSON.stringify(await listLibrary(), null, 1);
    res.writeHead(200, { 'Content-Type': TYPES['.json'], 'Cache-Control': 'no-store' });
    return res.end(req.method === 'HEAD' ? undefined : body);
  }
  let f;
  if (u.startsWith('/library/')) f = safeJoin(libraryRoot, u.slice('/library'.length));
  else if (u.startsWith('/engine/')) f = safeJoin(engineRoot, u.slice('/engine'.length));
  else f = safeJoin(viewerRoot, u);
  if (!f) { res.writeHead(403); return res.end(); }
  if (path.basename(f) === 'node_modules' || f.includes(path.sep + 'node_modules' + path.sep)) return notFound(res, u);
  return sendFile(req, res, f);
}

/** Start the server. port 0 = random free port; read server.address().port. */
export async function startServer(port = 5190) {
  const srv = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('500 ' + (e && e.message));
    });
  });
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(port, () => { srv.off('error', reject); resolve(); }); });
  return srv;
}

function openBrowser(url) {
  import('child_process').then(({ spawn }) => {
    const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    try { spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch {}
  }).catch(() => {});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer(DEFAULT_PORT).then(async (srv) => {
    const port = srv.address().port;
    const lib = await listLibrary();
    const first = lib.find((e) => e.id === 'arm') || lib[0];
    const url = `http://localhost:${port}/` + (first ? `?model=${encodeURIComponent(first.id)}` : '');
    console.log(`STEP-SDF viewer: ${url}  (Ctrl+C to stop)`);
    console.log(`  library: ${libraryRoot} (${lib.length ? lib.map((e) => e.id).join(', ') : 'no entries yet'})`);
    if (process.argv.includes('--open')) openBrowser(url);
  }).catch((e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${DEFAULT_PORT} is in use. Try: node tools/serve.mjs ${DEFAULT_PORT + 1}` : e);
    process.exit(1);
  });
}
