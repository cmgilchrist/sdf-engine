// Splat demo. The SDF sculptures are raymarched (createSceneRenderer with depthExport). The room is a
// gaussian cloud drawn as screen-space quads and depth-composited afterwards, in the same frame, so the
// display pass never stays on screen. ?splats=0 leaves the engine's own display (SDF only).
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createSceneRenderer } from '../../render/renderer.js';
import { quat } from '../../scene/quat.js';
import {
  createSplatCompositor, syntheticRoom, fitCount, makeTransform, fitGround,
  loadGaussian, parseGaussian, splatPreset,
} from '../../splats/index.js';
import model, { sphereCenter } from './scene.implicit.js';
import { VIEWS, placeView } from './views.js';

const P = new URLSearchParams(location.search);
const num = (k, d) => { const v = P.get(k); return v == null || v === '' ? d : +v; };
const shotName = P.get('shot');
const bench = P.get('bench') === '1';
const clean = P.get('clean') === '1' || bench || !!shotName;
const splatsOn = P.get('splats') !== '0';
const qRaw = (P.get('quality') || P.get('q') || 'high').toLowerCase();
const quality = qRaw === 'low' ? 'draft' : (qRaw === 'draft' || qRaw === 'ultra' || qRaw === 'high') ? qRaw : 'high';
// cam=px,py,pz,tx,ty,tz[,fov] adds a 'custom' view (a capture rarely wants the room's cameras).
const camParam = (P.get('cam') || '').split(',').map(Number);
if (camParam.length >= 6 && camParam.every(Number.isFinite)) {
  VIEWS.custom = { pos: camParam.slice(0, 3), target: camParam.slice(3, 6), fov: camParam[6] || 42 };
  VIEWS.customOrbit = { ...VIEWS.custom, orbit: 12 };
}
const viewName = P.get('view') || (bench ? 'orbit' : (shotName && VIEWS[shotName] ? shotName : (VIEWS.custom ? 'custom' : 'room')));
const bobAmp = num('bob', 0.035);

const preset = splatPreset(quality, {
  ...(P.get('count') ? { maxSplats: Math.max(1, num('count', 1)) } : {}),
});
const sortParam = P.get('sort');
const sortMode = sortParam === 'gpu' || sortParam === 'sync' || sortParam === 'worker' ? sortParam : preset.sort;

const renderer = new THREE.WebGLRenderer({
  antialias: false, alpha: false, depth: false, stencil: false,
  preserveDrawingBuffer: true, powerPreference: 'high-performance',
});
const dpr = Math.max(0.25, num('dpr', (shotName || bench) ? 1 : (devicePixelRatio || 1)) || 1);
renderer.setPixelRatio(dpr);
renderer.domElement.style.display = 'block';
renderer.domElement.style.touchAction = 'none';
document.body.appendChild(renderer.domElement);

const W = Math.round(num('w', innerWidth));
const H = Math.round(num('h', innerHeight));
const sr = createSceneRenderer(THREE, renderer, model, {
  quality, depthExport: true,
  ...(P.get('taa') != null ? { taa: P.get('taa') !== '0' } : {}),
  ...(shotName ? { maxSamples: Math.max(1, num('spp', 1)) } : {}),
});
sr.resize(W, H);
if (sr.quality !== quality) sr.setQuality(quality);
const livePin = shotName ? null : preset.sdfScale;
if (livePin != null) sr.pinScale = livePin;

const camera = new THREE.PerspectiveCamera(42, W / Math.max(1, H), 0.05, 200);
const controls = shotName ? null : new OrbitControls(camera, renderer.domElement);
if (controls) {
  controls.enableDamping = true;
  controls.dampingFactor = 0.12;
  controls.target.set(0, 0.62, 0);
}

const comp = createSplatCompositor(THREE, renderer, { preset: quality, sort: sortMode });
comp.setPreset(preset);
comp.setSort(sortMode);

let transform = makeTransform({
  scale: num('scale', 1),
  rotation: quat.fromYawPitchRoll(num('yaw', 0) * Math.PI / 180, num('pitch', 0) * Math.PI / 180, num('roll', 0) * Math.PI / 180),
  translation: [num('tx', 0), num('ty', 0), num('tz', 0)],
  frame: P.get('frame') === 'y-down' ? 'y-down' : 'y-up',
});
let cloud = null;
let time = num('t', 0);
let playing = !shotName;
let seen = false;
let shotting = false;
const benchRec = [];

function applyTransform() { comp.setTransform(transform); }

function useCloud(next, label) {
  const fitted = fitCount(next, preset.maxSplats);
  cloud = fitted;
  cloud.label = label || next.source || 'cloud';
  comp.setCloud(cloud);
  seen = false;
}

function alignFromUrl() { applyTransform(); }

async function loadUrl(url) {
  const next = await loadGaussian(url);
  useCloud(next, url.split('/').pop());
  if (P.get('ground') === '1') doFitGround();
}

function doFitGround() {
  if (!cloud) return;
  const g = fitGround(cloud, transform, { targetY: 0 });
  transform = makeTransform({
    scale: transform.scale,
    rotation: transform.rotation,
    translation: g.translation,
    frame: transform.frame,
  });
  applyTransform();
}

useCloud(syntheticRoom(preset.maxSplats, 1), 'synthetic room');
alignFromUrl();

function place(name, t) {
  const v = placeView(VIEWS[name] || VIEWS.room, t);
  camera.position.set(v.pos[0], v.pos[1], v.pos[2]);
  camera.fov = v.fov;
  camera.aspect = W / Math.max(1, H);
  camera.updateProjectionMatrix();
  const tgt = controls ? controls.target : new THREE.Vector3();
  tgt.set(v.target[0], v.target[1], v.target[2]);
  camera.lookAt(tgt);
  controls?.update();
}
place(viewName, time);

function probe() {
  camera.updateMatrixWorld(true);
  const c = sphereCenter(time, bobAmp);
  const v = new THREE.Vector3(c[0], c[1], c[2]).project(camera);
  const w = renderer.domElement.width, h = renderer.domElement.height;
  return {
    sphere: [(v.x * 0.5 + 0.5) * w, (1 - (v.y * 0.5 + 0.5)) * h],
    backdrop: [w * 0.5, h * 0.08],
    buffer: [w, h],
    sphereWorld: c,
  };
}

function publish() {
  const st = comp.stats;
  window.__labInfo = {
    view: viewName, t: time, quality, preset: preset.name,
    count: cloud?.count ?? 0, drawn: st.drawn, sort: st.sortMode, sortMs: st.sortMs,
    floatBlend: st.floatBlend, shDegree: st.shDegree,
    splats: splatsOn, label: cloud?.label || '', probe: probe(), check: window.__splatCheck || null,
  };
  window.__labReady = seen || !splatsOn;
}

function readback() {
  const gl = renderer.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const pixels = new Uint8Array(w * h * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  return { w, h, pixels };
}

let benchSeq = 0;
function pushBench(ms) {
  benchRec.push({ t: performance.now(), ms });
  const use = benchRec.slice(20);
  if (use.length < 2) {
    window.__bench = { frames: 0, gpuMsMean: 0, gpuMsP95: 0, fps: 0 };
    return;
  }
  const mean = use.reduce((s, r) => s + r.ms, 0) / use.length;
  const sorted = use.map((r) => r.ms).sort((a, b) => a - b);
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  const span = use[use.length - 1].t - use[0].t;
  window.__bench = {
    frames: use.length,
    gpuMsMean: mean,
    gpuMsP95: p95,
    fps: span > 0 ? ((use.length - 1) * 1000) / span : 0,
  };
}

async function shot(opt = {}) {
  shotting = true;
  try {
    const name = opt.view || viewName;
    time = opt.t != null ? +opt.t : time;
    place(name, time);
    sr.setParams({ bob: bobAmp });
    sr.setTime(time);
    sr.setCamera(camera);
    if (splatsOn) comp.sortSync(camera);
    const seed = Math.round(time * 1000);
    await sr.renderShot({
      spp: Math.max(1, opt.spp != null ? +opt.spp : num('spp', 8)),
      moving: !!opt.moving,
      scale: 1,
      seed,
    });
    if (splatsOn) {
      const exp = sr.depthExport();
      comp.composite(exp, camera, { exposure: exp?.exposure, vignette: 0.22, grainSeed: seed });
      // Numbers a headless run can assert on: see selfCheck in splats/composite.js.
      if (opt.check !== false) window.__splatCheck = comp.selfCheck(camera);
    }
    seen = true;
    publish();
    window.__labReady = true;
  } finally {
    shotting = false;
  }
}

window.__splat = { shot, readback, check: () => (window.__splatCheck = comp.selfCheck(camera)), compositor: comp, get cloud() { return cloud; }, get preset() { return preset; } };
window.__bench = { frames: 0, gpuMsMean: 0, gpuMsP95: 0, fps: 0 };

const hud = document.getElementById('hud');
const drop = document.getElementById('drop');
if (clean) hud.style.display = 'none';

function hudHTML() {
  const st = comp.stats;
  const b = window.__bench;
  return `<div>${cloud?.label || ''} · ${st.count} splats · drawn ${st.drawn} · ${st.sortMode} ${st.sortMs ? st.sortMs.toFixed(1) + ' ms' : ''}</div>
    <div>${quality} · sdf gpu ${sr.gpuMs == null ? '…' : sr.gpuMs.toFixed(2) + ' ms'} · splat gpu ${comp.gpuMs == null ? '…' : comp.gpuMs.toFixed(2) + ' ms'}${bench && b.frames ? ` · bench ${b.gpuMsMean.toFixed(2)} ms` : ''}</div>
    <div class="row">
      <select id="q">${['draft', 'high', 'ultra'].map((k) => `<option ${k === quality ? 'selected' : ''}>${k}</option>`).join('')}</select>
      <select id="sort">${['worker', 'sync', 'gpu'].map((k) => `<option ${k === sortMode ? 'selected' : ''}>${k}</option>`).join('')}</select>
      <button id="ground" type="button">Fit ground</button>
      <button id="file" type="button">Open file</button>
    </div>
    <div class="row">scale <input id="scale" type="number" step="0.05" value="${transform.scale[0]}"> frame
      <select id="frame"><option ${transform.frame === 'y-up' ? 'selected' : ''}>y-up</option><option ${transform.frame === 'y-down' ? 'selected' : ''}>y-down</option></select>
    </div>`;
}

function bindHud() {
  if (clean) return;
  hud.innerHTML = hudHTML();
  hud.querySelector('#ground').onclick = () => { doFitGround(); bindHud(); };
  hud.querySelector('#file').onclick = () => pick.click();
  hud.querySelector('#q').onchange = (e) => { location.search = setParam('quality', e.target.value); };
  hud.querySelector('#sort').onchange = (e) => { comp.setSort(e.target.value); bindHud(); };
  hud.querySelector('#scale').onchange = (e) => {
    const s = +e.target.value || 1;
    transform = makeTransform({ scale: s, rotation: transform.rotation, translation: transform.translation, frame: transform.frame });
    applyTransform();
  };
  hud.querySelector('#frame').onchange = (e) => {
    transform = makeTransform({ scale: transform.scale[0], rotation: transform.rotation, translation: transform.translation, frame: e.target.value });
    applyTransform();
  };
}
function setParam(k, v) {
  const n = new URLSearchParams(location.search);
  n.set(k, v);
  return n.toString();
}
bindHud();

const pick = document.createElement('input');
pick.type = 'file';
pick.accept = '.ply,.splat';
pick.style.display = 'none';
document.body.appendChild(pick);
pick.onchange = async () => {
  const f = pick.files && pick.files[0];
  if (!f) return;
  useCloud(parseGaussian(await f.arrayBuffer(), f.name), f.name);
  bindHud();
};

window.addEventListener('dragover', (e) => { e.preventDefault(); if (!clean) drop.style.display = 'flex'; });
window.addEventListener('dragleave', () => { drop.style.display = 'none'; });
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  drop.style.display = 'none';
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (!f) return;
  useCloud(parseGaussian(await f.arrayBuffer(), f.name), f.name);
  bindHud();
});

let last = performance.now();
function frame(now) {
  requestAnimationFrame(frame);
  // live=0 (render.mjs): one frame to come up, then only __splat.shot() draws.
  if (shotting || (P.get('live') === '0' && seen)) return;
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  // Bench steps a fixed 1/60 so the orbit keeps moving even when rAF runs faster than the camera epsilon.
  if (bench) time += 1 / 60;
  else if (playing) time += dt;
  if (bench || viewName === 'orbit') place('orbit', time);
  else controls?.update();
  sr.setParams({ bob: bobAmp });
  sr.setTime(time);
  sr.setCamera(camera);
  const t0 = performance.now();
  const drew = sr.render();
  let composited = false;
  if (splatsOn) {
    comp.poll();
    const exp = sr.depthExport();
    if (exp && (drew || comp.needsRedraw || !seen)) {
      comp.composite(exp, camera, { exposure: exp.exposure, vignette: 0.22, grainSeed: (time * 60) % 4096 });
      composited = true;
      seen = true;
    }
  } else if (drew) seen = true;
  if (bench && (drew || composited)) {
    const seq = splatsOn ? comp.gpuSeq : 0;
    const splatMs = splatsOn ? comp.gpuMs : 0;
    const sdf = sr.gpuMs;
    // A new disjoint-timer result is the GPU time. Idle rAFs are not samples. If the query
    // does not advance (some software GL implementations), time this frame submit-to-done.
    let ms;
    if (seq > benchSeq && splatMs != null && sdf != null) {
      benchSeq = seq;
      ms = splatMs + sdf + (sr.taaMs || 0);
    } else {
      sr.sync();
      ms = performance.now() - t0;
    }
    pushBench(ms);
  }
  publish();
  if (!clean && ((now | 0) % 8 === 0)) {
    const line = hud.firstChild;
    if (line) line.textContent = `${cloud?.label || ''} · ${comp.stats.count} splats · drawn ${comp.stats.drawn} · ${comp.stats.sortMode} ${comp.stats.sortMs ? comp.stats.sortMs.toFixed(1) + ' ms' : ''}`;
  }
}

if (!shotName && !P.get('w')) {
  window.addEventListener('resize', () => {
    const w = innerWidth, h = innerHeight;
    sr.resize(w, h);
    camera.aspect = w / Math.max(1, h);
    camera.updateProjectionMatrix();
  });
}

async function boot() {
  if (P.get('splat')) {
    try { await loadUrl(P.get('splat')); }
    catch (e) { console.error(e); window.__splatError = String(e && e.message || e); }
  }
  if (shotName) {
    try { await shot({ view: VIEWS[shotName] ? shotName : viewName, t: time, spp: num('spp', 1), moving: P.get('moving') === '1' }); }
    catch (e) { console.error(e); window.__splatError = String(e && e.stack || e); window.__labReady = true; }
  } else {
    requestAnimationFrame(frame);
  }
}
boot();
