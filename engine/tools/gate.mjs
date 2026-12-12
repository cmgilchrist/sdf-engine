// Parity + frame-time gate: this engine tree vs a reference engine tree (an older checkout), same view / t / spp / seed,
// headless Chrome (SwiftShader unless --gpu). Scenes: tools/gate-scenes.json (or --scenes <file>).
//   node tools/gate.mjs --base <engine dir> [filter]          render both trees, diff
//   node tools/gate.mjs --base <engine dir> --save-baseline     render only the reference into --baseline-dir (reuse later)
//   node tools/gate.mjs --baseline-dir <dir> [filter]          diff against stored reference PNGs (+ their timings)
// options: --out <dir> (default gate-out/)  --baseline-dir <dir>  --spp N (2)  --w 480 --h 270  --no-time  --strict-time
//          --time-base (re-time the reference in the same run)  --overlay <dir> (files served over the reference tree)
//          --lock <file> (run each render under `flock <file>`, Linux; for shared machines)  --gpu (no SwiftShader)
// filter: substrings of scene ids, comma-separated ("sandworm,chase-wide").
// PASS per scene: mean|d| <= 0.5 (0..255) and px>16 <= 0.05 % of pixels with a channel off by > 16.
// Frame time = ms per sample of a second renderShot() with programs compiled; > 1.10x the reference prints WARN-slower
// (FAIL with --strict-time). Software rendering timings are noisy: decide fps with tools/gpu-probe.mjs on a real GPU.
// A scene page that moved in this tree: add "refPage" to its entry in the scenes file.
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { diffPng } from './png.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const valued = new Set(['--spp', '--w', '--h', '--base', '--out', '--baseline-dir', '--overlay', '--lock', '--scenes', '--ref']);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const flag = (k) => argv.includes(k);
const filters = argv.filter((a, i) => !a.startsWith('--') && !valued.has(argv[i - 1])).join(',').split(',').filter(Boolean);
const REF_ROOT = path.resolve(opt('--ref', path.resolve(here, '..')));
const BASE_ROOT = opt('--base') ? path.resolve(opt('--base')) : null;
const SPP = +opt('--spp', 2), W = +opt('--w', 480), H = +opt('--h', 270);
const doTime = !flag('--no-time');
const LIM = { mean: 0.5, px16: 0.05, slow: 1.10 };
const scenesFile = opt('--scenes', path.join(here, 'gate-scenes.json'));
const scenes = JSON.parse(fs.readFileSync(scenesFile, 'utf8')).filter((s) => !filters.length || filters.some((f) => s.id.includes(f)));
const outDir = path.resolve(opt('--out', 'gate-out'));
const baseDir = opt('--baseline-dir') ? path.resolve(opt('--baseline-dir')) : path.join(outDir, 'base');
const overlay = opt('--overlay') ? path.resolve(opt('--overlay')) : null;
const lock = opt('--lock');
fs.mkdirSync(baseDir, { recursive: true }); fs.mkdirSync(outDir, { recursive: true });
const baseJsonF = path.join(baseDir, 'baseline.json');
const baseJson = fs.existsSync(baseJsonF) ? JSON.parse(fs.readFileSync(baseJsonF, 'utf8')) : {};

function render(root, page, s, out, isBase) {
  const q = new URLSearchParams({ shot: s.view, t: String(s.t), spp: String(s.spp ?? SPP), w: String(W), h: String(H), ...(s.q || {}) }).toString();
  const args = [path.join(here, 'gate-shot.mjs'), root, page, q, out, doTime ? String(s.spp ?? SPP) : '0', isBase && overlay ? overlay : '-'];
  const env = { ...process.env, ...(flag('--gpu') ? { GATE_GPU: '1' } : {}) };
  const r = lock ? spawnSync('flock', [lock, process.execPath, ...args], { encoding: 'utf8', maxBuffer: 1 << 24, timeout: 30 * 60000, env })
    : spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 1 << 24, timeout: 30 * 60000, env });
  const line = (r.stdout || '').trim().split('\n').filter((l) => l.startsWith('{')).pop();
  try { return JSON.parse(line); } catch { return { errors: ['no result: ' + (r.stderr || r.stdout || '').slice(0, 400)] }; }
}
const f2 = (x, d = 2) => (x == null || !isFinite(x) ? '-' : x.toFixed(d));
function saveBase(s) {
  const r = render(BASE_ROOT, s.page, s, path.join(baseDir, s.id + '.png'), true);
  baseJson[s.id] = { frameMs: r.frameMs, info: r.info, errors: r.errors, w: W, h: H, spp: s.spp ?? SPP, at: new Date().toISOString() };
  fs.writeFileSync(baseJsonF, JSON.stringify(baseJson, null, 1));
  return r;
}

if (flag('--save-baseline')) {
  if (!BASE_ROOT) { console.error('--save-baseline needs --base <engine dir>'); process.exit(2); }
  for (const s of scenes) {
    const r = saveBase(s);
    console.log(`${s.id.padEnd(22)} frame ${f2(r.frameMs, 0)} ms  wall ${f2(r.wallMs / 1000, 1)} s ${r.errors?.length ? 'ERR ' + r.errors.join(' | ') : ''}`);
  }
  process.exit(0);
}

const rows = []; let fails = 0;
console.log(`gate: ${REF_ROOT}\n  vs: ${BASE_ROOT || baseDir}  (${W}x${H}, spp ${SPP})`);
console.log('scene                  mean|d|  px>16%   ref ms  base ms  ratio  result');
for (const s of scenes) {
  const bpng = path.join(baseDir, s.id + '.png');
  if (BASE_ROOT && (!fs.existsSync(bpng) || !opt('--baseline-dir'))) saveBase(s);   // no stored reference: render it now
  if (!fs.existsSync(bpng)) { console.log(`${s.id.padEnd(22)} no reference image (pass --base <engine dir>)`); fails++; continue; }
  const out = path.join(outDir, s.id + '.png');
  const r = render(REF_ROOT, s.refPage || s.page, s, out, false);
  let baseMs = baseJson[s.id]?.frameMs ?? null;
  if (doTime && BASE_ROOT && flag('--time-base')) { const b = render(BASE_ROOT, s.page, s, path.join(outDir, s.id + '.base.png'), true); if (b.frameMs != null) baseMs = b.frameMs; }
  let d = { mean: Infinity, px16: 100 };
  if (fs.existsSync(out) && !r.info?.error) d = diffPng(bpng, out);
  const ratio = doTime && r.frameMs != null && baseMs ? r.frameMs / baseMs : null;
  const why = [], warn = [];
  if (r.info?.error || (r.errors || []).length) why.push('errors');
  if (!(d.mean <= LIM.mean)) why.push('mean');
  if (!(d.px16 <= LIM.px16)) why.push('px16');
  if (ratio != null && ratio > LIM.slow) (flag('--strict-time') ? why : warn).push('slower');
  if (doTime && r.frameMs == null) warn.push('no-timing');
  const ok = !why.length; if (!ok) fails++;
  rows.push({ id: s.id, ...d, refMs: r.frameMs, baseMs, ratio, ok, why, warn, errors: r.errors, info: r.info });
  console.log(`${s.id.padEnd(22)} ${f2(d.mean, 3).padStart(7)}  ${f2(d.px16, 3).padStart(6)}  ${f2(r.frameMs, 0).padStart(7)}  ${f2(baseMs, 0).padStart(7)}  ${f2(ratio).padStart(5)}  ${ok ? 'PASS' : 'FAIL ' + why.join(',')}${warn.length ? ' WARN-' + warn.join(',') : ''}`);
  for (const e of r.errors || []) console.log('    ' + e);
}
fs.writeFileSync(path.join(outDir, 'last.json'), JSON.stringify({ at: new Date().toISOString(), W, H, SPP, rows }, null, 1));
console.log(fails ? `GATE FAIL (${fails}/${scenes.length})` : `GATE PASS (${scenes.length} scenes)`);
process.exitCode = fails ? 1 : 0;
