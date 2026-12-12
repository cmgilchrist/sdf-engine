// Tiny zero-dependency static server for the engine examples (offline).
// usage: node tools/serve.mjs [port] [--open]  -> http://localhost:5178/  (works on Windows, macOS and Linux)
// --open: on Windows launches Chrome (else Edge) itself on the discrete GPU with ANGLE on Vulkan (D3D11 compiles the raymarch
//   shaders for minutes; ANGLE GL picks the integrated GPU), in a separate profile (<lab>/.chrome-lab-profile) so the flags apply
//   even when Chrome is already open. Elsewhere, or if neither browser is installed: the default browser (`open` / `xdg-open` / `start`).
//   Env LAB_ANGLE overrides the ANGLE backend (vulkan | d3d11 | gl).
// Direct pages: http://localhost:5178/examples/sandworm/preview.html (?view=, ?quality=draft|high|ultra, ?build=0..6)
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = +(process.argv.slice(2).find((a) => /^\d+$/.test(a)) || process.env.PORT || 5178);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webm': 'video/webm', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.glsl': 'text/plain; charset=utf-8', '.wasm': 'application/wasm' };
export function startServer(p = port) {
  const srv = http.createServer((req, res) => {
    let u;
    try { u = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); return res.end(); }
    if (u.endsWith('/')) u += 'index.html';
    const f = path.join(root, u);
    if (f !== root && !f.startsWith(root + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(f, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('404 ' + u); }
      const head = { 'Content-Type': types[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' };
      // byte ranges, so the browser can seek inside videos
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (m && (m[1] || m[2])) {
        let a = m[1] ? +m[1] : Math.max(0, buf.length - +m[2]), b = m[1] && m[2] ? Math.min(+m[2], buf.length - 1) : buf.length - 1;
        if (a > b || a >= buf.length) { res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` }); return res.end(); }
        res.writeHead(206, { ...head, 'Content-Range': `bytes ${a}-${b}/${buf.length}`, 'Content-Length': b - a + 1 });
        return res.end(req.method === 'HEAD' ? undefined : buf.subarray(a, b + 1));
      }
      res.writeHead(200, { ...head, 'Content-Length': buf.length });
      res.end(req.method === 'HEAD' ? undefined : buf);
    });
  });
  return new Promise((r) => srv.listen(p, () => r(srv)));
}
const isMain = !!process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) {
  startServer().then(async () => {
    const url = `http://localhost:${port}/`;
    console.log(`SDF engine:    ${url}  (Ctrl+C to stop)`);
    console.log(`Sandworm:      ${url}examples/sandworm/preview.html`);
    if (process.argv.includes('--open')) openBrowser(url);
  });
}

// Windows: Chrome / Edge with the NVIDIA-friendly flags (see header); returns false if neither is installed.
function openLabBrowserWin(url) {
  const env = process.env;
  const cands = [
    [env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'], [env['PROGRAMFILES(X86)'], 'Google/Chrome/Application/chrome.exe'],
    [env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'],
    [env['PROGRAMFILES(X86)'], 'Microsoft/Edge/Application/msedge.exe'], [env.PROGRAMFILES, 'Microsoft/Edge/Application/msedge.exe'],
  ].filter(([b]) => b).map(([b, r]) => path.join(b, r));
  const exe = cands.find((f) => fs.existsSync(f));
  if (!exe) return false;
  const args = [`--use-angle=${env.LAB_ANGLE || 'vulkan'}`, '--force_high_performance_gpu', '--ignore-gpu-blocklist', '--enable-gpu-rasterization',
    `--user-data-dir=${path.join(root, '.chrome-lab-profile')}`, '--no-first-run', '--no-default-browser-check', '--new-window', url];
  console.log(`Browser:       ${exe} (ANGLE ${env.LAB_ANGLE || 'vulkan'}, high-performance GPU)`);
  return import('child_process').then(({ spawn }) => { spawn(exe, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); return true; });
}
async function openBrowser(url) {
  const { spawn } = await import('child_process');
  try { if (process.platform === 'win32' && (await openLabBrowserWin(url))) return; } catch { /* fall back to the default browser */ }
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch {}
}
