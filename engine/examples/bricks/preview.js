// Brick-map lab page. Bakes the sculpture field, then hosts it in the shared raylab.
// URL: ?bq=draft|high|ultra  ?cols= ?rows= ?spacing=  ?eval=0|1|2  ?hybrid=  ?lod=  ?lodScale=  ?mb=
//      ?quality=draft|high|ultra  ?view=wide|close|orbit  ?bench=1  ?shot=<view>&t=&w=&h=&spp=
// ?bench=1 pins full resolution, turns TAA off, and fills window.__bench = {frames, gpuMsMean, gpuMsP95, fps}.
// window.__brickFrame({t, spp, view, quality}) renders one still on the already-baked page.
import { createRayLab } from '../../host/index.js';
import { bakeBrickMap, bakeBrickMapGPU, applyBudget } from '../../bricks/index.js';
import { BAKE_PRESETS, makeField } from './field.js';
import { createBrickModel } from './model.js';
import { VIEWS, orbitPos } from './views.js';

const P = new URLSearchParams(location.search);
const bqName = (P.get('bq') || 'high').toLowerCase();
const preset = BAKE_PRESETS[bqName] || BAKE_PRESETS.high;
const cols = Math.max(1, Math.round(+(P.get('cols') || 12)));
const rows = Math.max(1, Math.round(+(P.get('rows') || 10)));
const spacing = +(P.get('spacing') || 2.8) || 2.8;
const bench = P.get('bench') === '1';
const note = document.getElementById('bake');

if (bench && !P.get('view')) {
  const u = new URL(location.href);
  u.searchParams.set('view', 'orbit');
  history.replaceState(null, '', u);
}

function softGL(gl) {
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const name = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : '';
  return /swiftshader|llvmpipe|softpipe|software/i.test(name);
}

function bake(field, budgetBytes, focus) {
  const opts = {
    bounds: field.bounds,
    voxel: preset.voxel,
    brick: 8,
    apron: 1,
    bits: preset.bits,
    levels: preset.levels,
    lip: 1,
    bandVoxels: preset.bandVoxels,
    guard: 1e-5,
    pad: 1,
    lodBias: preset.lodBias,
    budgetBytes,
    focus,
    onProgress: (level, done, total) => { if (note) note.textContent = `Baking brick map… level ${level} (${done}/${total})`; },
  };
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl2', { antialias: false, powerPreference: 'high-performance' });
  if (gl && !softGL(gl)) {
    try {
      const t0 = performance.now();
      const map = bakeBrickMapGPU(gl, { ...opts, glsl: field.glslBake, fn: 'brkField' });
      return { map, via: 'gpu', bakeMs: performance.now() - t0 };
    } catch (e) {
      console.warn('brick gpu bake failed, using the CPU field', e);
    }
  }
  const t0 = performance.now();
  const map = bakeBrickMap(field, opts);
  return { map, via: 'cpu', bakeMs: performance.now() - t0 };
}

function fmtMB(bytes) { return (bytes / (1024 * 1024)).toFixed(2) + ' MB'; }

await new Promise((r) => requestAnimationFrame(r));
let field;
try {
field = makeField({ cols, rows, spacing });
const shotName = P.get('shot');
const shotView = shotName && VIEWS[shotName] ? VIEWS[shotName] : null;
const focus = shotView ? orbitPos(shotView, +(P.get('t') || 0)).pos : [
  (field.bounds.min[0] + field.bounds.max[0]) * 0.5,
  (field.bounds.min[1] + field.bounds.max[1]) * 0.5,
  (field.bounds.min[2] + field.bounds.max[2]) * 0.5,
];
const urlMb = P.get('mb');
const budgetBytes = urlMb != null && +urlMb > 0 ? +urlMb * 1048576 : Infinity;
const baked = bake(field, budgetBytes, focus);
const map = baked.map;
const model = createBrickModel(map, field);

const hud = document.createElement('div');
hud.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:4;font:12px ui-monospace,monospace;color:#d5deea;background:rgba(8,12,18,.78);padding:8px 10px;border:1px solid #2a3444;white-space:pre;pointer-events:none;line-height:1.45';
document.body.appendChild(hud);

const modeName = (e) => (e > 1.5 ? 'hybrid' : e > 0.5 ? 'analytic' : 'brick');
function paintHud(params) {
  const s = map.stats;
  const evalV = params ? +params.eval : 0;
  hud.textContent = [
    `${field.count} objects  ·  ${modeName(evalV)}  ·  ${bqName} bake (${baked.via} ${(baked.bakeMs / 1000).toFixed(2)} s)`,
    `${s.bits}-bit  brick ${s.brick}³ + apron ${map.apron}  ·  ${s.levels.length} lod  ·  E ${s.maxInterpError.toFixed(3)} m`,
    `resident ${s.residentBricks}/${map.bricks} bricks  ·  ${fmtMB(s.gpuBytes)} used  ·  ${fmtMB(s.allocatedBytes)} atlas`,
    `cpu field ${fmtMB(s.cpuBytes)}  ·  budget ${Number.isFinite(s.budgetBytes) ? fmtMB(s.budgetBytes) : 'all'}`,
  ].join('\n');
}
paintHud(null);

let resKey = '';
function onFrame(ctx) {
  paintHud(ctx.params);
  if (ctx.shot) return null;
  const mb = +ctx.params.mb || 0;
  const budget = mb > 0 ? mb * 1048576 : Infinity;
  if (budget === Infinity && map.budgetBytes === Infinity) return null;
  const cam = window.__rayLab?.camera?.position;
  const f = cam ? [cam.x, cam.y, cam.z] : focus;
  const key = `${budget}|${f.map((v) => Math.round(v * 2)).join(',')}`;
  if (key === resKey) return null;
  resKey = key;
  applyBudget(map, budget, f, (map.frame || 0) + 1);
  const g = map.gpu;
  ctx.sr.setTexture('brkAtlas', g.atlas);
  ctx.sr.setTexture('brkIndir', g.indir, g.size3);
  ctx.sr.setTexture('brkFeat', g.feat, g.size3);
  ctx.sr.setTexture('brkAnch', g.anch, g.size3);
  paintHud(ctx.params);
  return null;
}

if (note) note.remove();
const lab = createRayLab({
  title: 'BRICK MAP',
  model,
  views: VIEWS,
  toggles: [{ label: 'FIELD', param: 'eval', options: [['BRICKS', 0], ['ANALYTIC', 1], ['HYBRID', 2]] }],
  panel: ['hybrid', 'lod', 'lodScale', 'mb'],
  onFrame,
});

window.__brickStats = {
  via: baked.via,
  bakeMs: baked.bakeMs,
  preset: bqName,
  count: field.count,
  cols, rows, spacing,
  ...map.stats,
};
window.__brickReady = true;

window.__brickFrame = async ({ t = 0, spp = 4, view = 'orbit', quality = 'high' } = {}) => {
  const v = VIEWS[view] || VIEWS.wide;
  const cam = orbitPos(v, t);
  lab.pause();
  if (lab.controls) lab.controls.enableDamping = false;
  lab.camera.position.set(cam.pos[0], cam.pos[1], cam.pos[2]);
  lab.camera.fov = cam.fov;
  lab.camera.updateProjectionMatrix();
  lab.camera.lookAt(cam.target[0], cam.target[1], cam.target[2]);
  if (lab.controls) lab.controls.target.set(cam.target[0], cam.target[1], cam.target[2]);
  lab.sr.setCamera(lab.camera);
  const prev = lab.sr.render;
  lab.sr.render = () => false;
  try {
    return await lab.sr.renderShot({ spp, seed: Math.round(t * 30) % 4096, quality });
  } finally {
    lab.sr.render = prev;
  }
};

if (bench) {
  lab.sr.pinScale = 1;
  lab.sr.taa = false;
  lab.sr.markChanged();
  const warmup = 8;
  const need = 24;
  const deadline = performance.now() + 90000;
  const samples = [];
  let seen = lab.drawn;
  let source = 'timer';
  let bare = 0;
  const tick = () => {
    if (lab.drawn !== seen) {
      seen = lab.drawn;
      const sr = lab.sr;
      // Timer results arrive a few frames late and are the renderer's smoothed accumulation time.
      // Do not mix those with a readPixels stall. Fall back to sync only after the query stays empty.
      if (Number.isFinite(sr.gpuMs)) {
        if (source !== 'timer') { samples.length = 0; source = 'timer'; }
        samples.push(sr.gpuMs);
      } else if (++bare >= 12 && typeof sr.sync === 'function') {
        source = 'sync';
        const t0 = performance.now();
        sr.sync();
        samples.push(performance.now() - t0);
      }
    }
    const done = samples.length >= warmup + need || (samples.length > warmup && performance.now() > deadline);
    if (!done) { requestAnimationFrame(tick); return; }
    const s = samples.slice(warmup);
    const use = s.length ? s : samples.slice();
    const sorted = [...use].sort((a, b) => a - b);
    const mean = use.reduce((a, b) => a + b, 0) / use.length;
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    window.__bench = {
      frames: use.length,
      gpuMsMean: mean,
      gpuMsP95: p95,
      fps: mean > 0 ? 1000 / mean : 0,
      source,
      preset: lab.sr.quality,
    };
  };
  requestAnimationFrame(tick);
}
} catch (err) {
  console.error(err);
  window.__brickError = String(err && err.stack || err);
  window.__brickReady = true;
  window.__labInfo = { error: window.__brickError };
  window.__labReady = true;
  if (note) note.textContent = window.__brickError;
}
