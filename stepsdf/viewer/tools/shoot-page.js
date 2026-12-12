// Headless preview page logic (see shoot.html). Exposes window.shoot for tools/shoot.mjs:
//   shoot.ready                 Promise -> info(); rejects on load failure
//   shoot.info()                {model, axes, bounds, stats, manifest, renderer, quality, w, h}
//   shoot.preset(name)          resolved scene.viewPreset(name, w/h, fov) as plain arrays
//   shoot.setView(name | {position, target, up, fov})  -> resolved view (plain arrays)
//   shoot.setAxes({name: value, ...})                  -> {name: clampedValue}
//   shoot.renderSamples(n)      accumulate n samples from scratch -> {ms, msPerSample, samples}
//   shoot.capture()             canvas.toDataURL('image/png')
// Errors: window.shootError (string) + console.error.
import * as THREE from 'three';

const q = new URLSearchParams(location.search);
const W = Math.max(16, parseInt(q.get('w') || '1600', 10));
const H = Math.max(16, parseInt(q.get('h') || '1000', 10));
const model = q.get('model') || 'arm';
const quality = q.get('quality') || 'high';

window.shootError = null;
function fail(e) {
  const msg = String((e && (e.stack || e.message)) || e);
  if (!window.shootError) window.shootError = msg;
  console.error('[shoot] ' + msg);
}
window.addEventListener('error', (ev) => fail(ev.error || ev.message));
window.addEventListener('unhandledrejection', (ev) => fail(ev.reason));

const v3 = (a) => (a == null ? null : a.isVector3 ? a.clone() : Array.isArray(a) ? new THREE.Vector3(a[0], a[1], a[2]) : new THREE.Vector3(a.x, a.y, a.z));
const arr = (v) => (v ? [v.x, v.y, v.z] : null);
const plainView = (v) => ({ position: arr(v.position), target: arr(v.target), up: arr(v.up), fov: v.fov });

let renderer, camera, scene, gl, canvas;
const target = new THREE.Vector3();

function rendererString() {
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      vendor: gl.getParameter(ext ? ext.UNMASKED_VENDOR_WEBGL : gl.VENDOR),
      renderer: gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER),
      version: gl.getParameter(gl.VERSION),
    };
  } catch (e) { return { error: String(e) }; }
}

function info() {
  const m = scene.manifest || {};
  const b = scene.bounds;
  return {
    model, quality, w: W, h: H,
    axes: (scene.axes || []).map((a) => ({ name: a.name, link: a.link, continuous: a.continuous, label: a.label, groupId: a.groupId, type: a.type, min: a.min, max: a.max, home: a.home, value: a.value, unit: a.unit })),
    bounds: b ? { min: arr(b.min), max: arr(b.max), center: arr(b.center), size: arr(b.size), radius: b.radius } : null,
    stats: { ...(scene.stats || {}) },
    manifest: {
      schema: m.schema, model: m.model, displayName: m.displayName, units: m.units, upAxis: m.upAxis, bbox: m.bbox,
      instances: (m.instances || []).length, shapes: (m.shapes || []).length, groups: (m.groups || []).length,
      materials: (m.materials || []).length,
    },
    renderer: rendererString(),
    userAgent: navigator.userAgent,
  };
}

function setView(v) {
  if (typeof v === 'string') v = scene.viewPreset(v, W / H, camera.fov || 30);
  const pos = v3(v.position), tgt = v3(v.target) || target.clone(), up = v3(v.up) || new THREE.Vector3(0, 1, 0);
  if (v.fov) camera.fov = v.fov;
  camera.aspect = W / H;
  camera.up.copy(up);
  camera.position.copy(pos);
  target.copy(tgt);
  camera.lookAt(target);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  return plainView({ position: camera.position, target, up: camera.up, fov: camera.fov });
}

function setAxes(vals) {
  const out = {};
  for (const [k, v] of Object.entries(vals || {})) { scene.setAxis(k, v); out[k] = scene.getAxis(k); }
  return out;
}

const tick = () => new Promise((r) => setTimeout(r, 0));
function syncGpu() {
  gl.finish();
  // readPixels of one pixel forces a real pipeline flush (finish() alone may return early in Chrome).
  const prev = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prev);
}

async function renderSamples(n = 1) {
  n = Math.max(1, n | 0);
  scene.setMaxSamples(n);
  scene.resetAccumulation();
  syncGpu();
  const t0 = performance.now();
  let last = null;
  for (let i = 0; i < n; i++) {
    last = scene.render();
    gl.finish();
    await tick(); // yield so the page stays responsive to the driver between (slow) SwiftShader samples
  }
  syncGpu();
  const ms = performance.now() - t0;
  if (window.shootError) throw new Error(window.shootError);
  return { ms, msPerSample: ms / n, samples: last && last.samples, converged: last && last.converged, scale: last && last.scale };
}

const ready = (async () => {
  canvas = document.createElement('canvas');
  document.body.appendChild(canvas);
  renderer = new THREE.WebGLRenderer({ canvas, preserveDrawingBuffer: true, antialias: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(1);
  renderer.setSize(W, H, true);
  gl = renderer.getContext();
  camera = new THREE.PerspectiveCamera(30, W / H, 1, 1e5);
  const mod = await import('../src/stepsdf.js');
  const lib = (q.get('lib') || '/library/').replace(/\/?$/, '/'); // ?lib=<url>: library root served elsewhere
  scene = await mod.StepSdfScene.load(lib + encodeURIComponent(model) + '/', { cutaway: q.get('enclosure') !== '1' });
  scene.attach(renderer, camera);
  scene.setAdaptive(false);
  scene.setQuality(quality);
  setView('iso-front-left');
  return info();
})();
ready.catch(fail);

window.shoot = {
  ready,
  get _scene() { return scene; },
  info: () => info(),
  preset: (name) => plainView(scene.viewPreset(name, W / H, camera.fov || 30)),
  setView: (v) => setView(v),
  setAxes: (vals) => setAxes(vals),
  renderSamples: (n) => renderSamples(n),
  capture: () => canvas.toDataURL('image/png'),
  demo: () => { const d = scene.demo(); return { name: d.name, duration: d.duration }; },
  demoAt: (t) => scene.demo().at(t),
  // contact sheet: tiles = [{png (dataURL), label, sub}] -> dataURL
  composeSheet: (tiles, cols, title) => composeSheet(tiles, cols, title),
};

async function composeSheet(tiles, cols, title) {
  const imgs = await Promise.all(tiles.map((t) => new Promise((res, rej) => {
    const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = t.png;
  })));
  const tw = imgs[0].width, th = imgs[0].height, pad = 12, lab = 46, top = title ? 56 : pad;
  const rows = Math.ceil(imgs.length / cols);
  const c = document.createElement('canvas');
  c.width = cols * tw + (cols + 1) * pad;
  c.height = top + rows * (th + lab + pad);
  const g = c.getContext('2d');
  g.fillStyle = '#111316'; g.fillRect(0, 0, c.width, c.height);
  g.font = '600 24px system-ui, sans-serif'; g.fillStyle = '#e8e8e8';
  if (title) g.fillText(title, pad, 38);
  imgs.forEach((im, i) => {
    const x = pad + (i % cols) * (tw + pad), y = top + Math.floor(i / cols) * (th + lab + pad);
    g.drawImage(im, x, y + lab);
    g.fillStyle = '#e8e8e8'; g.font = '600 20px system-ui, sans-serif';
    g.fillText(tiles[i].label || '', x + 2, y + 22);
    g.fillStyle = '#9aa0a6'; g.font = '16px system-ui, sans-serif';
    g.fillText(tiles[i].sub || '', x + 2, y + 41);
  });
  return c.toDataURL('image/png');
}
