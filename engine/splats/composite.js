// Depth composite of screen-space Gaussian quads over an SDF raymarch.
// The SDF renderer (opts.depthExport) keeps linear colour and hit distance. This pass:
//   1. sorts splats front-to-back (worker radix by default, sync on the first frame and for shots,
//      optional GPU bitonic),
//   2. draws one quad per visible gaussian (EWA 2D covariance, not a scene mesh),
//   3. discards fragments behind the SDF hit,
//   4. accumulates premultiplied colour front-to-back,
//   5. composites over the SDF colour and tonemaps with the engine's display curve.
// A scene that never constructs a compositor pays nothing.

import { createGpuTimers } from '../render/gpu.js';
import { SPLAT_VERT, SPLAT_FRAG, COMBINE_VERT, COMBINE_FRAG } from './splat.glsl.js';
import { packData, packSh, TEX_W } from './pack.js';
import { createSorter } from './sort.js';
import { splatPreset } from './presets.js';
import { makeTransform } from './transform.js';
import { createGpuSorter } from './gpu-sort.js';

function dataTexture(THREE, packed) {
  const tex = new THREE.DataTexture(packed.data, packed.width, packed.height, THREE.RGBAFormat, THREE.FloatType);
  tex.magFilter = THREE.NearestFilter;
  tex.minFilter = THREE.NearestFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

function dummyTex(THREE) {
  const tex = new THREE.DataTexture(new Float32Array([0, 0, 0, 0]), 1, 1, THREE.RGBAFormat, THREE.FloatType);
  tex.magFilter = THREE.NearestFilter;
  tex.minFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

function f32copy(a) {
  if (!a) return new Float32Array(0);
  const b = new Float32Array(a.length);
  b.set(a);
  return b;
}

function cameraState(camera) {
  if (camera && camera.matrixWorld) {
    camera.updateMatrixWorld();
    const e = camera.matrixWorld.elements;
    return {
      pos: [e[12], e[13], e[14]],
      right: [e[0], e[1], e[2]],
      up: [e[4], e[5], e[6]],
      back: [e[8], e[9], e[10]],
      tan: Math.tan((camera.fov * Math.PI) / 360),
      aspect: camera.aspect || 1,
    };
  }
  return camera;
}

function moved(a, b) {
  if (!a || !b) return true;
  let d = 0;
  for (let i = 0; i < 3; i++) d += (a.pos[i] - b.pos[i]) ** 2;
  if (d > 4e-6) return true;
  const dot = a.back[0] * b.back[0] + a.back[1] * b.back[1] + a.back[2] * b.back[2];
  if (dot < 0.9999) return true;
  if (Math.abs(a.tan - b.tan) > 1e-5 || Math.abs(a.aspect - b.aspect) > 1e-5) return true;
  return false;
}

function plainTransform(tr) {
  return {
    scale: tr.scale.slice(),
    rotation: tr.rotation.slice(),
    translation: tr.translation.slice(),
    frame: tr.frame,
  };
}

export function createSplatCompositor(THREE, renderer, opts = {}) {
  const gl = renderer.getContext();
  gl.getExtension('EXT_color_buffer_float');
  gl.getExtension('EXT_color_buffer_half_float');
  const floatBlend = !!gl.getExtension('EXT_float_blend');

  const preset0 = splatPreset(opts.preset || 'high', opts);
  let preset = preset0;
  let sortMode = opts.sort || preset.sort || 'worker';
  let sortHoldMs = preset.sortHoldMs | 0;
  let transform = opts.transform || makeTransform();
  let cloud = null;

  const sorter = createSorter();
  const gpuSort = createGpuSorter(THREE, renderer);
  let worker = null;
  try {
    worker = new Worker(new URL('./sort.worker.js', import.meta.url), { type: 'module' });
  } catch (err) {
    console.warn('splat sort worker unavailable, using the main thread', err);
  }

  const blank = dummyTex(THREE);
  let dataTex = blank;
  let shTex = blank;
  let orderTex = blank;
  let gpuOrderTex = null;
  let orderSource = 'cpu';
  let drawn = 0;
  let shDegree = 0;
  let haveOrder = false;
  let needsRedraw = true;
  let sortGen = 0;
  let inflight = false;
  let pending = null;
  let lastCam = null;
  let lastSortAt = 0;
  let gpuMs = null;
  let lastGpuMs = null;
  let gpuSeq = 0;

  const timers = createGpuTimers(gl, {
    onResult(_meta, ms) {
      lastGpuMs = ms;
      gpuSeq++;
      gpuMs = gpuMs == null ? ms : gpuMs + (ms - gpuMs) * 0.3;
      stats.gpuMs = lastGpuMs;
    },
  });

  const stats = {
    count: 0, drawn: 0, sortMs: 0, sortMode, preset: preset.name, gpuMs: null, shDegree: 0, floatBlend,
  };

  const splatU = {
    uData: { value: blank }, uOrder: { value: blank }, uSh: { value: blank },
    uCount: { value: 0 }, uTexW: { value: TEX_W }, uShDegree: { value: 0 }, uShTexels: { value: 0 },
    uCamPos: { value: new THREE.Vector3() }, uCamRot: { value: new THREE.Matrix3() },
    uTanHalfFov: { value: 0.5 }, uAspect: { value: 1 }, uRes: { value: new THREE.Vector2(1, 1) },
    uScale: { value: new THREE.Vector3(1, 1, 1) }, uRot: { value: new THREE.Vector4(0, 0, 0, 1) },
    uTrans: { value: new THREE.Vector3() },
    uSigma: { value: preset.sigma }, uMaxRadius: { value: preset.maxRadius }, uLowPass: { value: 0.3 },
    uDepth: { value: blank }, uFull: { value: new THREE.Vector2(1, 1) }, uView: { value: new THREE.Vector2(1, 1) },
    uDepthBias: { value: preset.depthBias }, uDepthSlope: { value: preset.depthSlope },
    uExposure: { value: 1 },
  };
  const combineU = {
    uSplat: { value: blank }, uSdf: { value: blank },
    uFull: { value: new THREE.Vector2(1, 1) }, uView: { value: new THREE.Vector2(1, 1) },
    uTonemap: { value: 0 }, uVignette: { value: 0 }, uGrainSeed: { value: 0 },
  };
  const matBase = { glslVersion: THREE.GLSL3, depthTest: false, depthWrite: false, side: THREE.DoubleSide };
  const splatMat = new THREE.RawShaderMaterial({
    ...matBase,
    vertexShader: SPLAT_VERT,
    fragmentShader: SPLAT_FRAG,
    uniforms: splatU,
    transparent: true,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneMinusDstAlphaFactor,
    blendDst: THREE.OneFactor,
    blendSrcAlpha: THREE.OneMinusDstAlphaFactor,
    blendDstAlpha: THREE.OneFactor,
    blendEquation: THREE.AddEquation,
    blendEquationAlpha: THREE.AddEquation,
    premultipliedAlpha: false,
  });
  const combineMat = new THREE.RawShaderMaterial({
    ...matBase,
    vertexShader: COMBINE_VERT,
    fragmentShader: COMBINE_FRAG,
    uniforms: combineU,
    blending: THREE.NoBlending,
  });

  const quad = new Float32Array([
    -1, -1, 0, 1, -1, 0, 1, 1, 0,
    -1, -1, 0, 1, 1, 0, -1, 1, 0,
  ]);
  const instGeo = new THREE.InstancedBufferGeometry();
  instGeo.setAttribute('position', new THREE.BufferAttribute(quad, 3));
  instGeo.instanceCount = 0;
  const splatMesh = new THREE.Mesh(instGeo, splatMat);
  splatMesh.frustumCulled = false;
  const splatScene = new THREE.Scene();
  splatScene.add(splatMesh);

  const tri = new THREE.BufferGeometry();
  tri.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  const combineMesh = new THREE.Mesh(tri, combineMat);
  combineMesh.frustumCulled = false;
  const combineScene = new THREE.Scene();
  combineScene.add(combineMesh);
  const dummyCam = new THREE.Camera();
  const clearColor = new THREE.Color();

  let splatRT = null;
  let splatType = THREE.HalfFloatType;

  function makeRT(w, h, type) {
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type, format: THREE.RGBAFormat,
      depthBuffer: false, stencilBuffer: false,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      generateMipmaps: false,
    });
    renderer.setRenderTarget(rt);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    renderer.setRenderTarget(null);
    if (!ok) { rt.dispose(); return null; }
    return rt;
  }

  function ensureSplatTarget(w, h) {
    if (splatRT && splatRT.width === w && splatRT.height === h) return splatRT;
    splatRT?.dispose();
    splatRT = null;
    // Float targets need EXT_float_blend for front-to-back accumulation. Without it, an 8-bit
    // target still blends (highlights above 1 clip). Half-float is tried first when blending works.
    const types = floatBlend
      ? [THREE.HalfFloatType, THREE.FloatType, THREE.UnsignedByteType]
      : [THREE.UnsignedByteType];
    for (const type of types) {
      const rt = makeRT(w, h, type);
      if (rt) { splatRT = rt; splatType = type; break; }
    }
    if (!splatRT) throw new Error('splat: no colour target');
    stats.floatBlend = floatBlend && splatType !== THREE.UnsignedByteType;
    return splatRT;
  }

  function applyTransform() {
    splatU.uScale.value.set(transform.scale[0], transform.scale[1], transform.scale[2]);
    splatU.uRot.value.set(transform.rotation[0], transform.rotation[1], transform.rotation[2], transform.rotation[3]);
    splatU.uTrans.value.set(transform.translation[0], transform.translation[1], transform.translation[2]);
  }
  applyTransform();

  function applyPresetNumbers() {
    splatU.uSigma.value = preset.sigma;
    splatU.uMaxRadius.value = preset.maxRadius;
    splatU.uDepthBias.value = preset.depthBias;
    splatU.uDepthSlope.value = preset.depthSlope;
    sortHoldMs = preset.sortHoldMs | 0;
    stats.preset = preset.name;
    if (!opts.sort) sortMode = preset.sort || sortMode;
    stats.sortMode = sortMode;
  }
  applyPresetNumbers();

  function uploadOrder(order, count) {
    const n = count | 0;
    const h = Math.max(1, Math.ceil(Math.max(n, 1) / TEX_W));
    const data = new Float32Array(TEX_W * h * 4);
    for (let i = 0; i < n; i++) data[i * 4] = order[i];
    if (orderTex && orderTex !== blank) orderTex.dispose();
    orderTex = dataTexture(THREE, { data, width: TEX_W, height: h });
    orderSource = 'cpu';
    drawn = n;
    haveOrder = true;
    needsRedraw = true;
    stats.drawn = n;
  }

  function postCloud() {
    if (!worker || !cloud) return;
    const pos = f32copy(cloud.pos), scale = f32copy(cloud.scale), rot = f32copy(cloud.rot);
    worker.postMessage({ type: 'cloud', pos, scale, rot, count: cloud.count | 0 }, [pos.buffer, scale.buffer, rot.buffer]);
  }

  if (worker) {
    worker.onmessage = (e) => {
      const m = e.data;
      if (!m || m.type !== 'order') return;
      inflight = false;
      if (m.gen !== sortGen) { pump(); return; }
      stats.sortMs = m.ms;
      uploadOrder(m.order, m.count);
      pump();
    };
    worker.onerror = (e) => {
      console.warn('splat sort worker failed', e.message || e);
      worker = null;
      inflight = false;
    };
  }

  function pump() {
    if (pending && !inflight && worker) {
      const cam = pending;
      pending = null;
      requestSort(cam, { force: true });
    }
  }

  function requestSort(cam, { force = false } = {}) {
    if (!cloud || sortMode === 'gpu' || sortMode === 'sync') return;
    const now = performance.now();
    if (!force && haveOrder && !moved(lastCam, cam)) return;
    // sortHoldMs coalesces tiny camera motion so a draft preset does not re-sort every frame.
    if (!force && haveOrder && sortHoldMs > 0 && (now - lastSortAt) < sortHoldMs) return;
    if (!worker) { sortSync(cam); return; }
    if (inflight) { pending = cam; return; }
    inflight = true;
    sortGen++;
    lastCam = cam;
    lastSortAt = now;
    worker.postMessage({ type: 'sort', transform: plainTransform(transform), camera: cam, gen: sortGen });
  }

  function sortSync(camera) {
    if (!cloud) return { order: new Uint32Array(0), count: 0 };
    const cam = cameraState(camera);
    const t0 = performance.now();
    const r = sorter.sort(cloud, transform, cam);
    stats.sortMs = performance.now() - t0;
    sortGen++;
    inflight = false;
    pending = null;
    uploadOrder(r.order, r.count);
    lastCam = cam;
    lastSortAt = performance.now();
    return r;
  }

  function gpuSortNow(cam) {
    if (!gpuSort.supported) return false;
    const tex = gpuSort.sort({ dataTex, count: cloud.count, transform, camera: cam });
    if (!tex) return false;
    gpuOrderTex = tex;
    orderSource = 'gpu';
    drawn = cloud.count | 0;
    haveOrder = true;
    lastCam = cam;
    stats.drawn = drawn;
    needsRedraw = true;
    return true;
  }

  function setCloud(next) {
    cloud = next;
    if (dataTex !== blank) dataTex.dispose();
    const packed = packData(next);
    dataTex = dataTexture(THREE, packed);
    splatU.uData.value = dataTex;
    const sh = packSh(next, preset.shDegree | 0);
    if (shTex !== blank) shTex.dispose();
    if (sh) {
      shTex = dataTexture(THREE, sh);
      shDegree = sh.degree;
      splatU.uSh.value = shTex;
      splatU.uShTexels.value = sh.texelsPer;
    } else {
      shTex = blank;
      shDegree = 0;
      splatU.uSh.value = blank;
      splatU.uShTexels.value = 0;
    }
    splatU.uShDegree.value = shDegree;
    stats.count = next.count | 0;
    stats.shDegree = shDegree;
    haveOrder = false;
    lastCam = null;
    needsRedraw = true;
    sortGen++;
    postCloud();
  }

  function setTransform(next) {
    transform = next || makeTransform();
    applyTransform();
    haveOrder = false;
    lastCam = null;
    needsRedraw = true;
  }

  function setPreset(next) {
    const prevDeg = preset.shDegree | 0;
    preset = typeof next === 'string' ? splatPreset(next) : splatPreset(next?.name || preset.name, next || {});
    applyPresetNumbers();
    if (cloud && (preset.shDegree | 0) !== prevDeg) setCloud(cloud);
    needsRedraw = true;
  }

  function setSort(mode) {
    if (mode) sortMode = mode;
    stats.sortMode = sortMode;
    haveOrder = false;
    lastCam = null;
    needsRedraw = true;
  }

  function ensureOrder(cam) {
    if (sortMode === 'gpu') {
      if (!haveOrder || moved(lastCam, cam)) {
        if (!gpuSortNow(cam)) sortSync(cam);
      }
      return;
    }
    if (sortMode === 'sync') {
      if (!haveOrder || moved(lastCam, cam)) sortSync(cam);
      return;
    }
    if (!haveOrder) sortSync(cam);
    else requestSort(cam);
  }

  function composite(exp, camera, { exposure, vignette = 0, grainSeed = 0 } = {}) {
    timers.poll();
    if (!exp || !cloud || !exp.color || !exp.depth) return false;
    const w = exp.fullW | 0, h = exp.fullH | 0;
    if (w < 1 || h < 1) return false;
    const cam = cameraState(camera);
    ensureSplatTarget(w, h);
    const ac = renderer.autoClear;
    renderer.getClearColor(clearColor);
    const clearAlpha = renderer.getClearAlpha();
    renderer.autoClear = false;
    timers.begin('splat');
    try {
      ensureOrder(cam);
      splatU.uOrder.value = orderSource === 'gpu' && gpuOrderTex ? gpuOrderTex : orderTex;
      splatU.uCount.value = drawn;
      splatU.uCamPos.value.set(cam.pos[0], cam.pos[1], cam.pos[2]);
      const r = cam.right, u = cam.up, b = cam.back;
      splatU.uCamRot.value.set(r[0], u[0], b[0], r[1], u[1], b[1], r[2], u[2], b[2]);
      splatU.uTanHalfFov.value = cam.tan;
      splatU.uAspect.value = cam.aspect;
      splatU.uRes.value.set(w, h);
      splatU.uDepth.value = exp.depth;
      splatU.uFull.value.set(w, h);
      splatU.uView.value.set(exp.viewW, exp.viewH);
      splatU.uExposure.value = exposure != null ? exposure : exp.exposure;
      combineU.uSplat.value = splatRT.texture;
      combineU.uSdf.value = exp.color;
      combineU.uFull.value.set(w, h);
      combineU.uView.value.set(exp.viewW, exp.viewH);
      combineU.uTonemap.value = exp.tonemap | 0;
      combineU.uVignette.value = vignette;
      combineU.uGrainSeed.value = grainSeed;
      instGeo.instanceCount = Math.max(0, drawn | 0);
      renderer.setRenderTarget(splatRT);
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, false, false);
      if (drawn > 0) renderer.render(splatScene, dummyCam);
      renderer.setRenderTarget(null);
      renderer.render(combineScene, dummyCam);
    } finally {
      timers.end();
      renderer.setRenderTarget(null);
      renderer.setClearColor(clearColor, clearAlpha);
      renderer.autoClear = ac;
    }
    needsRedraw = false;
    stats.drawn = drawn;
    stats.count = cloud.count | 0;
    stats.sortMode = sortMode;
    return true;
  }

  function poll() { timers.poll(); }

  function resize() { /* the target follows depthExport().fullW/fullH */ }

  function dispose() {
    timers.dispose();
    worker?.terminate();
    gpuSort.dispose();
    if (dataTex !== blank) dataTex.dispose();
    if (shTex !== blank) shTex.dispose();
    if (orderTex !== blank) orderTex.dispose();
    blank.dispose();
    splatRT?.dispose();
    splatMat.dispose();
    combineMat.dispose();
    instGeo.dispose();
    tri.dispose();
  }

  return {
    setCloud, setTransform, setPreset, setSort, composite, sortSync, resize, dispose, poll,
    get needsRedraw() { return needsRedraw; },
    get stats() { return stats; },
    get gpuMs() { return lastGpuMs; },
    get gpuSeq() { return gpuSeq; },
    get preset() { return preset; },
    get transform() { return transform; },
    get sortMode() { return sortMode; },
  };
}
