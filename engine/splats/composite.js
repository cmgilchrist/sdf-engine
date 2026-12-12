// Depth composite of screen-space Gaussian quads over an SDF raymarch.
// The SDF renderer (opts.depthExport) keeps linear colour and hit distance. This pass:
//   1. sorts splats front-to-back (worker radix by default, sync on the first frame and for shots,
//      optional GPU bitonic),
//   2. draws one quad per visible gaussian (EWA 2D covariance, not a scene mesh),
//   3. discards fragments behind the SDF hit,
//   4. accumulates premultiplied colour front-to-back,
//   5. composites over the SDF colour and tonemaps with the engine's display curve.
// The sorted order is an integer instanced attribute (no float texel carries an index). selfCheck()
// reads back what the vertex stage computed for a sample of splats and compares it with the CPU.
// A scene that never constructs a compositor pays nothing.

import { createGpuTimers } from '../render/gpu.js';
import { SPLAT_VERT, SPLAT_FRAG, COMBINE_VERT, COMBINE_FRAG } from './splat.glsl.js';
import { packData, packSh, TEX_W } from './pack.js';
import { createSorter } from './sort.js';
import { splatPreset, MAX_RADIUS_PX, SPLAT_NEAR, SPLAT_NEAR_FADE } from './presets.js';
import { makeTransform, transformPoint } from './transform.js';
import { projectSplat } from './project.js';
import { quat } from '../scene/quat.js';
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
  let orderAttr = null;
  let orderList = new Uint32Array(0);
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
    uCount: { value: 0 }, uOrderTex: { value: 0 }, uProbeW: { value: 1 }, uTexW: { value: TEX_W }, uShDegree: { value: 0 }, uShTexels: { value: 0 },
    uCamPos: { value: new THREE.Vector3() }, uCamRot: { value: new THREE.Matrix3() },
    uTanHalfFov: { value: 0.5 }, uAspect: { value: 1 }, uRes: { value: new THREE.Vector2(1, 1) },
    uScale: { value: new THREE.Vector3(1, 1, 1) }, uRot: { value: new THREE.Vector4(0, 0, 0, 1) },
    uTrans: { value: new THREE.Vector3() },
    uSigma: { value: preset.sigma }, uMaxRadius: { value: MAX_RADIUS_PX }, uLowPass: { value: 0.3 },
    uNear: { value: SPLAT_NEAR }, uNearFade: { value: SPLAT_NEAR_FADE },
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
  const probeMat = new THREE.RawShaderMaterial({
    ...matBase,
    vertexShader: SPLAT_VERT,
    fragmentShader: SPLAT_FRAG,
    uniforms: splatU,
    defines: { PROBE: 1 },
    blending: THREE.NoBlending,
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
  const probeGeo = new THREE.InstancedBufferGeometry();
  probeGeo.setAttribute('position', instGeo.getAttribute('position'));
  probeGeo.instanceCount = 0;
  const probeMesh = new THREE.Mesh(probeGeo, probeMat);
  probeMesh.frustumCulled = false;
  const probeScene = new THREE.Scene();
  probeScene.add(probeMesh);
  let probeRT = null;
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
    splatU.uNear.value = preset.near ?? SPLAT_NEAR;
    splatU.uNearFade.value = Math.max(preset.nearFade ?? SPLAT_NEAR_FADE, splatU.uNear.value + 1e-4);
    splatU.uDepthBias.value = preset.depthBias;
    splatU.uDepthSlope.value = preset.depthSlope;
    sortHoldMs = preset.sortHoldMs | 0;
    stats.preset = preset.name;
    if (!opts.sort) sortMode = preset.sort || sortMode;
    stats.sortMode = sortMode;
  }
  applyPresetNumbers();

  // One Uint32 per instance, sized for the whole cloud once; a sort rewrites the first n entries.
  function ensureOrderAttr(cap) {
    if (orderAttr && orderAttr.array.length === cap) return;
    if (orderAttr) instGeo.dispose();
    orderAttr = new THREE.InstancedBufferAttribute(new Uint32Array(cap), 1);
    orderAttr.setUsage(THREE.DynamicDrawUsage);
    instGeo.setAttribute('splatIndex', orderAttr);
  }

  function uploadOrder(order, count) {
    const n = Math.min(count | 0, orderAttr ? orderAttr.array.length : 0);
    if (n > 0) {
      orderAttr.array.set(n === order.length ? order : order.subarray(0, n));
      orderAttr.clearUpdateRanges();
      orderAttr.addUpdateRange(0, n);
      orderAttr.needsUpdate = true;
    }
    orderList = order;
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
    ensureOrderAttr(Math.max(1, next.count | 0));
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
      const fromTex = orderSource === 'gpu' && !!gpuOrderTex;
      splatU.uOrder.value = fromTex ? gpuOrderTex : blank;
      splatU.uOrderTex.value = fromTex ? 1 : 0;
      splatU.uCount.value = drawn;
      splatU.uCamPos.value.set(cam.pos[0], cam.pos[1], cam.pos[2]);
      const r = cam.right, u = cam.up, b = cam.back;
      splatU.uCamRot.value.set(r[0], u[0], b[0], r[1], u[1], b[1], r[2], u[2], b[2]);
      splatU.uTanHalfFov.value = cam.tan;
      splatU.uAspect.value = cam.aspect;
      splatU.uRes.value.set(w, h);
      splatU.uMaxRadius.value = Math.min(MAX_RADIUS_PX, preset.maxRadius * h);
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

  // Numeric check of the GPU path, for a machine nobody is looking at. Call it right after composite().
  // A sample of the sorted order is drawn with the splat vertex shader into a float target, one pixel
  // per splat: (index, clamped radius in px or 0 when culled, x+y+z of the stored position, opacity).
  // The same sample goes through projectSplat on the CPU. coverage / meanAlpha come from the splat
  // accumulation target of the last composite.
  function selfCheck(camera, { samples = 4096 } = {}) {
    const out = { ok: false, count: cloud ? cloud.count | 0 : 0, drawn, sort: sortMode, floatBlend: stats.floatBlend };
    if (!cloud || !splatRT || orderSource !== 'cpu' || drawn < 1) return { ...out, reason: 'no cpu-sorted frame to check' };
    const cam = cameraState(camera);
    const side = Math.max(1, Math.min(128, Math.floor(Math.sqrt(Math.min(samples, drawn)))));
    const m = side * side;
    const pick = new Uint32Array(m);
    for (let k = 0; k < m; k++) pick[k] = orderList[Math.min(drawn - 1, Math.floor(((k + 0.5) * drawn) / m))];
    if (!probeRT || probeRT.width !== side) {
      probeRT?.dispose();
      probeRT = makeRT(side, side, THREE.FloatType);
      if (!probeRT) return { ...out, reason: 'no float target for the probe' };
    }
    probeGeo.dispose();
    probeGeo.setAttribute('splatIndex', new THREE.InstancedBufferAttribute(pick, 1));
    probeGeo.instanceCount = m;
    const w = splatRT.width, h = splatRT.height;
    const prev = { count: splatU.uCount.value, tex: splatU.uOrderTex.value };
    splatU.uCount.value = m;
    splatU.uOrderTex.value = 0;
    splatU.uProbeW.value = side;
    const ac = renderer.autoClear;
    renderer.getClearColor(clearColor);
    const clearAlpha = renderer.getClearAlpha();
    renderer.autoClear = false;
    const got = new Float32Array(m * 4);
    let acc = null;
    try {
      renderer.setRenderTarget(probeRT);
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, false, false);
      renderer.render(probeScene, dummyCam);
      gl.readPixels(0, 0, side, side, gl.RGBA, gl.FLOAT, got);
      renderer.setRenderTarget(splatRT);
      if (splatType === THREE.UnsignedByteType) {
        const b = new Uint8Array(w * h * 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, b);
        acc = { a: b, scale: 1 / 255 };
      } else {
        const f = new Float32Array(w * h * 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, f);
        acc = { a: f, scale: 1 };
      }
    } finally {
      renderer.setRenderTarget(null);
      renderer.setClearColor(clearColor, clearAlpha);
      renderer.autoClear = ac;
      splatU.uCount.value = prev.count;
      splatU.uOrderTex.value = prev.tex;
    }
    let covered = 0, alphaSum = 0;
    for (let i = 3; i < acc.a.length; i += 4) {
      const a = Math.min(1, acc.a[i] * acc.scale);
      alphaSum += a;
      if (a > 0.5) covered++;
    }
    const { pos, scale, rot, opacity } = cloud;
    const us = transform.scale;
    const sigma = splatU.uSigma.value, maxRadius = splatU.uMaxRadius.value, lowPass = splatU.uLowPass.value;
    const near = splatU.uNear.value, nearFade = splatU.uNearFade.value;
    let indexMismatch = 0, posMaxErr = 0, gpuVis = 0, cpuVis = 0, gpuRad = 0, cpuRad = 0, visMismatch = 0, radMaxErr = 0;
    for (let k = 0; k < m; k++) {
      const i = pick[k];
      if (got[k * 4] !== i) indexMismatch++;
      const sum = Math.fround(Math.fround(pos[i * 3] + pos[i * 3 + 1]) + pos[i * 3 + 2]);
      posMaxErr = Math.max(posMaxErr, Math.abs(got[k * 4 + 2] - sum));
      let radius = 0;
      {
        const r = projectSplat({
          pos: transformPoint(transform, [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]]),
          scale: [Math.max(Math.abs(scale[i * 3]), 1e-6), Math.max(Math.abs(scale[i * 3 + 1]), 1e-6), Math.max(Math.abs(scale[i * 3 + 2]), 1e-6)],
          rot: quat.normalize(quat.multiply(transform.rotation, quat.normalize([rot[i * 4], rot[i * 4 + 1], rot[i * 4 + 2], rot[i * 4 + 3]]))),
          camPos: cam.pos, camRight: cam.right, camUp: cam.up, camBack: cam.back,
          tanHalfFov: cam.tan, aspect: cam.aspect, res: [w, h], sigma, lowPass, userScale: us,
          opacity: Math.fround(opacity[i]), maxRadius, near, nearFade,
        });
        if (r.ok && r.radius >= 0.2) radius = r.radius;
      }
      const g = got[k * 4 + 1];
      if (radius > 0) { cpuVis++; cpuRad += radius; }
      if (g > 0) { gpuVis++; gpuRad += g; }
      if ((radius > 0) !== (g > 0)) visMismatch++;
      else if (radius > 0) radMaxErr = Math.max(radMaxErr, Math.abs(g - radius) / radius);
    }
    const frac = drawn / Math.max(1, out.count);
    const res = {
      ...out,
      samples: m,
      indexMismatch,
      posMaxErr,
      visibleFrac: (gpuVis / m) * frac,
      visibleFracCpu: (cpuVis / m) * frac,
      meanRadiusPx: gpuVis ? gpuRad / gpuVis : 0,
      meanRadiusPxCpu: cpuVis ? cpuRad / cpuVis : 0,
      radiusMaxRelErr: radMaxErr,
      visMismatch,
      coverage: covered / (w * h),
      meanAlpha: alphaSum / (w * h),
    };
    // Float32 against double maths: a radius agrees to ~1e-4. Half-precision texels miss by 1e-3 and more.
    res.ok = indexMismatch === 0 && posMaxErr < 1e-5 && visMismatch <= m * 0.005 && radMaxErr < 0.01;
    stats.check = res;
    return res;
  }

  function poll() { timers.poll(); }

  function resize() { /* the target follows depthExport().fullW/fullH */ }

  function dispose() {
    timers.dispose();
    worker?.terminate();
    gpuSort.dispose();
    if (dataTex !== blank) dataTex.dispose();
    if (shTex !== blank) shTex.dispose();
    blank.dispose();
    splatRT?.dispose();
    probeRT?.dispose();
    probeGeo.dispose();
    probeMat.dispose();
    splatMat.dispose();
    combineMat.dispose();
    instGeo.dispose();
    tri.dispose();
  }

  return {
    setCloud, setTransform, setPreset, setSort, composite, sortSync, selfCheck, resize, dispose, poll,
    get needsRedraw() { return needsRedraw; },
    get stats() { return stats; },
    get gpuMs() { return lastGpuMs; },
    get gpuSeq() { return gpuSeq; },
    get preset() { return preset; },
    get transform() { return transform; },
    get sortMode() { return sortMode; },
  };
}
