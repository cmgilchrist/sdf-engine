// STEP-SDF viewer shell: model picker, camera/controls, axes, picking, stats. Rendering is entirely
// StepSdfScene (engine/stepsdf, fullscreen raymarch, see docs/API.md) — no three.js meshes or helpers.
// Data: library root from ?lib=<url> (default /library/ on the viewer server) or a folder the user
// picks ("Folder…"); nothing is bundled with the viewer.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const params = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
let StepSdfScene, filesLibrary, fetchIndex;
try {
  ({ StepSdfScene, filesLibrary, fetchIndex } = await import('../../../engine/stepsdf/index.js'));
} catch (e) {
  $('error').hidden = false;
  $('errorMsg').textContent = `Renderer module failed to load: ${e && e.message ? e.message : e}`;
  throw e;
}
const canvas = $('view');

// ---- renderer / camera / controls ----------------------------------------------------------------
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance', preserveDrawingBuffer: false });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight, false);

const camera = new THREE.PerspectiveCamera(30, window.innerWidth / window.innerHeight, 1, 1e5);
camera.position.set(-1500, 1000, 1800);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.09;
controls.screenSpacePanning = true;
controls.zoomToCursor = true;
controls.rotateSpeed = 0.8;
controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };

let scene = null;
window.viewer = { scene, camera, renderer, controls, StepSdfScene };

function onResize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  scene && scene.resetAccumulation();
}
window.addEventListener('resize', onResize);

// ---- formatting helpers ------------------------------------------------------------------------------
const fmt = (v, unit) => {
  const a = Math.abs(v), d = unit === 'deg' ? (a < 100 ? 1 : 0) : a < 10 ? 2 : a < 1000 ? 1 : 0;
  return v.toFixed(d);
};
const fmtMm = (v) => (v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : Math.round(v).toString());
const unitSym = (u) => (u === 'deg' ? '°' : u || '');
function colorCss(c) {
  if (c == null) return 'transparent';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return `rgb(${c.slice(0, 3).map((x) => Math.round((x > 1 ? x / 255 : x) * 255)).join(',')})`;
  if (c.isColor) return '#' + c.getHexString();
  return 'transparent';
}

// ---- model list / loading ------------------------------------------------------------------------------
let library = [];
let loadSeq = 0;
let currentModel = null;
const libRoot = (params.get('lib') || '/library/').replace(/\/?$/, '/');
let picked = null; // {entries: Map(id -> source)} when the user opened a local folder

const fetchLibrary = () => fetchIndex(libRoot);
const sourceFor = (id) => (picked ? picked.entries.get(id) : `${libRoot}${encodeURIComponent(id)}/`);

function fillPicker(selectedId) {
  const sel = $('model');
  sel.innerHTML = '';
  const ids = library.map((e) => e.id);
  if (selectedId && !ids.includes(selectedId)) library = [...library, { id: selectedId, displayName: selectedId }];
  if (!library.length) {
    const o = document.createElement('option'); o.textContent = 'no models'; o.disabled = true; sel.append(o); return;
  }
  for (const e of library) {
    const o = document.createElement('option');
    o.value = e.id;
    o.textContent = e.id + (e.displayName && e.displayName !== e.id ? ` — ${e.displayName}` : '');
    sel.append(o);
  }
  if (selectedId) sel.value = selectedId;
}

function showLoading(on, frac = 0, label = 'Loading') {
  $('loading').hidden = !on;
  $('loadingLabel').textContent = label;
  $('progress').style.width = `${Math.round(Math.max(0, Math.min(1, frac)) * 100)}%`;
}
function showError(msg) { $('error').hidden = !msg; $('errorMsg').textContent = msg || ''; }

let showEnclosure = params.get('enclosure') === '1';
async function loadModel(id, { push = false } = {}) {
  const seq = ++loadSeq;
  currentModel = id;
  if (push && !picked) { // local-folder entries are not addressable by URL
    const p = new URLSearchParams(location.search); p.set('model', id);
    history.pushState({ model: id }, '', `${location.pathname}?${p}`);
  }
  $('model').value = id;
  stopAnimation();
  hidePick();
  showError(null);
  if (scene) { scene.dispose(); scene = null; window.viewer.scene = null; }
  buildAxes([]);
  $('title').textContent = '';
  document.title = `${id} · STEP·SDF Viewer`;
  showLoading(true, 0, `Loading ${id}`);
  const url = sourceFor(id);
  let s;
  try {
    s = await StepSdfScene.load(url, { cutaway: !showEnclosure, onProgress: (f) => seq === loadSeq && showLoading(true, f, `Loading ${id}`) });
  } catch (e) {
    if (seq !== loadSeq) return;
    showLoading(false);
    let missing = false;
    try { missing = !(await (typeof url === 'function' ? url('manifest.json') : fetch(url + 'manifest.json', { method: 'HEAD', cache: 'no-store' }))).ok; } catch {}
    showError(missing ? `${id}: no manifest.json in the library — run the converter or pick another folder` : `Failed to load ${id}: ${e && e.message ? e.message : e}`);
    console.error(e);
    return;
  }
  if (seq !== loadSeq) { s.dispose(); return; }
  scene = s;
  window.viewer.scene = s;
  scene.attach(renderer, camera);
  scene.setQuality($('quality').value);
  scene.setAdaptive($('adaptive').checked);
  $('title').textContent = scene.manifest?.displayName || '';
  document.title = `${scene.manifest?.displayName || id} · STEP·SDF Viewer`;
  buildAxes(scene.axes || []);
  applyView('iso-front-left', false);
  showLoading(false);
  updateStats(true);
}

$('model').addEventListener('change', (e) => loadModel(e.target.value, { push: true }));
window.addEventListener('popstate', () => {
  const id = new URLSearchParams(location.search).get('model');
  if (id && id !== currentModel) loadModel(id);
});

// ---- views ---------------------------------------------------------------------------------------------
let tween = null;
function applyView(name, animate = true) {
  if (!scene) return;
  const p = scene.viewPreset(name, camera.aspect, camera.fov);
  const target = p.target.clone();
  let position = p.position.clone();
  // OrbitControls keeps camera.up = +Y; for presets with another up (e.g. top) nudge the eye so the
  // resulting orientation matches the preset's screen-up instead of a degenerate lookAt.
  if (p.up && Math.abs(p.up.y) < 0.99) position.addScaledVector(p.up, -position.distanceTo(target) * 1e-3);
  setView(position, target, p.fov, animate);
  setActiveView(name);
}
function fitView() {
  if (!scene) return;
  const p = scene.viewPreset('iso-front-left', camera.aspect, camera.fov);
  const dist = p.position.distanceTo(p.target);
  const dir = camera.position.clone().sub(controls.target).normalize();
  setView(p.target.clone().addScaledVector(dir, dist), p.target.clone(), p.fov, true);
  setActiveView('fit');
}
function setView(position, target, fov, animate) {
  if (fov && fov !== camera.fov) { camera.fov = fov; camera.updateProjectionMatrix(); }
  if (!animate) {
    tween = null;
    camera.position.copy(position); controls.target.copy(target); controls.update();
    return;
  }
  tween = { t0: performance.now(), dur: 450, p0: camera.position.clone(), t0v: controls.target.clone(), p1: position, t1: target };
}
function stepTween(now) {
  if (!tween) return;
  const k = Math.min(1, (now - tween.t0) / tween.dur), e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
  // interpolate around the target in spherical-ish fashion: lerp target, lerp offset direction + length
  const tgt = tween.t0v.clone().lerp(tween.t1, e);
  const o0 = tween.p0.clone().sub(tween.t0v), o1 = tween.p1.clone().sub(tween.t1);
  const len = THREE.MathUtils.lerp(o0.length(), o1.length(), e);
  const dir = o0.normalize().lerp(o1.normalize(), e);
  if (dir.lengthSq() < 1e-8) dir.copy(o1);
  camera.position.copy(tgt).addScaledVector(dir.normalize(), len);
  controls.target.copy(tgt);
  if (k >= 1) tween = null;
}
function setActiveView(name) {
  for (const b of $('views').querySelectorAll('button')) b.classList.toggle('active', b.dataset.view === name);
}
controls.addEventListener('start', () => { tween = null; setActiveView(null); });
$('views').addEventListener('click', (e) => {
  const v = e.target.closest('button')?.dataset.view;
  if (!v) return;
  v === 'fit' ? fitView() : applyView(v);
});

// ---- axes ----------------------------------------------------------------------------------------------
let axisUI = []; // {axis, range, num}
const HOME_SVG = '<svg viewBox="0 0 16 16"><path d="M2.5 8 8 3l5.5 5M4.5 6.5V13h7V6.5"/></svg>';

function buildAxes(axes) {
  const box = $('axes');
  box.innerHTML = '';
  axisUI = [];
  $('axesPanel').hidden = !axes.length;
  axes.forEach((a) => {
    const el = document.createElement('div');
    el.className = 'axis';
    const step = a.unit === 'deg' ? 0.1 : Math.max(0.01, +((a.max - a.min) / 2000).toPrecision(1));
    el.innerHTML = `
      <div class="top">
        <span class="name" title="${esc(a.name)}">${esc(a.label || a.name)}</span>
        <span class="type">${a.type === 'rotary' ? 'rot' : 'lin'}</span>
        <input type="number" step="${step}" min="${a.min}" max="${a.max}">
        <span class="unit">${unitSym(a.unit)}</span>
        <button class="home" title="Home (${fmt(a.home, a.unit)}${unitSym(a.unit)})">${HOME_SVG}</button>
      </div>
      <input type="range" min="${a.min}" max="${a.max}" step="${step}">
      <div class="range"><span>${fmt(a.min, a.unit)}</span><span>${fmt(a.max, a.unit)}</span></div>`;
    const range = el.querySelector('input[type=range]'), num = el.querySelector('input[type=number]');
    const ui = { axis: a, range, num };
    const set = (v) => { if (!scene) return; scene.setAxis(a.name, +v); syncAxis(ui); };
    range.addEventListener('input', () => { stopAnimation(); set(range.value); });
    num.addEventListener('change', () => { stopAnimation(); set(num.value); });
    el.querySelector('.home').addEventListener('click', () => { stopAnimation(); set(a.home); });
    box.append(el);
    axisUI.push(ui);
    syncAxis(ui);
  });
}
function syncAxis(ui) {
  const a = ui.axis, v = scene ? scene.getAxis(a.name) : a.value;
  ui.range.value = v;
  ui.range.style.setProperty('--p', `${((v - a.min) / (a.max - a.min || 1)) * 100}%`);
  if (document.activeElement !== ui.num) ui.num.value = fmt(v, a.unit);
}
$('homeAll').addEventListener('click', () => {
  stopAnimation();
  for (const ui of axisUI) { scene && scene.setAxis(ui.axis.name, ui.axis.home); syncAxis(ui); }
});
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]); }

// auto demo (src/demo.js via scene.demo(): rotary indexing + spin, machine-axis sequence, generic sweep);
// loops; joint limits are enforced by scene.setAxis (clamp / continuous wrap)
let anim = null;
function startAnimation() {
  if (!scene || !axisUI.length) return;
  anim = { demo: scene.demo(), t0: performance.now() / 1000 };
  $('animate').classList.add('on');
  $('animate').title = `Auto demo: ${anim.demo.name}`;
}
function stopAnimation() { anim = null; $('animate').classList.remove('on'); }
function stepAnimation(now) {
  if (!anim || !scene) return;
  const d = anim.demo, t = (now / 1000 - anim.t0) % (d.duration + 0.8);
  scene.setAxes(d.at(Math.min(t, d.duration)));
  for (const ui of axisUI) syncAxis(ui);
}
const toggleAnimation = () => (anim ? stopAnimation() : startAnimation());
$('animate').addEventListener('click', toggleAnimation);

// ---- picking -------------------------------------------------------------------------------------------
let pickedPoint = null;
let down = null;
const toNdc = (e) => {
  const r = canvas.getBoundingClientRect();
  return [((e.clientX - r.left) / r.width) * 2 - 1, -(((e.clientY - r.top) / r.height) * 2 - 1)];
};
canvas.addEventListener('pointerdown', (e) => { down = e.isPrimary ? { x: e.clientX, y: e.clientY, b: e.button } : null; });
canvas.addEventListener('pointerup', (e) => {
  if (!down || !e.isPrimary || down.b !== 0) return;
  const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
  down = null;
  if (moved >= 4 || !scene) return;
  const hit = scene.pick(...toNdc(e));
  hit ? showPick(hit) : hidePick();
});
canvas.addEventListener('dblclick', (e) => {
  if (!scene) return;
  const hit = scene.pick(...toNdc(e));
  if (!hit || !hit.point) return;
  const off = camera.position.clone().sub(controls.target);
  const tgt = new THREE.Vector3().copy(hit.point);
  setView(tgt.clone().add(off), tgt, camera.fov, true);
});

function showPick(h) {
  $('pick').hidden = false;
  $('pickName').textContent = h.name || `instance ${h.instanceId}`;
  $('pickPath').textContent = h.path ? `\u200E${h.path}\u200E` : ''; // LRM keeps slashes in place under rtl ellipsis
  $('pickPath').title = h.path || '';
  $('pickGroup').textContent = h.groupName ?? '—';
  const m = h.material || {};
  $('pickMat').textContent = m.name || '—';
  $('pickSwatch').style.background = colorCss(m.baseColor);
  const kind = (h.shapeKind || '').toLowerCase();
  $('pickKind').textContent = kind ? kind.toUpperCase() : '';
  $('pickKind').className = `badge ${kind}`;
  $('pickDims').textContent = Array.isArray(h.dims) ? `${h.dims.map(fmtMm).join(' × ')} mm` : '—';
  pickedPoint = h.point ? new THREE.Vector3().copy(h.point) : null;
}
function hidePick() { $('pick').hidden = true; pickedPoint = null; $('marker').hidden = true; }
const _v = new THREE.Vector3();
function updateMarker() {
  const mk = $('marker');
  if (!pickedPoint) { mk.hidden = true; return; }
  _v.copy(pickedPoint).project(camera);
  if (_v.z > 1 || _v.z < -1) { mk.hidden = true; return; }
  mk.hidden = false;
  mk.style.left = `${((_v.x + 1) / 2) * window.innerWidth}px`;
  mk.style.top = `${((1 - _v.y) / 2) * window.innerHeight}px`;
}

// ---- quality / stats -----------------------------------------------------------------------------------
$('quality').addEventListener('change', (e) => scene && scene.setQuality(e.target.value));
$('adaptive').addEventListener('change', (e) => scene && scene.setAdaptive(e.target.checked));

let fpsEma = 0, lastT = 0, lastStats = 0, lastInfo = null;
function updateStats(force = false) {
  const now = performance.now();
  if (!force && now - lastStats < 250) return;
  lastStats = now;
  if (lastInfo) {
    $('accum').textContent = `${lastInfo.samples}/${lastInfo.maxSamples}`;
    $('scale').textContent = (lastInfo.scale ?? 1).toFixed(2);
  }
  $('fps').textContent = fpsEma ? fpsEma.toFixed(fpsEma < 10 ? 1 : 0) : '–';
  const st = scene && scene.stats;
  $('stats').textContent = st
    ? `${st.instances ?? '?'} inst · ${st.shapes ?? '?'} shapes · ${st.prims ?? '?'} prims · ${st.bricks ?? '?'} bricks${st.frameMs ? ` · ${st.frameMs.toFixed(1)} ms` : ''}`
    : '';
}

// ---- screenshot ----------------------------------------------------------------------------------------
function screenshot() {
  if (!scene) return;
  scene.render(); // read back in the same task (preserveDrawingBuffer:false)
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  canvas.toBlob((blob) => {
    if (!blob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${currentModel || 'model'}-${ts}.png`;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }, 'image/png');
}
$('shot').addEventListener('click', screenshot);
const toggleUI = () => document.body.classList.toggle('ui-hidden');
$('hide').addEventListener('click', toggleUI);

// ---- keyboard ------------------------------------------------------------------------------------------
const VIEW_KEYS = { 1: 'iso-front-left', 2: 'front', 3: 'side', 4: 'top', 5: 'detail' };
window.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = e.target && e.target.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  const k = e.key.toLowerCase();
  if (k === 'f') fitView();
  else if (VIEW_KEYS[k]) applyView(VIEW_KEYS[k]);
  else if (k === 'a') toggleAnimation();
  else if (k === 's') screenshot();
  else if (k === 'h') toggleUI();
  else if (k === 'escape') hidePick();
  else return;
  e.preventDefault();
});

// ---- render loop ---------------------------------------------------------------------------------------
function frame(now) {
  requestAnimationFrame(frame);
  if (lastT) {
    const dt = Math.min(1000, now - lastT);
    fpsEma = fpsEma ? fpsEma + (1000 / dt - fpsEma) * 0.08 : 1000 / dt;
  }
  lastT = now;
  stepTween(now);
  stepAnimation(now);
  controls.update();
  if (scene) {
    lastInfo = scene.render();
    updateMarker();
  }
  updateStats();
}

// ---- boot ----------------------------------------------------------------------------------------------
library = await fetchLibrary();
let initial = params.get('model');
if (!initial) {
  initial = (library.find((e) => e.id === 'arm') || library[0] || {}).id || null;
  if (initial) { params.set('model', initial); history.replaceState({ model: initial }, '', `${location.pathname}?${params}`); }
}
fillPicker(initial);
requestAnimationFrame(frame);
if (initial) loadModel(initial);
else showError('No library entries — open a library folder (Folder…), pass ?lib=<url>, or run the converter (python3 pipeline/step2sdf.py …)');

// "Folder…": pick a library folder (subfolders with manifest.json) or a single entry folder on disk.
// Files are read locally (blob responses); nothing is uploaded.
$('folderInput').addEventListener('change', (e) => {
  const files = [...(e.target.files || [])];
  if (!files.length) return;
  const lib = filesLibrary(files);
  const rootName = (files[0].webkitRelativePath || '').split('/')[0] || 'folder';
  picked = { entries: new Map(lib.ids.map((id) => [id || rootName, lib.entry(id)])) };
  library = [...picked.entries.keys()].map((id) => ({ id, displayName: id }));
  if (!library.length) { showError('The picked folder has no manifest.json (neither itself nor its subfolders)'); return; }
  fillPicker(library[0].id);
  loadModel(library[0].id);
  e.target.value = '';
});
$('openFolder').addEventListener('click', () => $('folderInput').click());

// Enclosure toggle (models with manifest.cutaway): reloads the scene with/without the enclosure panels.
{
  const b = document.getElementById('enclosure');
  const sync = () => { if (!b) return; b.classList.toggle('on', showEnclosure); b.hidden = !(window.viewer?.scene?.manifest?.cutaway?.length); };
  const toggle = () => { showEnclosure = !showEnclosure; sync(); if (currentModel) loadModel(currentModel); };
  if (b) b.addEventListener('click', toggle);
  window.addEventListener('keydown', (e) => { if (e.key.toLowerCase() === 'e' && !e.ctrlKey && !e.metaKey && !(e.target instanceof HTMLInputElement)) toggle(); });
  setInterval(sync, 1000);
}
