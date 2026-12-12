// ReSTIR direct-lighting renderer for SDF scene models: many lights, reservoir resampling, SVGF-style denoiser, TAA.
// Raw WebGL2 fullscreen fragment passes on float render targets (no three.js needed); everything stays raymarched.
// Opt-in: a page creates this renderer instead of engine/render's createSceneRenderer for scenes that carry a light
// list (model.scene.restir); nothing in the classic renderer changes or runs when a scene does not use it.
//
// createRestirRenderer(canvas | WebGL2RenderingContext, model, opts) -> rr
//   opts: quality ('draft' | 'high' | 'ultra'), mode ('restir' | 'plain' | 'reference'), any preset field
//         (./presets.js: scale, candidates, spatialSamples, bias, shadows, denoise, atrous, taa, ...), maxLights,
//         lights (array), accumulate (average frames instead of TAA: convergence tests), tonemap, grain,
//         passTimers (per-pass GPU ms), preserveDrawingBuffer, specMinRough
//   rr.setLights(lights)                       light objects (./lights.js); call again whenever lights move
//   rr.setCamera({ pos, target, up, fov } | { pos, rot (9 floats: right, up, back), fov } | three.js camera)
//   rr.setTime(t), rr.setParams({ id: value }), rr.setUniform(name, value)      model inputs
//   rr.set({ field: value })                   run-time overrides of preset fields; rr.setQuality(q); rr.setMode(m)
//   rr.resize(w, h), rr.render() -> true when a frame was drawn (false while programs still compile), rr.reset()
//   rr.ready (all programs of the current configuration linked), rr.compile() (start compiling without drawing)
//   rr.info { quality, mode, settings, internal: { w, h }, lights, frame, accumulated }
//   rr.gpuMs (last frame's GPU time, timer queries; null without the extension), rr.passMs { gbuffer, ris, ... },
//     (passTimers: one pass is timed per frame, round-robin; passMs = per-frame ms per pass name, gpuMs = their sum)
//   rr.onGpuFrame = (ms) => {}                 called once per measured frame (bench)
//   rr.view = 0..7                             debug view (0 final; see the compose pass)
//   rr.readAccumulation() -> { w, h, data: Float32Array rgba }   linear HDR of the accumulated image (accumulate / reference)
//   rr.sync() (blocks until the GPU finished: 1-pixel read-back), rr.dispose()
// Frame: G-buffer -> RIS + temporal reuse -> spatial reuse + final visibility + shading (both at lightScale x the
// internal resolution) -> resolve (lightScale 0.5: full-resolution re-shade of the reservoirs) -> temporal accumulation
// -> a-trous iterations -> compose -> TAA resolve (engine's, at output resolution) -> bloom (optional) -> display
// (engine's tonemap pass).
import { normalizeSceneModel, normalizeSceneUniforms, SCENE_UNIFORM_SIZES } from '../render/shader.js';
import { detectGpuInfo, createGpuTimers } from '../render/gpu.js';
import { uniformsFromParams } from '../vendor/implicitjs/src/lib/implicitCad/model.js';
import { createLightTable } from './lights.js';
import { resolveRestirSettings, normalizeRestirQuality, RESTIR_MODES } from './presets.js';
import {
  RESTIR_VERTEX_SHADER, buildRestirSceneFragment, restirTemporalFragment, restirAtrousFragment, restirComposeFragment,
  restirTaaFragment, restirDisplayFragment, restirBloomDownFragment, restirBloomBlurFragment, restirBloomAddFragment,
} from './shader.js';

function halton(i, b) {
  let f = 1, r = 0;
  while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); }
  return r;
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

export function createRestirRenderer(target, model, opts = {}) {
  const gl = typeof target.getContext === 'function'
    ? target.getContext('webgl2', { antialias: false, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance',
      preserveDrawingBuffer: !!opts.preserveDrawingBuffer })
    : target;
  if (!gl) throw new Error('restir: WebGL2 is not available');
  if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('restir: EXT_color_buffer_float (float render targets) is required');
  const floatLinear = !!gl.getExtension('OES_texture_float_linear');
  const parallel = gl.getExtension('KHR_parallel_shader_compile');
  const gpuInfo = detectGpuInfo(gl);
  const sm = normalizeSceneModel(model);
  const sc = sm.scene;
  const sceneCfg = sc.restir && typeof sc.restir === 'object' ? sc.restir : {};
  let quality = normalizeRestirQuality(opts.quality ?? sceneCfg.quality ?? sc.quality);
  let mode = RESTIR_MODES.includes(opts.mode) ? opts.mode : 'restir';
  const overrides = {};
  let S = resolveRestirSettings(quality, sceneCfg, opts, overrides);
  let accumulate = !!opts.accumulate;
  const bounds = sm.bounds || { min: [-50, -50, -50], max: [50, 50, 50] };
  const capSteps = Math.max(16, Math.round(Number(sc.maxSteps) || 192));
  const capShadow = Math.max(8, Math.round(Number(sc.shadowSteps) || 64));

  // ---- uniform values shared by the passes (engine uniform block + model params + scene.uniforms)
  const U = {
    uRes: [1, 1], uJitter: [0, 0], uBlend: 1, uCamPos: [0, 0, 5], uCamRot: [1, 0, 0, 0, 1, 0, 0, 0, 1], uTanHalfFov: Math.tan((35 * Math.PI) / 360),
    iTime: 0, uMaxSteps: capSteps, uShadowSteps: capShadow, uSecSteps: 16, uBounces: 0, uMaxDist: sc.maxDist,
    uBackground: (sc.background || [0, 0, 0]).map(Number), uExposure: sc.exposure, uBoundsMin: bounds.min, uBoundsMax: bounds.max,
    uClipBounds: sc.clipToBounds && sm.bounds ? 1 : 0, uAoRadius: sc.aoRadius, uShadowBias: sc.shadowBias, uSeed: 0, uFrame: 0,
    uStochastic: 0, uFireflyClamp: 16, uRelax: Math.min(2, Math.max(1, Number(opts.relax ?? sc.relax) || 1.25)), uEpsScale: 0.75,
    uShadowProxyStart: Math.max(0, Number(sc.shadowProxyStart) || 0), uRestirDt: 0,
    uPrevCamPos: [0, 0, 5], uPrevCamRot: [1, 0, 0, 0, 1, 0, 0, 0, 1], uPrevTanHalfFov: 1, uPrevJitter: [0, 0],
    uSpecMinRough: opts.specMinRough ?? sceneCfg.specMinRough ?? 0.12,
    uLightStep: 1, uLightOffset: [0, 0], uPrevLightOffset: [0, 0], uShadowMinContribution: 0,
  };
  const paramUniforms = uniformsFromParams(sm.definition.parameters, sm.definition.defaultParameterValues);
  for (const [k, u] of Object.entries(paramUniforms)) if (!(k in U)) U[k] = Array.isArray(u.value) ? u.value.slice() : u.value;
  const extraUniforms = normalizeSceneUniforms(sc.uniforms);
  for (const [k, d] of Object.entries(extraUniforms)) {
    const size = SCENE_UNIFORM_SIZES[d.type];
    U[k] = d.count ? new (d.type === 'int' ? Int32Array : Float32Array)(d.count * size) : (size === 1 ? 0 : new Float32Array(size));
  }

  // ---- programs: linked lazily, checked on first use (KHR_parallel_shader_compile: polled, never blocks a frame)
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
  let vs = null;
  const programs = new Map();
  const compileMs = {};
  function program(key, makeSource) {
    let p = programs.get(key);
    if (p) return p;
    if (!vs) { vs = gl.createShader(gl.VERTEX_SHADER); gl.shaderSource(vs, RESTIR_VERTEX_SHADER); gl.compileShader(vs); }
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    const source = makeSource();
    gl.shaderSource(fs, source);
    gl.compileShader(fs);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs); gl.attachShader(prog, fs);
    gl.bindAttribLocation(prog, 0, 'position');
    gl.linkProgram(prog);
    p = { key, prog, fs, source, linked: false, uniforms: null, t0: performance.now(), warned: new Set() };
    programs.set(key, p);
    return p;
  }
  function programDone(p) {
    if (p.linked) return true;
    if (parallel && !gl.getProgramParameter(p.prog, parallel.COMPLETION_STATUS_KHR)) return false;
    if (!gl.getProgramParameter(p.prog, gl.LINK_STATUS)) {
      const log = `${gl.getShaderInfoLog(p.fs) || ''}\n${gl.getProgramInfoLog(p.prog) || ''}`.trim();
      const m = /ERROR: \d+:(\d+)/.exec(log);
      const ctx = m ? p.source.split('\n').slice(Math.max(0, +m[1] - 3), +m[1] + 2).join('\n') : '';
      throw new Error(`restir: program "${p.key}" failed to compile:\n${log.slice(0, 1500)}\n${ctx}`);
    }
    p.linked = true;
    compileMs[p.key] = Math.round(performance.now() - p.t0);
    p.uniforms = [];
    const n = gl.getProgramParameter(p.prog, gl.ACTIVE_UNIFORMS);
    let unit = 0;
    for (let i = 0; i < n; i++) {
      const a = gl.getActiveUniform(p.prog, i);
      const name = a.name.replace(/\[0\]$/, '');
      const u = { name, type: a.type, loc: gl.getUniformLocation(p.prog, a.name), unit: -1 };
      if (a.type === gl.SAMPLER_2D) u.unit = unit++;
      p.uniforms.push(u);
    }
    return true;
  }
  function setUniforms(p, vals) {
    for (const u of p.uniforms) {
      const v = u.name in vals ? vals[u.name] : U[u.name];
      if (v == null) {
        if (!p.warned.has(u.name) && u.name !== 'uPrev') { p.warned.add(u.name); console.warn(`restir: uniform ${u.name} of "${p.key}" has no value`); }
        if (u.unit >= 0) { gl.activeTexture(gl.TEXTURE0 + u.unit); gl.bindTexture(gl.TEXTURE_2D, null); gl.uniform1i(u.loc, u.unit); }
        continue;
      }
      switch (u.type) {
        case gl.SAMPLER_2D: gl.activeTexture(gl.TEXTURE0 + u.unit); gl.bindTexture(gl.TEXTURE_2D, v); gl.uniform1i(u.loc, u.unit); break;
        case gl.FLOAT: if (typeof v === 'number') gl.uniform1f(u.loc, v); else gl.uniform1fv(u.loc, v); break;
        case gl.INT: case gl.BOOL: if (typeof v === 'number') gl.uniform1i(u.loc, v); else gl.uniform1iv(u.loc, v); break;
        case gl.FLOAT_VEC2: gl.uniform2fv(u.loc, v); break;
        case gl.FLOAT_VEC3: gl.uniform3fv(u.loc, v); break;
        case gl.FLOAT_VEC4: gl.uniform4fv(u.loc, v); break;
        case gl.FLOAT_MAT3: gl.uniformMatrix3fv(u.loc, false, v); break;
        case gl.FLOAT_MAT4: gl.uniformMatrix4fv(u.loc, false, v); break;
        default: break;
      }
    }
  }

  // ---- render targets
  const F16 = [gl.RGBA16F, gl.HALF_FLOAT], F32 = [gl.RGBA32F, gl.FLOAT];
  function makeTarget(formats, linear = []) {
    const t = { fbo: gl.createFramebuffer(), tex: [], formats, linear, w: 0, h: 0 };
    return t;
  }
  function sizeTarget(t, w, h) {
    if (t.w === w && t.h === h) return;
    for (const x of t.tex) gl.deleteTexture(x);
    t.tex = t.formats.map(([internal, type], i) => {
      const x = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, x);
      gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, gl.RGBA, type, null);
      const f = t.linear[i] && (internal !== gl.RGBA32F || floatLinear) ? gl.LINEAR : gl.NEAREST;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return x;
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
    t.tex.forEach((x, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, x, 0));
    gl.drawBuffers(t.tex.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
    const st = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (st !== gl.FRAMEBUFFER_COMPLETE) throw new Error(`restir: framebuffer incomplete (0x${st.toString(16)})`);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    t.w = w; t.h = h;
  }
  const pair = (formats, linear) => [makeTarget(formats, linear), makeTarget(formats, linear)];
  const T = {
    gbuf: pair([F16, F16, F32, F16]),
    ris: makeTarget([F32, F32]),
    spat: pair([F32, F32, F16, F16]),
    tacc: pair([F16, F16, F32, F16]),
    hist: pair([F16, F16]),
    at: pair([F16, F16]),
    resv: makeTarget([F16, F16]),         // resolved illumination of half-resolution lighting (lightScale 0.5)
    comp: makeTarget([F16, F16], [true, false]),
    acc: pair([F32, F16], [true, false]),
    taa: pair([F16, F16], [true, false]),
    bloom: pair([F16], [true]),          // quarter output resolution
    bloomOut: makeTarget([F16], [true]),
  };
  const internalTargets = [...T.gbuf, ...T.tacc, ...T.hist, ...T.at, T.resv, T.comp, ...T.acc];
  const lightTargets = [T.ris, ...T.spat];   // lighting resolution: internal, or half of it (lightScale 0.5)
  let fullW = 4, fullH = 4, iw = 4, ih = 4, lw = 4, lh = 4;
  const lightStep = () => (S.lightScale <= 0.5 && mode !== 'reference' ? 2 : 1);
  const LIGHT_OFFSETS = [[0, 0], [1, 1], [1, 0], [0, 1]];
  let prevLightOffset = [0, 0];

  // ---- lights
  const table = createLightTable(opts.maxLights ?? sceneCfg.maxLights ?? 1024);
  const lightTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, lightTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, table.width, table.rows, 0, gl.RGBA, gl.FLOAT, table.data);
  for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  let lightsDirty = false, lightSnapshot = null;
  function setLights(lights) {
    if (accumulate || mode === 'reference') lightSnapshot = table.data.slice(0, table.count * 16);
    const before = table.count;
    table.set(lights);
    lightsDirty = true;
    if (before !== table.count) needReset = true;   // reservoirs hold light indices
    if (lightSnapshot) {
      let same = before === table.count;
      for (let i = 0; same && i < lightSnapshot.length; i++) if (lightSnapshot[i] !== table.data[i]) same = false;
      if (!same) accN = 0;
      lightSnapshot = null;
    }
  }

  // ---- state
  let frame = 0, accN = 0, needReset = true, lastTime = null, view = 0, ai2 = 0, accLast = null;
  let taaIdx = 0, taaValid = false, geomChanged = false;
  let gi = 0, si = 0, hi = 0, ti = 0, ai = 0;     // current indices of the ping-pong pairs
  let finalRes = null, colorHist = null, histValid = false;
  const prevCam = { pos: [0, 0, 5], rot: [1, 0, 0, 0, 1, 0, 0, 0, 1], tan: 1, jitter: [0, 0], valid: false };
  let grainSeed = 0;
  const tonemap = { v: (opts.tonemap ?? sc.tonemap) === 'neutral' ? 1 : 0 };
  if (opts.lights) setLights(opts.lights);

  // ---- GPU timers: one query per frame. opts.passTimers: the query brackets ONE pass per frame, round-robin over the
  // frame's passes (many queries per frame stall some drivers: seconds per frame on ANGLE/Vulkan); rr.passMs holds each
  // pass name's per-frame cost (mean single invocation x invocations per frame), and onGpuFrame fires once per
  // round-robin cycle with their sum (so a 'frame' of a per-pass bench is a cycle; use the plain mode for totals / p95)
  let gpuMs = null;
  const passMs = {};
  const passTimers = !!opts.passTimers;
  const frameAcc = new Map();   // frame -> { ms, left }
  const rr = {}, syncPx = new Uint8Array(4);
  const timers = createGpuTimers(gl, {
    maxPending: 8,
    onResult(meta, ms) {
      if (meta.pass) {
        const st = passStat[meta.pass] || (passStat[meta.pass] = { sum: 0, n: 0 });
        st.sum += ms; st.n++;
        passMs[meta.pass] = (st.sum / st.n) * (meta.calls || 1);
        if (meta.cycleEnd) {
          let total = 0;
          for (const k of Object.keys(passMs)) total += passMs[k];
          gpuMs = total; rr.onGpuFrame?.(total, meta.frame);
        }
        return;
      }
      const f = frameAcc.get(meta.frame);
      if (f) { f.ms += ms; f.got++; }
      // a frame is complete when all its queries reported; frames that lost one (disjoint) are dropped once a later
      // frame reports
      for (const [k, v] of frameAcc) {
        if (k > meta.frame) break;
        if (v.got >= v.left && v.closed) { frameAcc.delete(k); gpuMs = v.ms; rr.onGpuFrame?.(v.ms, k); } else if (k < meta.frame) frameAcc.delete(k);
      }
    },
  });
  let curFrameAcc = null;
  const passStat = {};
  let passIdx = 0, passSlots = 1, passCalls = {}, passCallsPrev = {};
  function pass(name, p, tgt, vals, w, h) {
    const timed = passTimers && curFrameAcc && passIdx === frame % passSlots;
    if (passTimers) { passIdx++; passCalls[name] = (passCalls[name] || 0) + 1; }
    if (timed) timers.begin({ pass: name, frame, calls: passCallsPrev[name] || 1, cycleEnd: frame % passSlots === passSlots - 1 });
    gl.bindFramebuffer(gl.FRAMEBUFFER, tgt ? tgt.fbo : null);
    gl.viewport(0, 0, w, h);
    gl.useProgram(p.prog);
    setUniforms(p, vals);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (timed) timers.end();
  }

  // ---- configuration -> programs
  function config() {
    const ref = mode === 'reference';
    const area = ref || S.shadows === 'area';
    const unbiased = !ref && mode === 'restir' && S.bias === 'unbiased';
    const plain = ref || mode === 'plain';
    const d = {};
    if (area) d.RESTIR_AREA = 1;
    const list = { gbuffer: program(`gbuffer:${S.aoTaps}`, () => buildRestirSceneFragment(sm, 'gbuffer', { ENGINE_AO_TAPS: S.aoTaps })) };
    if (plain) list.spatial = program(`plain:${area}`, () => buildRestirSceneFragment(sm, 'spatial', { ...d, RESTIR_PLAIN: 1 }));
    else {
      const du = unbiased ? { ...d, RESTIR_UNBIASED: 1 } : d;
      list.ris = program(`ris:${area}:${unbiased}:${S.initVis ? 1 : 0}`, () => buildRestirSceneFragment(sm, 'ris', S.initVis ? { ...du, RESTIR_INIT_VIS: 1 } : du));
      list.spatial = program(`spatial:${area}:${unbiased}`, () => buildRestirSceneFragment(sm, 'spatial', du));
    }
    const half = lightStep() === 2;
    if (half) list.resolve = program(`resolve:${area}`, () => buildRestirSceneFragment(sm, 'resolve', d));
    const denoise = !ref && !!S.denoise;
    if (denoise) {
      list.temporal = program('temporal', restirTemporalFragment);
      if (S.atrous > 0) list.atrous = program(`atrous:${S.atrousRadius}`, () => restirAtrousFragment(S.atrousRadius));
    }
    list.compose = program('compose', restirComposeFragment);
    const acc = ref || accumulate;
    const taa = !acc && !!S.taa;
    if (taa) list.taa = program('taa', restirTaaFragment);
    list.display = program('display', restirDisplayFragment);
    const bloom = S.bloom > 0 && view === 0;
    if (bloom) {
      list.bloomDown = program('bloomDown', restirBloomDownFragment);
      list.bloomBlur = program('bloomBlur', restirBloomBlurFragment);
      list.bloomAdd = program('bloomAdd', restirBloomAddFragment);
    }
    return { ref, area, plain, half, denoise, acc, taa, bloom, list };
  }
  const compile = () => { config(); };
  const isReady = () => Object.values(config().list).every(programDone);

  function resize(w, h) {
    const c = gl.canvas;
    w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
    if (c && (c.width !== w || c.height !== h)) { c.width = w; c.height = h; }
    fullW = w; fullH = h;
    applySize();
  }
  function applySize() {
    const w = Math.max(1, Math.round(fullW * S.scale)), h = Math.max(1, Math.round(fullH * S.scale));
    if (w !== iw || h !== ih || T.comp.w !== w) { iw = w; ih = h; for (const t of internalTargets) sizeTarget(t, iw, ih); needReset = true; }
    const ls = lightStep(), w2 = Math.ceil(iw / ls), h2 = Math.ceil(ih / ls);
    if (w2 !== lw || h2 !== lh || T.ris.w !== w2) { lw = w2; lh = h2; for (const t of lightTargets) sizeTarget(t, lw, lh); needReset = true; }
    if (T.taa[0].w !== fullW || T.taa[0].h !== fullH) { for (const t of T.taa) sizeTarget(t, fullW, fullH); needReset = true; }
    const bw = Math.max(1, Math.ceil(fullW / 4)), bh = Math.max(1, Math.ceil(fullH / 4));
    for (const t of T.bloom) sizeTarget(t, bw, bh);
    sizeTarget(T.bloomOut, fullW, fullH);
  }
  function refresh() { S = resolveRestirSettings(quality, sceneCfg, opts, overrides); applySize(); accN = 0; }

  function setCamera(cam) {
    let pos, rot, fov;
    if (cam.isCamera) {
      cam.updateMatrixWorld();
      const e = cam.matrixWorld.elements;
      pos = [e[12], e[13], e[14]]; rot = [e[0], e[1], e[2], e[4], e[5], e[6], e[8], e[9], e[10]]; fov = cam.fov;
    } else {
      pos = cam.pos; fov = cam.fov ?? 35;
      if (cam.rot) rot = Array.from(cam.rot);
      else {
        const back = unit(sub(pos, cam.target || [0, 0, 0]));
        const right = unit(cross(cam.up || [0, 1, 0], back)), up = cross(back, right);
        rot = [...right, ...up, ...back];
      }
    }
    const tan = Math.tan((fov * Math.PI) / 360);
    let ch = tan !== U.uTanHalfFov;
    for (let i = 0; i < 3; i++) if (pos[i] !== U.uCamPos[i]) ch = true;
    for (let i = 0; i < 9; i++) if (rot[i] !== U.uCamRot[i]) ch = true;
    if (!ch) return false;
    U.uCamPos = pos.slice(); U.uCamRot = rot; U.uTanHalfFov = tan;
    accN = 0;
    return true;
  }
  function setTime(t) { t = Number(t) || 0; if (t !== U.iTime) { U.iTime = t; accN = 0; geomChanged = true; } }
  function setParams(obj = {}) {
    for (const [k, v] of Object.entries(obj)) {
      if (!sm.definition.parameterMap[k] || !(k in U)) continue;
      const val = typeof v === 'boolean' ? (v ? 1 : 0) : v;
      if (Array.isArray(val)) { U[k] = val.slice(); accN = 0; geomChanged = true; }
      else if (Number.isFinite(+val) && +val !== U[k]) { U[k] = +val; accN = 0; geomChanged = true; }
    }
  }
  function setUniform(name, value) {
    const d = extraUniforms[name];
    if (!d) throw new Error(`restir: setUniform: "${name}" is not declared in scene.uniforms`);
    if (typeof U[name] === 'number') U[name] = d.type === 'int' ? Math.round(+value) : +value;
    else U[name].set(ArrayBuffer.isView(value) ? value : Array.isArray(value) ? value.flat(2) : [value.x, value.y, value.z, value.w].filter((x) => x != null));
    accN = 0; geomChanged = true;
  }

  function render() {
    const cfg = config();
    if (!Object.values(cfg.list).every(programDone)) return false;
    const P = cfg.list;
    if (T.ris.w !== Math.ceil(iw / lightStep())) applySize();   // a mode switch can change the lighting resolution
    timers.poll();
    if (lightsDirty) {
      gl.bindTexture(gl.TEXTURE_2D, lightTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, table.width, table.rows, gl.RGBA, gl.FLOAT, table.data);
      lightsDirty = false;
    }
    gl.bindVertexArray(vao);
    gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST); gl.disable(gl.SCISSOR_TEST);
    // camera cut: more than ~25 degrees between two frames restarts every history
    const b0 = prevCam.rot, b1 = U.uCamRot;
    if (prevCam.valid && b0[6] * b1[6] + b0[7] * b1[7] + b0[8] * b1[8] < 0.9) needReset = true;
    if (!prevCam.valid) needReset = true;
    const reset = needReset;
    if (reset) { histValid = false; taaValid = false; accN = 0; finalRes = null; colorHist = null; }
    // jitter: Halton (2, 3); a 16-frame cycle under TAA, a long sequence when frames are averaged
    const jit = cfg.acc ? [halton(accN + 1, 2) - 0.5, halton(accN + 1, 3) - 0.5]
      : cfg.taa ? [halton((taaIdx % 16) + 1, 2) - 0.5, halton((taaIdx % 16) + 1, 3) - 0.5] : [0, 0];
    taaIdx++;
    U.uRes = [iw, ih]; U.uJitter = jit; U.uFrame = frame & 0x3fffffff; U.uSeed = (frame * 0.618034) % 1;
    U.uMaxSteps = Math.max(16, Math.min(S.steps, capSteps)); U.uShadowSteps = Math.max(8, Math.min(S.shadowSteps, capShadow));
    U.uStochastic = cfg.area ? 1 : 0;
    U.uRestirDt = lastTime == null ? 0 : U.iTime - lastTime;
    const lightOffset = cfg.half ? LIGHT_OFFSETS[frame & 3] : [0, 0];
    U.uLightStep = cfg.half ? 2 : 1; U.uLightOffset = lightOffset; U.uPrevLightOffset = prevLightOffset;
    U.uShadowMinContribution = cfg.ref ? 0 : S.shadowMinContribution;
    if (reset) { prevCam.pos = U.uCamPos; prevCam.rot = U.uCamRot; prevCam.tan = U.uTanHalfFov; prevCam.jitter = jit; }
    U.uPrevCamPos = prevCam.pos; U.uPrevCamRot = prevCam.rot; U.uPrevTanHalfFov = prevCam.tan; U.uPrevJitter = prevCam.jitter;
    const meta = { frame };
    curFrameAcc = { ms: 0, left: passTimers ? 0 : 1, got: 0, closed: false };
    frameAcc.set(frame, curFrameAcc);
    if (!passTimers) timers.begin(meta);
    passIdx = 0; passCalls = {};
    if (frameAcc.size > 64) frameAcc.delete(frameAcc.keys().next().value);

    // ---- G-buffer
    const g = T.gbuf[gi], gp = T.gbuf[1 - gi];
    pass('gbuffer', P.gbuffer, g, {}, iw, ih);
    const G = { uG0: g.tex[0], uG1: g.tex[1], uG2: g.tex[2], uG3: g.tex[3], uPG1: gp.tex[1], uPG2: gp.tex[2], uLights: lightTex, uLightCount: table.count };
    // ---- reservoirs
    let lit;
    const radius = S.spatialRadius * (ih / 1080) / U.uLightStep;   // in lighting pixels
    if (cfg.plain) {
      lit = T.spat[si];
      pass('light', P.spatial, lit, { ...G, uPlainSamples: cfg.ref ? S.refSamples : S.plainSamples, uPlainCandidates: cfg.ref ? S.refCandidates : 1, uFinal: 1, uSpatialSamples: 0, uSpatialRadius: 0, uIllumClamp: cfg.ref ? 1e6 : S.fireflyClamp }, lw, lh);
      finalRes = null;
    } else {
      const pr = finalRes || T.spat[si];   // (no history: any texture that is not this pass's target; never sampled)
      pass('ris', P.ris, T.ris, { ...G, uPRes0: pr.tex[0], uPRes1: pr.tex[1],
        uCandidates: S.candidates, uMCap: S.mCap, uTemporal: S.temporal && finalRes && !reset ? 1 : 0 }, lw, lh);
      let src = T.ris;
      const n = S.spatialSamples > 0 ? S.spatialPasses : 1;
      for (let k = 0; k < n; k++) {
        const dst = T.spat[si];
        pass(k === n - 1 ? 'spatial' : 'spatial0', P.spatial, dst, { ...G, uRes0: src.tex[0], uRes1: src.tex[1], uSpatialSamples: S.spatialSamples,
          uSpatialRadius: Math.max(2, radius), uFinal: k === n - 1 ? 1 : 0, uPlainSamples: 1, uPlainCandidates: 1, uIllumClamp: accumulate ? 1e6 : S.fireflyClamp }, lw, lh);
        src = dst; if (k < n - 1) si = 1 - si;
      }
      lit = src; finalRes = src;
    }
    si = 1 - si;
    // ---- denoiser
    let dif = lit.tex[2], spc = lit.tex[3];
    if (cfg.half) {
      // full-resolution illumination from the half-resolution reservoirs (re-shaded per pixel; 'plain': interpolated)
      pass('resolve', P.resolve, T.resv, { ...G, uRes0: lit.tex[0], uRes1: lit.tex[1], uLDif: lit.tex[2], uLSpc: lit.tex[3],
        uReshade: cfg.plain ? 0 : 1, uResolveTaps: S.resolveTaps, uIllumClamp: cfg.ref || accumulate ? 1e6 : S.fireflyClamp }, iw, ih);
      dif = T.resv.tex[0]; spc = T.resv.tex[1];
    }
    let aux = dif;
    if (cfg.denoise) {
      const tc = T.tacc[ti], tp = T.tacc[1 - ti];
      pass('temporal', P.temporal, tc, { ...G, uDif: dif, uSpc: spc, uHDif: colorHist ? colorHist[0] : dif, uHSpc: colorHist ? colorHist[1] : spc,
        uHMom: tp.tex[2], uHLen: tp.tex[3], uMaxHistory: S.maxHistory, uClampK: S.clampK, uReset: histValid && colorHist ? 0 : 1 }, iw, ih);
      dif = tc.tex[0]; spc = tc.tex[1]; aux = tc.tex[3];
      colorHist = [dif, spc];
      for (let k = 0; k < S.atrous; k++) {
        const dst = k === 0 ? T.hist[hi] : T.at[ai];
        pass('atrous', P.atrous, dst, { ...G, uDif: dif, uSpc: spc, uStep: 1 << k, uSigmaL: S.sigmaL, uSigmaN: S.sigmaN, uSigmaZ: S.sigmaZ }, iw, ih);
        dif = dst.tex[0]; spc = dst.tex[1];
        if (k === 0) { colorHist = [dif, spc]; hi = 1 - hi; } else ai = 1 - ai;
      }
      ti = 1 - ti; histValid = true;
    } else { histValid = false; colorHist = null; }
    // ---- compose (+ frame averaging)
    let shown;
    grainSeed = (grainSeed + 1) % 1024;
    const grain = opts.grain ?? sceneCfg.grain ?? 0.02;
    if (cfg.acc) {
      const dst = T.acc[accN % 2 === 0 ? 0 : 1], src = T.acc[accN % 2 === 0 ? 1 : 0];
      accN++;
      pass('compose', P.compose, dst, { ...G, uDif: dif, uSpc: spc, uAux: aux, uPrevAcc: src.tex[0], uAccBlend: 1 / accN, uGrain: 0, uView: view }, iw, ih);
      shown = dst; accLast = dst;
    } else {
      pass('compose', P.compose, T.comp, { ...G, uDif: dif, uSpc: spc, uAux: aux, uPrevAcc: T.acc[0].tex[0], uAccBlend: 1, uGrain: grain, uView: view }, iw, ih);
      shown = T.comp;
      if (cfg.taa) {
        const hr = T.taa[1 - ai2], hw = T.taa[ai2];
        pass('taa', P.taa, hw, { uCur: T.comp.tex[0], uCurAux: T.comp.tex[1], uHist: hr.tex[0], uHistAux: hr.tex[1], uCurSize: [iw, ih],
          uOutRes: [fullW, fullH], uJitter: jit, uMode: taaValid ? 0 : 1, uFeedback: S.taaFeedback ?? 0.9, uClipWiden: geomChanged ? 0 : 1,
          uAspect: fullW / fullH, uPrevAspect: fullW / fullH }, fullW, fullH);
        ai2 = 1 - ai2; taaValid = true; shown = hw;
      } else taaValid = false;
    }
    // ---- bloom: bright pass at quarter resolution, separable blur, added before the display pass's tonemap
    if (cfg.bloom) {
      const [b0, b1] = T.bloom;
      const uvMax = [1 - 0.5 / shown.w, 1 - 0.5 / shown.h];
      const step = Math.max(0.5, (S.bloomRadius * (fullH / 1080)) / 4 / 2.5);   // texels between taps (sigma = 2.5 taps)
      pass('bloom', P.bloomDown, b0, { uSrc: shown.tex[0], uSrcTexel: [1 / shown.w, 1 / shown.h], uDstRes: [b0.w, b0.h], uUvMax: uvMax, uThreshold: S.bloomThreshold }, b0.w, b0.h);
      pass('bloom', P.bloomBlur, b1, { uSrc: b0.tex[0], uDstRes: [b0.w, b0.h], uDir: [step / b0.w, 0] }, b0.w, b0.h);
      pass('bloom', P.bloomBlur, b0, { uSrc: b1.tex[0], uDstRes: [b0.w, b0.h], uDir: [0, step / b0.h] }, b0.w, b0.h);
      pass('bloom', P.bloomAdd, T.bloomOut, { uSrc: shown.tex[0], uGlow: b0.tex[0], uOutRes: [fullW, fullH], uUvMax: uvMax, uStrength: S.bloom }, fullW, fullH);
      shown = T.bloomOut;
    }
    pass('display', P.display, null, { uAccum: shown.tex[0], uUvScale: [1, 1], uUvMax: [1 - 0.5 / shown.w, 1 - 0.5 / shown.h], uOutRes: [fullW, fullH],
      uGrainSeed: cfg.acc ? 0 : grainSeed, uTonemap: tonemap.v }, fullW, fullH);
    if (!passTimers) timers.end();
    else { if (passIdx !== passSlots) for (const k of Object.keys(passMs)) if (!passCalls[k]) { delete passMs[k]; delete passStat[k]; }
      passSlots = Math.max(1, passIdx); passCallsPrev = passCalls; }
    curFrameAcc.closed = true; curFrameAcc = null;
    // ---- next frame
    prevCam.pos = U.uCamPos; prevCam.rot = U.uCamRot; prevCam.tan = U.uTanHalfFov; prevCam.jitter = jit; prevCam.valid = true;
    prevLightOffset = lightOffset;
    lastTime = U.iTime; gi = 1 - gi; needReset = false; geomChanged = false; frame++;
    return true;
  }

  function readAccumulation() {
    if (!accLast) return null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, accLast.fbo);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    const data = new Float32Array(iw * ih * 4);
    gl.readPixels(0, 0, iw, ih, gl.RGBA, gl.FLOAT, data);
    return { w: iw, h: ih, data };
  }

  Object.assign(rr, {
    gl, gpuInfo, definition: sm.definition, model: sm, timerQueries: timers.supported,
    setLights, setCamera, setTime, setParams, setUniform, resize, render, compile, readAccumulation,
    reset() { needReset = true; },
    set(o = {}) { Object.assign(overrides, o); refresh(); return S; },
    setQuality(q) { quality = normalizeRestirQuality(q); refresh(); needReset = true; return quality; },
    setMode(m) { if (RESTIR_MODES.includes(m) && m !== mode) { mode = m; applySize(); accN = 0; needReset = true; } return mode; },
    setTonemap(name) { tonemap.v = name === 'neutral' ? 1 : 0; },
    // wait for the GPU: a 1-pixel read-back (gl.finish() alone does not block in browsers)
    sync() { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, syncPx); },
    dispose() {
      timers.dispose();
      for (const t of [...internalTargets, ...lightTargets, ...T.taa, ...T.bloom, T.bloomOut]) { for (const x of t.tex) gl.deleteTexture(x); gl.deleteFramebuffer(t.fbo); }
      for (const p of programs.values()) { gl.deleteProgram(p.prog); gl.deleteShader(p.fs); }
      if (vs) gl.deleteShader(vs);
      gl.deleteTexture(lightTex); gl.deleteBuffer(vbo); gl.deleteVertexArray(vao);
    },
  });
  Object.defineProperties(rr, {
    ready: { get: isReady },
    quality: { get: () => quality },
    mode: { get: () => mode },
    settings: { get: () => S },
    accumulate: { get: () => accumulate, set(v) { v = !!v; if (v !== accumulate) { accumulate = v; accN = 0; needReset = true; } } },
    view: { get: () => view, set(v) { view = Math.max(0, Math.min(7, v | 0)); accN = 0; } },
    gpuMs: { get: () => gpuMs },
    passMs: { get: () => passMs },
    compileMs: { get: () => compileMs },
    frame: { get: () => frame },
    accumulated: { get: () => accN },
    lightCount: { get: () => table.count },
    info: { get: () => ({ quality, mode, settings: S, internal: { w: iw, h: ih }, lighting: { w: lw, h: lh }, output: { w: fullW, h: fullH }, lights: table.count, frame, accumulated: accN, gpu: gpuInfo.short }) },
  });
  const c = gl.canvas;
  resize(opts.width ?? c?.width ?? 4, opts.height ?? c?.height ?? 4);
  return rr;
}
