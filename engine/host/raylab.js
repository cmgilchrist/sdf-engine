// Ray lab: viewer app shell (engine/host) for raymarched scene models rendered by engine/render (moved from the old preview/raylab.js).
// createRayLab({ title, model, views, toggles, timeline, panel, paletteNames, credit, demos, onFrame })
//   onFrame(ctx): ctx = { t, dt, params (effective, incl. animation-driven), sr, shot, view, setUniform(name, value) }; its return
//            value (e.g. a engine/motion/timeline.js cache.at(t) frame) is handed to the view's camera(t, ctx) as ctx.frame;
//            called every live frame before sr.render(), and once before renderShot in shot mode (t = ?t, deterministic).
//   views:  { name: { group, pos, target, fov, params, animation, orbit (deg/s), orbitAngle(t) (deg), push, hidden, gallery,
//             camera(t, ctx) -> { pos, target, fov } (rig: follow / wide cameras; ctx.frame = onFrame's return value),
//             duration (s, timeline length for simulated views), loop } }  — see engine/motion/timeline.js
//   demos:  [[label, animationId], ...] buttons in the panel (default BUILD LOOP, LENGTH, SURFACING, SWALLOW; missing ones hidden)
//   panel:  parameter ids shown as sliders in the PARAMS panel (unknown ids are skipped); 'palette' becomes a <select> of paletteNames.
// URL: ?view=<name> ?build=<0..6> ?quality=draft|high|ultra (?q=low|high legacy) ?stage=0|1|2|loop ?mode=studio|desert ?dpr= ?taa=0
//      ?<paramId>=<value> for any model parameter; shot mode: ?shot=<view>&t=&w=&h=&spp=
//      ?passms=1: per-pass GPU timer queries -> window.__labPassMs = { accum, taa, copy, display } (ms; off by default, zero cost)
// Shot contract (tools/shoot.mjs, tools/video.mjs): window.__labInfo, window.__labReady.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createSceneRenderer } from '../render/renderer.js';
import { animatedImplicitParameterValues } from '../vendor/implicitjs/src/lib/implicitCad/animation.js';

const FONT = 'font:10px ui-monospace,monospace;letter-spacing:.12em';
const BTN = `${FONT};background:rgba(10,15,26,.7);color:#e9eef5;border:1px solid #2a3444;padding:5px 9px;cursor:pointer`;
const BTN_ON = 'background:rgba(57,198,255,.18);border-color:#39c6ff;color:#fff';
const LABEL = `${FONT};color:#5d6b80;padding:5px 2px 5px 8px`;
const QUALITIES = ['draft', 'high', 'ultra'];
const RESERVED = new Set(['view', 'shot', 't', 'w', 'h', 'spp', 'q', 'quality', 'stage', 'mode', 'dpr', 'taa', 'passms']);

const smooth = (x) => { x = Math.min(1, Math.max(0, x)); return x * x * (3 - 2 * x); };
const lerp3 = (a, b, k) => [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * k);
// Rotate pos about the target's vertical axis by deg (+ = from +Z toward +X).
function rotY(pos, tgt, deg) {
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  const dx = pos[0] - tgt[0], dz = pos[2] - tgt[2];
  return [tgt[0] + dx * c + dz * s, pos[1], tgt[2] - dx * s + dz * c];
}
function el(tag, css, text) { const e = document.createElement(tag); if (css) e.style.cssText = css; if (text != null) e.textContent = text; e.dataset.ui = ''; return e; }

export function createRayLab(o = {}) {
  const P = new URLSearchParams(location.search);
  const shot = P.get('shot');
  const shotT = +(P.get('t') || 0);
  const spp = Math.max(1, +(P.get('spp') || 16));
  const qRaw = (P.get('quality') || P.get('q') || 'high').toLowerCase();
  const quality0 = qRaw === 'low' ? 'draft' : QUALITIES.includes(qRaw) ? qRaw : 'high';
  const views = o.views || {};
  const viewNames = Object.keys(views);
  const toggles = o.toggles || [];

  document.documentElement.style.cssText += ';margin:0;height:100%;background:#000;overflow:hidden';
  document.body.style.cssText += ';margin:0;height:100%;background:#000;overflow:hidden';

  const renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false, depth: false, stencil: false, preserveDrawingBuffer: !!shot, powerPreference: 'high-performance' });
  // full device pixel ratio in every preset (moving frames use the adaptive internal scale shown in the HUD);
  // ?dpr= lets shots match a HiDPI live view
  const dpr = Math.max(0.25, +(P.get('dpr') || (shot ? 1 : devicePixelRatio || 1)) || 1);
  renderer.setPixelRatio(dpr);
  renderer.domElement.style.display = 'block';
  renderer.domElement.style.touchAction = 'none';
  document.body.appendChild(renderer.domElement);
  const W = shot ? Math.round(+(P.get('w') || innerWidth)) : innerWidth;
  const H = shot ? Math.round(+(P.get('h') || innerHeight)) : innerHeight;

  // baseUrl: where the model's scene.textures3d files resolve (default: the page's directory, i.e. the model's folder)
  const sr = createSceneRenderer(THREE, renderer, o.model, { quality: quality0, maxSamples: shot ? spp : undefined, ...(o.baseUrl ? { baseUrl: o.baseUrl } : {}),
    ...(P.get('taa') != null ? { taa: P.get('taa') !== '0' } : {}),   // ?taa=0: moving frames without temporal accumulation
    ...(P.get('passms') === '1' ? { passTimers: true } : {}) });     // ?passms=1: per-pass GPU timers (probe runs)
  if (P.get('passms') === '1') Object.defineProperty(window, '__labPassMs', { configurable: true, get: () => sr.passMs });
  const canQuality = typeof sr.setQuality === 'function';
  if (canQuality && sr.quality !== quality0) sr.setQuality(quality0);
  sr.resize(W, H);
  const def = sr.definition;
  const pmap = def.parameterMap || {};
  const animById = Object.fromEntries(def.animations.map((a) => [a.id, a]));
  const mainAnim = o.timeline?.animation && animById[o.timeline.animation] ? o.timeline.animation : def.animations[0]?.id || null;

  const camera = new THREE.PerspectiveCamera(35, W / H, 0.05, 2000);
  camera.position.set(4, 2, 6);
  const controls = shot ? null : new OrbitControls(camera, renderer.domElement);
  if (controls) {
    controls.enableDamping = true; controls.dampingFactor = 0.12; controls.screenSpacePanning = true;
    controls.target.set(0, 0.5, 0); controls.update();
  }
  const target = new THREE.Vector3(0, 0.5, 0);

  // ---- URL overrides
  const urlOverrides = {};
  let urlAnim = null;
  const m = P.get('mode');
  if (pmap.mode && m != null) {
    if (m === 'studio' || m === '0') urlOverrides.mode = 0;
    else if (m === 'desert' || m === '1') urlOverrides.mode = 1;
  }
  const st = P.get('stage');
  if (st === 'loop') urlAnim = mainAnim;
  else if (st != null && st !== '' && Number.isFinite(+st)) {
    if (pmap.stage) urlOverrides.stage = +st;
    else if (pmap.build) urlOverrides.build = [1, 2.6, 6][Math.max(0, Math.min(2, Math.round(+st)))];
  }
  for (const [k, v] of P) if (!RESERVED.has(k) && pmap[k] && v !== '' && Number.isFinite(+v)) urlOverrides[k] = +v;

  const state = { view: null, t: 0, playing: false, anim: null, overrides: { ...urlOverrides }, cam: 'free', quality: canQuality ? sr.quality || quality0 : quality0 };

  function animDuration(name) { return animById[name]?.duration ?? (o.timeline?.animation === name ? o.timeline?.duration : null) ?? 1; }
  function timelineDuration() {
    if (state.anim && animById[state.anim]) return animDuration(state.anim);
    const v = views[state.view];
    if (v?.push) return v.push.duration ?? 10;
    if (v?.duration) return v.duration;   // simulated views (camera rigs): their own timeline length
    return null;
  }
  function baseParams() {
    const v = views[state.view] || {};
    return { ...def.defaultParameterValues, ...(v.params || {}), ...state.overrides };
  }
  function paramsAt(t) {
    const base = baseParams();
    const a = state.anim && animById[state.anim];
    return a ? animatedImplicitParameterValues(def, a, base, t) : base;
  }
  // which params an animation drives (recorded via its set())
  const drivenCache = {};
  function drives(animName, param) {
    if (!animName) return false;
    if (!drivenCache[animName]) {
      const keys = new Set();
      const a = animById[animName];
      try { for (const p of [0, 0.25, 0.5, 0.75, 1]) a?.update?.({ ...def.defaultParameterValues, params: def.defaultParameterValues, progress: p, elapsed: p * a.duration, elapsedSec: p * a.duration, t: p * a.duration, time: p * a.duration, duration: a.duration, cycle: p, loop: a.loop, set: (k) => keys.add(String(k)) }); } catch { /* ignore */ }
      drivenCache[animName] = keys;
    }
    return drivenCache[animName].has(param);
  }
  // A URL value for a param the start animation drives means "hold it": stop that animation.
  function anyDriven(anim, obj) { return Object.keys(obj).some((k) => drives(anim, k)); }

  function orbitDeg(v, t) {
    if (typeof v.orbitAngle === 'function') return +v.orbitAngle(t) || 0;
    if (v.orbit) return v.orbit * t;
    return 0;
  }
  function camAt(v, t, { orbit = true } = {}) {
    let pos = v.pos || [4, 2, 6];
    let tgt = v.target || [0, 0.5, 0];
    if (v.push) {
      const k = smooth(t / (v.push.duration || 10));
      pos = lerp3(pos, v.push.pos || pos, k);
      tgt = lerp3(tgt, v.push.target || tgt, k);
    }
    if (orbit) { const d = orbitDeg(v, t); if (d) pos = rotY(pos, tgt, d); }
    return { pos, tgt };
  }
  function placeCamera(v, t, opt) {
    const { pos, tgt } = camAt(v, t, opt);
    camera.position.set(...pos);
    (controls ? controls.target : target).set(...tgt);
    if (v.fov && v.fov !== camera.fov) { camera.fov = v.fov; camera.updateProjectionMatrix(); }
    camera.lookAt(...tgt);
    controls?.update();
  }
  // Camera rigs: views with camera(t, ctx) -> { pos, target, fov } (follow / wide cameras driven by a simulation;
  // ctx.frame = what the model's onFrame returned for t). Called after onFrame, every live frame in AUTO and once per shot.
  function rigCamera(v, t) {
    if (typeof v?.camera !== 'function') return false;
    let c = null;
    try { c = v.camera(t, { frame: lab.frameData, params: paramsAt(t), view: state.view }); } catch (e) { console.error('raylab: view camera failed', e); }
    if (!c || !c.pos || !c.target) return false;
    camera.position.set(...c.pos);
    (controls ? controls.target : target).set(...c.target);
    if (c.fov && c.fov !== camera.fov) { camera.fov = c.fov; camera.updateProjectionMatrix(); }
    camera.lookAt(...c.target);
    return true;
  }
  function apply(t) {
    sr.setParams(paramsAt(t));
    sr.setTime(t);
  }
  // opts.onFrame(ctx): per-frame hook for models that drive extra uniforms (live: every frame before render;
  // shot: once before renderShot, with the deterministic shot time).
  let onFrameFailed = false;
  function runOnFrame(t, dt) {
    if (typeof o.onFrame !== 'function' || onFrameFailed) return;
    try {
      lab.frameData = o.onFrame({ t, dt, params: paramsAt(t), sr, shot: !!shot, view: state.view, setUniform: (name, value) => sr.setUniform?.(name, value) }) ?? null;
    } catch (e) { onFrameFailed = true; console.error('raylab: onFrame failed (disabled)', e); }
  }

  const lab = { THREE, renderer, camera, controls, sr, state, views, model: o.model, frame: 0, drawn: 0, lastDrawn: 0 };
  window.__rayLab = lab;

  // ================================================================ shot mode
  if (shot) {
    const v = views[shot];
    (async () => {
      if (!v) { console.error(`raylab: unknown shot view "${shot}"`); window.__labInfo = { view: shot, error: 'unknown view' }; window.__labReady = true; return; }
      state.view = shot;
      state.anim = urlAnim || v.animation || null;
      if (!urlAnim && state.anim && anyDriven(state.anim, urlOverrides)) state.anim = null;
      state.t = shotT;
      apply(shotT);
      placeCamera(v, shotT);
      runOnFrame(shotT, 0);
      rigCamera(v, shotT);
      sr.setCamera(camera);
      const r = await sr.renderShot({ spp, seed: Math.round(shotT * 60) % 4096, ...(canQuality ? { quality: quality0 } : {}) });
      window.__labInfo = { view: shot, t: shotT, spp: r.spp, ms: Math.round(r.ms), w: W, h: H, quality: canQuality ? sr.quality : quality0 };
      window.__labReady = true;
    })().catch((e) => { console.error('raylab shot failed', e); window.__labInfo = { view: shot, error: String(e) }; window.__labReady = true; });
    return lab;
  }

  // ================================================================ interactive UI
  const hasPanel = Array.isArray(o.panel) && o.panel.length > 0;
  const bar = el('div', `position:fixed;left:12px;top:10px;display:flex;gap:6px;flex-wrap:wrap;align-items:center;max-width:${hasPanel ? 'calc(100vw - 300px)' : '92vw'};z-index:2`);
  const home = el('a', `${FONT};background:rgba(10,15,26,.7);color:#39c6ff;border:1px solid #1d4a63;padding:5px 9px;text-decoration:none`, '◂ LAB');
  home.href = '../index.html';
  bar.appendChild(home);
  const viewBtns = {};
  let lastGroup = null;
  for (const k of viewNames) {
    const v = views[k];
    if (v.hidden) continue;
    if (lastGroup !== null && v.group !== lastGroup) bar.appendChild(el('span', 'width:8px'));
    lastGroup = v.group;
    const b = el('button', BTN, k.toUpperCase());
    b.onclick = () => selectView(k);
    viewBtns[k] = b; bar.appendChild(b);
  }
  const toggleBtns = [];
  for (const tg of toggles) {
    if (tg.param && !pmap[tg.param]) continue;
    bar.appendChild(el('span', LABEL, tg.label));
    for (const [name, value] of tg.options) {
      const b = el('button', BTN, name);
      b.onclick = () => onToggle(tg, value);
      toggleBtns.push({ tg, value, b }); bar.appendChild(b);
    }
  }
  // camera mode
  bar.appendChild(el('span', LABEL, 'CAMERA'));
  const camBtns = {};
  for (const [name, mode] of [['AUTO', 'auto'], ['FREE', 'free']]) {
    const b = el('button', BTN, name); b.dataset.ctl = 'cam-' + mode;
    b.title = mode === 'auto' ? 'Turntable from the current angle' : 'Drag to orbit, right-drag or shift+drag to pan, scroll to zoom';
    b.onclick = () => setCamMode(mode);
    camBtns[mode] = b; bar.appendChild(b);
  }
  document.body.appendChild(bar);

  // ---- PARAMS panel (top-right)
  const panelRows = [];
  let qualitySel = null, paletteSel = null;
  const panel = el('div', `position:fixed;right:12px;top:10px;width:270px;max-height:calc(100vh - 56px);overflow:auto;z-index:3;${FONT};color:#c5cfdc`);
  panel.className = 'rl-panel';
  if (hasPanel) {
    const head = el('button', BTN + ';width:100%;text-align:left', 'PARAMS ▾'); head.dataset.ctl = 'panel-toggle';
    const body = el('div', 'background:rgba(10,15,26,.7);border:1px solid #2a3444;border-top:none;padding:8px 9px 9px');
    let open = innerWidth >= 720;
    const setOpen = (x) => { open = x; body.style.display = open ? '' : 'none'; head.textContent = open ? 'PARAMS ▾' : 'PARAMS ▸'; };
    head.onclick = () => setOpen(!open);
    panel.append(head, body);
    const row = (labelText, ctl, val, title) => {
      const r = el('div', 'margin:0 0 7px');
      const top = el('div', 'display:flex;justify-content:space-between;gap:8px;color:#8391a6;margin-bottom:2px');
      // long labels ellipsize instead of running into the value (full text in the tooltip)
      const l = el('span', 'flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', labelText); r.title = title ? `${labelText}: ${title}` : labelText;
      if (val) val.style.flex = 'none';
      top.append(l, val || el('span', ''));
      r.append(top, ctl); body.appendChild(r);
      return r;
    };
    const selCss = `${FONT};width:100%;background:#0a0f1a;color:#e9eef5;border:1px solid #2a3444;padding:3px 4px`;
    for (const id of o.panel) {
      const p = pmap[id];
      if (!p || p.type !== 'number') continue;
      if (id === 'palette' && Array.isArray(o.paletteNames) && o.paletteNames.length) {
        const s = el('select', selCss); s.dataset.param = id;
        o.paletteNames.forEach((n, i) => { const op = document.createElement('option'); op.value = String(p.min + i); op.textContent = n; s.appendChild(op); });
        s.onchange = () => setParam(id, +s.value);
        row(p.label || id, s, null, p.description);
        paletteSel = s; panelRows.push({ id, input: s, select: true });
        continue;
      }
      const inp = el('input', 'width:100%;accent-color:#39c6ff;margin:0');
      inp.type = 'range'; inp.min = p.min; inp.max = p.max; inp.step = p.step || 0.01; inp.dataset.param = id;
      const val = el('span', 'color:#e9eef5');
      const dec = Math.min(3, Math.max(0, Math.ceil(-Math.log10(p.step || 0.01) - 1e-9)));
      inp.addEventListener('input', () => setParam(id, +inp.value));
      row(`${p.label || id}${p.unit ? ' (' + p.unit + ')' : ''}`, inp, val, p.description);
      panelRows.push({ id, input: inp, val, dec });
    }
    if (canQuality) {
      const s = el('select', selCss); s.dataset.ctl = 'quality';
      for (const qn of QUALITIES) { const op = document.createElement('option'); op.value = qn; op.textContent = qn === 'ultra' ? 'Ultra (path traced)' : qn[0].toUpperCase() + qn.slice(1); s.appendChild(op); }
      s.value = state.quality;
      s.onchange = () => setQuality(s.value);
      row('Quality', s, null, 'Draft: fast preview. High: soft shadows + AO. Ultra: progressive path tracing.');
      qualitySel = s;
    }
    // DEMOS: one button per model animation (BUILD LOOP + phase-2 placeholders); buttons whose animation is missing stay hidden.
    const demos = o.demos || [['BUILD LOOP', mainAnim || 'build'], ['LENGTH', 'length'], ['SURFACING', 'surfacing'], ['SWALLOW', 'swallow']];
    const demoWrap = el('div', 'margin:2px 0 7px');
    demoWrap.appendChild(el('div', 'color:#8391a6;margin-bottom:3px', 'Demos'));
    const demoRow = el('div', 'display:flex;gap:6px;flex-wrap:wrap');
    demoWrap.appendChild(demoRow);
    lab.demoBtns = [];
    for (const [name, id] of demos) {
      const b = el('button', BTN, name); b.dataset.ctl = id === mainAnim ? 'loop' : 'demo-' + id; b.dataset.anim = id;
      b.title = animById[id] ? `Play the ${animById[id].label || id} animation` : `animation "${id}" not in this model`;
      b.onclick = () => resumeLoop(id);
      if (!animById[id]) b.style.display = 'none';
      demoRow.appendChild(b); lab.demoBtns.push(b);
    }
    if (lab.demoBtns.some((b) => b.style.display !== 'none')) body.appendChild(demoWrap);
    const btns = el('div', 'display:flex;gap:6px;margin-top:4px');
    const rs = el('button', BTN + ';flex:1', 'RESET'); rs.dataset.ctl = 'reset';
    rs.title = 'Restore defaults and the view camera';
    rs.onclick = () => selectView(state.view);
    btns.appendChild(rs);
    body.appendChild(btns);
    setOpen(open);
    document.body.appendChild(panel);
  }

  // ---- HUD + GPU warning
  // HUD bottom-left; on narrow windows it sits above the timeline row instead of beside it.
  const css = document.createElement('style');
  css.textContent = '.rl-hud{position:fixed;left:12px;bottom:10px;max-width:calc(100vw - 560px);font:11px/1.5 ui-monospace,monospace;color:#8391a6;letter-spacing:.06em;pointer-events:none;z-index:2;white-space:pre-wrap}'
    + '@media (max-width:1180px){.rl-hud{bottom:44px;max-width:calc(100vw - 24px)}.rl-panel{max-height:calc(100vh - 170px)!important}}'
    + '.rl-ban{position:fixed;left:12px;bottom:112px;max-width:min(560px,calc(100vw - 310px));min-width:220px;z-index:4;font:11px/1.45 ui-monospace,monospace;color:#1a1204;background:#ffb547;border:1px solid #ffcf85;padding:7px 30px 7px 11px;box-shadow:0 2px 12px rgba(0,0,0,.5)}'
    + '@media (min-width:1181px){.rl-ban{bottom:76px}}'
    + '@media (max-height:480px){.rl-ban{bottom:auto;top:46px;font-size:10px;padding:4px 26px 4px 8px}}';
  document.head.appendChild(css);
  const hud = el('div', ''); hud.className = 'rl-hud';
  document.body.appendChild(hud);
  // HUD (4 Hz): fps, frame / GPU ms, internal resolution and scale, samples, preset and its step / tap budget,
  // then the WEBGL_debug_renderer_info renderer string.
  function updateHud(fps) {
    const pi = sr.presetInfo || null;
    const { w, h } = pi?.internal || sr.internalSize;
    const ms = Number.isFinite(sr.gpuMs) ? sr.gpuMs : sr.frameMs;
    const qn = (pi?.quality || (canQuality ? sr.quality || state.quality : state.quality)).toUpperCase();
    const max = pi?.maxSamples ?? sr.maxSamples;
    const budget = pi ? ` · ${pi.steps}/${pi.shadowSteps} steps · AO ${pi.aoTaps}${pi.bounces != null && !pi.moving ? ` · ${pi.bounces} bounces` : ''}` : '';
    const mode = pi ? (pi.moving ? (pi.taa ? ' · MOVING (TAA)' : ' · MOVING') : sr.converged ? ' · DONE' : ' · REFINING') : '';
    const c = compileState(performance.now());
    if (!c) hadPicture = true;
    updateCompile(c, !hadPicture);
    const cs = c ? ` · compiling ${String(c.quality).toUpperCase()} ${c.seconds.toFixed(0)} s` : '';
    hud.textContent = `${o.title || ''} · ${fps.toFixed(0)} fps · ${fmt(ms, 1)} ms${Number.isFinite(sr.gpuMs) ? ' gpu' : ''} · ${w}×${h} ×${fmt(sr.scale, 2)} · ${sr.sampleCount}${max ? '/' + max : ''} spp · ${qn}${budget}${mode}${cs}`
      + `\n${gpu.renderer || 'renderer unknown'}${backend ? ' · ANGLE ' + backend : ''}${o.credit ? '\n' + o.credit : ''}`;
  }
  const gpu = sr.gpuInfo || (() => {
    try { const gl = renderer.getContext(); const x = gl.getExtension('WEBGL_debug_renderer_info'); return { renderer: x ? gl.getParameter(x.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER), warning: null }; } catch { return { renderer: '', warning: null }; }
  })();
  // ANGLE backend from the renderer string (Chrome on Windows defaults to D3D11, whose FXC compiler is slow on big shaders)
  const backend = /D3D11|Direct3D11/i.test(gpu.renderer || '') ? 'D3D11' : /D3D9|Direct3D9/i.test(gpu.renderer || '') ? 'D3D9'
    : /Vulkan/i.test(gpu.renderer || '') ? 'Vulkan' : /Metal/i.test(gpu.renderer || '') ? 'Metal' : /OpenGL|\bGL\b/i.test(gpu.renderer || '') ? 'OpenGL' : '';
  // centred "compiling shader" notice while a program compiles (KHR_parallel_shader_compile keeps the page alive meanwhile)
  const comp = el('div', 'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:3;font:12px/1.6 ui-monospace,monospace;letter-spacing:.08em;color:#c5cfdc;background:rgba(10,15,26,.82);border:1px solid #2a3444;padding:10px 16px;text-align:center;display:none;pointer-events:none;white-space:pre-line');
  comp.className = 'rl-compiling';
  document.body.appendChild(comp);
  let compileT0 = null, hadPicture = false;
  const SLOW_COMPILE_S = 10;
  function compileState(now) {
    const c = sr.compiling ?? (sr.programReady === false ? { quality: sr.quality } : null);
    if (!c) { compileT0 = null; return null; }
    if (compileT0 == null) compileT0 = now - 1000 * (c.seconds || 0);
    return { quality: c.quality || sr.quality, seconds: Number.isFinite(c.seconds) ? c.seconds : (now - compileT0) / 1000 };
  }
  function updateCompile(c, first) {
    if (!c) { comp.style.display = 'none'; return; }
    comp.style.display = first ? '' : 'none';   // centred only until the first picture; later compiles show in the HUD
    const hint = backend === 'D3D11' && c.seconds > SLOW_COMPILE_S
      ? '\nD3D11 shader compile is slow: chrome://flags › "Choose ANGLE graphics backend" › OpenGL, relaunch Chrome' : '';
    comp.textContent = `compiling ${String(c.quality).toUpperCase()} shader… ${c.seconds.toFixed(0)} s${backend ? ' (' + backend + ')' : ''}${hint}`;
  }
  // D3D11 (Chrome's default ANGLE backend on Windows) compiles big SDF shaders for minutes: point at the Vulkan launcher
  const warnText = gpu.warning || (backend === 'D3D11' ? 'Launch with npm start (Vulkan) — D3D11 shader compile is very slow.' : null);
  if (warnText) {
    const ban = el('div', '', warnText); ban.className = 'rl-ban';
    ban.dataset.ctl = 'gpu-warning';
    const x = el('button', 'position:absolute;right:5px;top:4px;background:none;border:none;color:#1a1204;font:13px ui-monospace,monospace;cursor:pointer', '✕');
    x.title = 'Dismiss'; x.onclick = () => ban.remove();
    ban.appendChild(x); document.body.appendChild(ban);
  }

  // ---- timeline
  const tl = el('div', `position:fixed;right:12px;bottom:8px;display:flex;gap:8px;align-items:center;${FONT};color:#8391a6;z-index:2`);
  const playBtn = el('button', BTN + ';min-width:64px'); playBtn.dataset.ctl = 'play';
  const scrub = el('input', 'width:min(36vw,360px);accent-color:#39c6ff'); scrub.type = 'range'; scrub.min = 0; scrub.step = 0.01; scrub.dataset.ctl = 'scrub';
  const tlabel = el('span', 'min-width:84px;text-align:right');
  tl.append(playBtn, scrub, tlabel);
  document.body.appendChild(tl);
  playBtn.onclick = () => setPlaying(!state.playing);
  scrub.addEventListener('pointerdown', () => setPlaying(false));
  scrub.addEventListener('input', () => {
    if (!state.anim && !views[state.view]?.push && !views[state.view]?.duration && mainAnim) { state.anim = mainAnim; for (const k of Object.keys(state.overrides)) if (drives(mainAnim, k)) delete state.overrides[k]; }
    const t0 = state.t;
    state.t = +scrub.value;
    const v = views[state.view];
    if (v?.push) placeCamera(v, state.t, { orbit: false });
    else if (state.cam === 'auto' && !v?.camera) autoOrbit(t0, state.t, false, 0);
    apply(state.t);
    refreshUI();
  });
  addEventListener('keydown', (e) => { if (e.code === 'Space' && (e.target === document.body || e.target === renderer.domElement)) { e.preventDefault(); setPlaying(!state.playing); } });

  // user drag on the canvas -> FREE camera (wheel zoom keeps AUTO turning)
  renderer.domElement.addEventListener('pointerdown', () => { if (state.cam !== 'free') setCamMode('free'); });

  function setPlaying(p) {
    const d = timelineDuration();
    const a = state.anim && animById[state.anim];
    if (p && a && a.loop === false && d && state.t >= d - 1e-3) state.t = 0;   // replay finished one-shot
    state.playing = p;
    refreshUI();
  }
  function setCamMode(mode) {
    state.cam = mode === 'auto' ? 'auto' : 'free';
    if (state.cam === 'auto' && !state.playing) state.playing = true;
    refreshUI();
  }
  function setParam(id, value) {
    if (!pmap[id]) return;
    if (state.anim && drives(state.anim, id)) state.anim = null;   // e.g. dragging build stops the build loop
    state.overrides[id] = value;
    apply(state.t);
    sr.resetAccumulation?.();
    refreshUI();
  }
  function setQuality(qn) {
    if (!canQuality || !QUALITIES.includes(qn)) return;
    sr.setQuality(qn);
    state.quality = sr.quality || qn;
    sr.resetAccumulation?.();
    refreshUI();
  }
  // Play a model animation (default: the build loop). Re-entering the running one resumes; another one starts at 0.
  function resumeLoop(id = mainAnim) {
    if (!id || !animById[id]) return;
    for (const k of Object.keys(state.overrides)) if (drives(id, k)) delete state.overrides[k];
    if (state.anim !== id) { state.anim = id; state.t = id === mainAnim && state.t < animDuration(id) ? state.t : 0; }
    else if (animById[id].loop === false && state.t >= animDuration(id) - 1e-3) state.t = 0;
    state.playing = true;
    apply(state.t);
    refreshUI();
  }

  // AUTO turntable: rotate the CURRENT camera about the target by the view's orbit for t0 -> t1.
  function autoOrbit(t0, t1, wrapped, dt) {
    const v = views[state.view] || {};
    let deg;
    if (typeof v.orbitAngle === 'function' && state.anim && state.anim === v.animation) {
      const d = animDuration(state.anim);
      deg = wrapped ? orbitDeg(v, d) - orbitDeg(v, t0) + orbitDeg(v, t1) - orbitDeg(v, 0) : orbitDeg(v, t1) - orbitDeg(v, t0);
    } else {
      let rate = v.orbit;
      if (!rate && typeof v.orbitAngle === 'function') { const d = animDuration(v.animation) || 12; rate = (orbitDeg(v, d) - orbitDeg(v, 0)) / d; }
      if (!rate) rate = o.autoOrbit ?? 20;
      deg = rate * (dt || (wrapped ? 0 : t1 - t0));
    }
    if (!deg) return;
    const tg = controls.target;
    const [x, , z] = rotY([camera.position.x, camera.position.y, camera.position.z], [tg.x, tg.y, tg.z], deg);
    camera.position.x = x; camera.position.z = z;
  }

  function effective() { return paramsAt(state.t); }
  const fmt = (x, dec) => (Number.isFinite(x) ? x.toFixed(dec) : '');

  function refreshUI() {
    for (const [k, b] of Object.entries(viewBtns)) b.style.cssText = BTN + (k === state.view ? ';' + BTN_ON : '');
    for (const [k, b] of Object.entries(camBtns)) b.style.cssText = BTN + (k === state.cam ? ';' + BTN_ON : '');
    const eff = effective();
    for (const { tg, value, b } of toggleBtns) {
      let on;
      if (typeof value === 'string' && value.startsWith('anim:')) on = state.anim === value.slice(5);
      else on = !(state.anim && drives(state.anim, tg.param)) && Math.abs((eff[tg.param] ?? NaN) - value) < 1e-6;
      b.style.cssText = BTN + (on ? ';' + BTN_ON : '');
    }
    for (const r of panelRows) {
      if (document.activeElement === r.input && !r.select) { r.val && (r.val.textContent = fmt(+r.input.value, r.dec)); continue; }
      const x = eff[r.id];
      if (r.select) r.input.value = String(Math.round(x));
      else { r.input.value = x; r.val.textContent = fmt(x, r.dec) + (state.anim && drives(state.anim, r.id) ? ' ▶' : ''); }
    }
    for (const b of lab.demoBtns || []) b.style.cssText = BTN + (animById[b.dataset.anim] ? '' : ';display:none') + (state.anim === b.dataset.anim && state.playing ? ';' + BTN_ON : '');
    if (qualitySel) qualitySel.value = state.quality;
    const d = timelineDuration() ?? o.timeline?.duration;
    const v = views[state.view] || {};
    const showTl = !!(def.animations.length || v.orbit || v.orbitAngle || v.push || v.duration || v.camera);
    tl.style.display = showTl ? 'flex' : 'none';
    scrub.style.display = d ? '' : 'none';
    if (d) { scrub.max = d; scrub.value = Math.min(state.t, d); }
    playBtn.textContent = state.playing ? '❚❚ PAUSE' : '▶ PLAY';
    const tname = state.anim || (v.push ? 'push' : 'time');
    tlabel.textContent = timelineDuration() ? `${tname.toUpperCase()} ${Math.min(state.t, d).toFixed(2)}s` : (state.cam === 'auto' ? 'ORBIT' : '');
  }

  function selectView(name) {
    const v = views[name]; if (!v) return;
    state.view = name;
    state.overrides = {};
    state.anim = v.animation || null;
    state.t = 0;
    state.playing = !!(v.animation || v.orbit || v.orbitAngle || v.push);
    state.cam = v.orbit || v.orbitAngle || v.camera ? 'auto' : 'free';
    state.playing = state.playing || !!v.camera;
    placeCamera(v, 0);
    apply(0);
    sr.resetAccumulation?.();
    refreshUI();
  }
  function onToggle(tg, value) {
    if (typeof value === 'string' && value.startsWith('anim:')) {
      state.anim = value.slice(5);
      for (const k of Object.keys(state.overrides)) if (drives(state.anim, k)) delete state.overrides[k];
      state.t = 0;
      state.playing = true;
    } else {
      if (state.anim && (drives(state.anim, tg.param) || tg.options.some(([, ov]) => ov === 'anim:' + state.anim))) { state.anim = null; state.t = 0; }
      state.overrides[tg.param] = value;
    }
    apply(state.t);
    refreshUI();
  }

  lab.setView = selectView;
  lab.toggle = (param, value) => { const tg = toggles.find((x) => x.param === param) || { param, options: [] }; onToggle(tg, value); };
  lab.setParam = setParam;
  lab.setQuality = setQuality;
  lab.setCamMode = setCamMode;
  lab.loop = resumeLoop;
  lab.playAnimation = resumeLoop;
  lab.setTime = (t) => { state.t = +t; apply(state.t); refreshUI(); };
  lab.play = () => setPlaying(true);
  lab.pause = () => setPlaying(false);

  // start view
  const startView = P.get('view');
  const first = startView && views[startView] ? startView : viewNames.find((k) => !views[k].hidden) || viewNames[0];
  if (first) selectView(first);
  state.overrides = { ...state.overrides, ...urlOverrides };
  if (urlAnim) { state.anim = urlAnim; state.playing = true; for (const k of Object.keys(state.overrides)) if (drives(urlAnim, k)) delete state.overrides[k]; }
  else if (state.anim && anyDriven(state.anim, urlOverrides)) state.anim = null;
  apply(state.t);
  refreshUI();

  addEventListener('resize', () => {
    sr.resize(innerWidth, innerHeight);
    camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
  });

  let last = performance.now(), fpsAt = last, acc = 0, frames = 0, fps = 0, uiTick = 0, hudAt = 0;
  function loop() {
    requestAnimationFrame(loop);
    const now = performance.now();
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    // fps = frames actually drawn per second (0 once a still image has converged)
    acc = (now - fpsAt) / 1000;
    if (acc > 0.5) { fps = (lab.drawn - frames) / acc; fpsAt = now; frames = lab.drawn; }
    const v = views[state.view] || {};
    if (state.playing) {
      const d = timelineDuration();
      const a = state.anim && animById[state.anim];
      const t0 = state.t;
      let wrapped = false;
      state.t += dt;
      if (d) {
        const loops = a ? a.loop !== false : (v.duration ? v.loop !== false : false);
        if (state.t >= d) { if (loops) { state.t %= d; wrapped = true; } else { state.t = d; state.playing = false; } }
      }
      if (v.push) placeCamera(v, Math.min(state.t, v.push.duration || 10), { orbit: false });
      else if (state.cam === 'auto' && !v.camera) autoOrbit(t0, state.t, wrapped, dt);
      apply(state.t);
      if (++uiTick % 6 === 0 || !state.playing) refreshUI();
    }
    controls.update();
    runOnFrame(state.t, state.playing ? dt : 0);
    if (state.cam === 'auto' && v.camera && rigCamera(v, state.t)) controls.update();
    sr.setCamera(camera);
    if (sr.render()) { lab.drawn++; lab.lastDrawn = now; }   // frames actually drawn (converged stills draw nothing)
    lab.frame++;
    if (now - hudAt > 250) { hudAt = now; updateHud(fps); }
  }
  requestAnimationFrame(loop);
  return lab;
}
