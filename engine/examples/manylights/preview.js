// MANY LIGHTS: the hall of primitives (./manylights.model.js) lit by 256-1024 small coloured lights through the ReSTIR
// direct-lighting renderer (engine/restir). ./classic.html shows the same model in the classic sun renderer.
// URL: ?view=hall|aisle|close|orbit  ?quality=draft|high|ultra  ?mode=restir|plain|reference  ?lights=256|512|1024
//      ?denoise=0|1 ?taa=0|1 ?dbg=0..7 (buffer view) ?dpr=  and any preset field of engine/restir/presets.js
//      (?candidates=8 ?spatialSamples=4 ?plainSamples=2 ?scale=0.75 ?bias=unbiased ?shadows=area ?atrous=4 ...)
// Keys: M cycles the mode (ReSTIR / plain light sampling / reference), D denoiser, T TAA, space pause, 1-4 views, F free camera.
// Bench:  ?bench=1[&frames=300&warm=60&passms=1] -> window.__bench = { done, frames, gpuMsMean, gpuMsP95, gpuMsMin, fps, timer, passMs, info }
// Shots:  ?shot=<view>&t=&w=&h=&warm=24[&spp=N with mode=reference] -> window.__labReady / window.__labInfo, then
//         await window.__manylights.frame(t) renders one more frame at time t (increasing t; the pipeline is temporal).
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createRestirRenderer, RESTIR_PRESETS, RESTIR_MODES, RESTIR_QUALITIES } from '../../restir/index.js';
import model from './manylights.model.js';
import { VIEWS } from './views.js';

const P = new URLSearchParams(location.search);
const shot = P.get('shot');
const bench = P.get('bench') === '1';
const LATTICE = { 256: [16, 8], 512: [32, 8], 1024: [32, 16] };
const state = {
  view: shot || P.get('view') || (bench ? 'orbit' : 'hall'),
  lights: LATTICE[P.get('lights')] ? +P.get('lights') : 1024,
  t: +(P.get('t') || 0), playing: !shot, free: false,
};
if (!VIEWS[state.view]) state.view = 'hall';

// preset overrides from the URL
const over = {};
for (const [k, d] of Object.entries(RESTIR_PRESETS.high)) {
  const v = P.get(k);
  if (v == null || v === '') continue;
  if (typeof d === 'number') { if (Number.isFinite(+v)) over[k] = +v; } else over[k] = v;
}
const W = shot ? Math.round(+(P.get('w') || 1280)) : innerWidth, H = shot ? Math.round(+(P.get('h') || 720)) : innerHeight;
const dpr = Math.max(0.25, +(P.get('dpr') || 1) || 1);
const canvas = document.createElement('canvas');
canvas.style.cssText = `display:block;width:${W}px;height:${H}px;touch-action:none`;
document.body.appendChild(canvas);

let rr;
try {
  rr = createRestirRenderer(canvas, model, {
    quality: P.get('quality') || P.get('q') || 'high', mode: P.get('mode') || 'restir', ...over,
    width: Math.round(W * dpr), height: Math.round(H * dpr), preserveDrawingBuffer: !!shot, passTimers: P.get('passms') === '1',
  });
} catch (e) {
  console.error(e);
  window.__labInfo = { error: String(e) }; window.__labReady = true; window.__bench = { done: true, error: String(e) };
  document.body.insertAdjacentHTML('beforeend', `<pre style="position:fixed;left:12px;top:12px;color:#f88;font:12px monospace">${String(e)}</pre>`);
  throw e;
}
if (P.get('dbg')) rr.view = +P.get('dbg');

// ---- scene inputs at time t
const params = () => { const [gx, gz] = LATTICE[state.lights]; return { gridX: gx, gridZ: gz }; };
const camera = new THREE.PerspectiveCamera(50, W / H, 0.05, 500);
function viewCamera(name, t) {
  const v = VIEWS[name];
  let pos = v.pos;
  if (v.orbit) {   // rotate about the target's vertical axis
    const a = (v.orbit * t * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), dx = pos[0] - v.target[0], dz = pos[2] - v.target[2];
    pos = [v.target[0] + dx * c + dz * s, pos[1], v.target[2] - dx * s + dz * c];
  }
  return { pos, target: v.target, fov: v.fov };
}
function draw(t) {
  const p = params();
  rr.setParams(p);
  rr.setTime(t);
  rr.setLights(model.lights(t, p));
  if (state.free) rr.setCamera(camera); else rr.setCamera(viewCamera(state.view, t));
  return rr.render();
}
const nextTask = () => new Promise((r) => setTimeout(r, 0));
async function whenReady() {
  rr.compile();
  while (!rr.ready) await new Promise((r) => setTimeout(r, 50));
}
// GPU ms of measured frames (timer queries arrive a few frames late)
const gpuSamples = [];
rr.onGpuFrame = (ms) => gpuSamples.push(ms);
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

if (shot) runShot().catch(fail);
else if (bench) runBench().catch(fail);
else runLive();

function fail(e) {
  console.error('manylights failed', e);
  window.__labInfo = { view: state.view, error: String(e) }; window.__labReady = true;
  window.__bench = { done: true, error: String(e) };
}

// ---------------------------------------------------------------- shot mode (stills, frame sequences)
const finishMs = [];
async function timed(t) {
  rr.sync();
  const a = performance.now();
  draw(t);
  rr.sync();
  const ms = performance.now() - a;
  finishMs.push(ms);
  await nextTask();
  return ms;
}
async function runShot() {
  await whenReady();
  const warm = Math.max(0, Math.round(+(P.get('warm') ?? 24)));
  const t = state.t;
  let frames = 0;
  if (rr.mode === 'reference') {
    const spp = Math.max(1, Math.round(+(P.get('spp') || 64)));
    for (let i = 0; i < spp; i++) { draw(t); frames++; if (i % 4 === 3) { rr.sync(); await nextTask(); } }
  } else {
    for (let i = 0; i <= warm; i++) { await timed(t - (warm - i) / 30); frames++; }
  }
  rr.sync();
  window.__manylights = { rr, async frame(tt) { return { t: tt, gpuMs: await timed(tt) }; } };
  // GPU ms per frame: submit-to-finish wall time (timer query results arrive too late for a frame-by-frame shot loop)
  const tail = finishMs.slice(Math.floor(finishMs.length / 2));
  window.__labInfo = { view: state.view, t, w: W, h: H, mode: rr.mode, quality: rr.quality, lights: rr.lightCount, frames, gpuMs: mean(tail) };
  window.__labReady = true;
}

// ---------------------------------------------------------------- bench mode
async function runBench() {
  const want = Math.max(1, Math.round(+(P.get('frames') || 300))), warm = Math.max(0, Math.round(+(P.get('warm') || 60)));
  window.__bench = { done: false, frames: 0 };
  await whenReady();
  const useQuery = rr.timerQueries;
  const ms = [];
  let n = 0, t0 = 0, drawn = 0;
  const start = performance.now();
  rr.onGpuFrame = (v, frame) => { if (useQuery && frame >= warm) ms.push(v); };
  await new Promise((done) => {
    const tick = () => {
      const t = n / 60;
      const a = performance.now();
      draw(t);
      if (!useQuery) { rr.sync(); if (n >= warm) ms.push(performance.now() - a); }
      if (n === warm) t0 = performance.now();
      if (n >= warm) drawn++;
      n++;
      window.__bench = { done: false, frames: ms.length };
      // unthrottled rAF can outrun the GPU: once frames queue up, wait for it so the timer results can arrive
      if (useQuery && n - warm - ms.length > 6) rr.sync();
      if (ms.length >= want || performance.now() - start > 600000) done(); else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  rr.sync();
  const wall = performance.now() - t0;
  const s = ms.slice(0, want).sort((x, y) => x - y);
  window.__bench = {
    done: true, frames: s.length, gpuMsMean: mean(s), gpuMsP95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))], gpuMsMin: s[0],
    fps: (Math.max(drawn - 1, 1) * 1000) / wall, timer: useQuery ? 'query' : 'finish',
    passMs: P.get('passms') === '1' ? { ...rr.passMs } : null, info: rr.info,
  };
}

// ---------------------------------------------------------------- live viewer
function runLive() {
  const FONT = 'font:10px ui-monospace,monospace;letter-spacing:.12em';
  const BTN = `${FONT};background:rgba(10,15,26,.7);color:#e9eef5;border:1px solid #2a3444;padding:5px 9px;cursor:pointer`;
  const ON = 'background:rgba(57,198,255,.18);border-color:#39c6ff;color:#fff';
  const el = (tag, css, text) => { const e = document.createElement(tag); e.style.cssText = css; if (text != null) e.textContent = text; return e; };
  const bar = el('div', 'position:fixed;left:12px;top:12px;display:flex;flex-wrap:wrap;gap:4px;max-width:calc(100% - 24px)');
  const hud = el('div', `position:fixed;left:12px;bottom:12px;${FONT};color:#9fb0c8;white-space:pre;line-height:1.6`);
  document.body.append(bar, hud);
  const groups = [];
  function group(label, items, get, set) {
    bar.append(el('span', `${FONT};color:#5d6b80;padding:5px 2px 5px 8px`, label));
    const btns = items.map(([name, value]) => {
      const b = el('button', BTN, name);
      b.onclick = () => { set(value); refresh(); };
      bar.append(b);
      return [b, value];
    });
    groups.push(() => { for (const [b, v] of btns) b.style.cssText = BTN + (get() === v ? ';' + ON : ''); });
  }
  const refresh = () => groups.forEach((g) => g());
  group('LIGHTING', [['RESTIR', 'restir'], ['PLAIN SAMPLING', 'plain'], ['REFERENCE', 'reference']], () => rr.mode, (m) => rr.setMode(m));
  group('QUALITY', RESTIR_QUALITIES.map((q) => [q.toUpperCase(), q]), () => rr.quality, (q) => rr.setQuality(q));
  group('LIGHTS', Object.keys(LATTICE).map((n) => [n, +n]), () => state.lights, (n) => { state.lights = n; });
  group('DENOISER', [['ON', 1], ['OFF', 0]], () => (rr.settings.denoise ? 1 : 0), (v) => rr.set({ denoise: v }));
  group('TAA', [['ON', 1], ['OFF', 0]], () => (rr.settings.taa ? 1 : 0), (v) => rr.set({ taa: v }));
  group('VIEW', Object.keys(VIEWS).filter((k) => !VIEWS[k].hidden).map((k) => [k.toUpperCase(), k]).concat([['FREE', '*']]),
    () => (state.free ? '*' : state.view), (v) => { if (v === '*') enterFree(); else { state.free = false; state.view = v; } });
  group('TIME', [['PLAY', true], ['PAUSE', false]], () => state.playing, (v) => { state.playing = v; });
  refresh();

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true; controls.dampingFactor = 0.12; controls.enabled = false;
  function enterFree() {
    const c = viewCamera(state.view, state.t);
    camera.position.set(...c.pos); camera.fov = c.fov; camera.updateProjectionMatrix();
    controls.target.set(...c.target); controls.enabled = true; controls.update();
    state.free = true;
  }
  canvas.addEventListener('pointerdown', () => { if (!state.free) { enterFree(); refresh(); } });
  addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if (k === 'm') rr.setMode(RESTIR_MODES[(RESTIR_MODES.indexOf(rr.mode) + 1) % RESTIR_MODES.length]);
    else if (k === 'd') rr.set({ denoise: rr.settings.denoise ? 0 : 1 });
    else if (k === 't') rr.set({ taa: rr.settings.taa ? 0 : 1 });
    else if (k === ' ') state.playing = !state.playing;
    else if (k === 'f') { if (state.free) state.free = false; else enterFree(); }
    else if (k >= '1' && k <= '4') { state.free = false; state.view = Object.keys(VIEWS)[+k - 1]; }
    else return;
    controls.enabled = state.free;
    refresh();
  });
  addEventListener('resize', () => {
    canvas.style.width = innerWidth + 'px'; canvas.style.height = innerHeight + 'px';
    rr.resize(Math.round(innerWidth * dpr), Math.round(innerHeight * dpr));
    camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
  });
  let last = performance.now(), fps = 0, gpu = null;
  rr.onGpuFrame = (ms) => { gpu = gpu == null ? ms : gpu + (ms - gpu) * 0.1; };
  window.__manylights = { rr, state };
  const tick = (now) => {
    requestAnimationFrame(tick);
    const dt = Math.min(0.1, (now - last) / 1000); last = now;
    // the reference accumulates: it needs a frozen scene
    if (state.playing && rr.mode !== 'reference') state.t += dt;
    if (state.free) controls.update();
    const drew = draw(state.t);
    if (dt > 0) fps += (1 / dt - fps) * 0.05;
    const i = rr.info, s = i.settings;
    hud.textContent = !drew ? 'compiling shaders…'
      : `${i.lights} lights · ${i.mode === 'restir' ? `ReSTIR (${s.candidates} candidates, ${s.spatialSamples} neighbours, ${s.bias}, ${s.shadows} shadows)` : i.mode === 'plain' ? `plain light sampling (${s.plainSamples} rays / px)` : `reference (${i.accumulated * s.refSamples} rays / px)`}\n`
      + `${i.quality} · ${i.internal.w}x${i.internal.h} · denoiser ${s.denoise && i.mode !== 'reference' ? 'on' : 'off'} · ${fps.toFixed(0)} fps · GPU ${gpu == null ? '-' : gpu.toFixed(1) + ' ms'} · ${i.gpu}`;
  };
  requestAnimationFrame(tick);
}
