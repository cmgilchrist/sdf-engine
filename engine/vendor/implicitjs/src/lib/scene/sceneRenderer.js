// Progressive photoreal scene renderer for implicit.js scene models (vendored extension).
// createSceneRenderer(THREE, renderer, model, opts) -> {
//   setParams(obj), setTime(t), setCamera(camera), render(), resetAccumulation(), resize(w, h),
//   setQuality('draft'|'high'|'ultra'), quality, setTonemap('aces'|'neutral'),
//   renderShot({ spp, tileHeight, onProgress, seed, quality }) (async, tiled),
//   sampleCount, scale, internalSize, frameMs, gpuMs, sampleMs, gpuInfo, converged, maxSamples, presetInfo,
//   compiling (null | { quality, seconds, queued }), compileMs { draft?, high?, ultra? }, programReady, drawn,
//   targetFps, movingBudgetMs (settable), setTexture(name, data[, size | { rows: [y0, y1], size }]), texturesReady, textures3d,
//   textures2d, taa / taaFeedback / taaFeedbackAnim (settable), taaMs, ... }
// opts: quality, tonemap, maxSamples, targetFps, movingBudgetMs, minScale/maxScale/resScale (override the preset),
//   epsScale, stillDelayMs, stillBudgetMs, maxStrips, baseUrl (resolves relative scene.textures3d files),
//   taa (default true), taaFeedback (0.9), taaFeedbackAnim (0.75)
// presetInfo = { quality, moving, steps, shadowSteps, aoTaps, eps, scale, resScale, minScale, maxScale, internal: {w, h},
//   spp, maxSamples, strips, taa, feedback, [secSteps, bounces, fireflyClamp when the path tracer draws] } (currently effective values)
// Accumulates jittered (Halton 2,3) samples into ping-pong half-float targets while nothing changes;
// while the camera/params/time change it renders one Halton-jittered sample per internal pixel at an adaptive internal
// scale (preset movingMinScale..movingMaxScale, sized to 85% of the frame) with the preset's moving step caps, resolved
// at full resolution into a reprojected, neighbourhood-clipped TAA history (SCENE_TAA_FRAGMENT) that the display shows
// (taa off: the single sample, upscaled with Catmull-Rom in the display pass). A still image seeds the history when motion
// starts; a converged history is the prior of the next still phase. Every still phase starts with one deterministic (non-stochastic) frame used as a weighted prior; ultra (path
// traced) renders its moving frames and that prior with the high program, so the image never flashes to 1-spp noise.
// Budgets come from SCENE_QUALITY_PRESETS (explicit numbers, capped by the model's scene.maxSteps / shadowSteps).
// Heavy still samples are spread over several frames in horizontal strips (keeps the UI responsive and
// avoids GPU watchdog resets on weak GPUs).
import {
  normalizeSceneModel, buildSceneFragmentShader, SCENE_VERTEX_SHADER, SCENE_DISPLAY_FRAGMENT, SCENE_TAA_FRAGMENT,
  SCENE_QUALITY_PRESETS, normalizeSceneQuality, normalizeSceneUniforms, SCENE_UNIFORM_SIZES, normalizeSceneTextures3d,
  normalizeSceneTextures2d,
} from "./sceneShader.js";

function halton(i, b) {
  let f = 1, r = 0;
  while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); }
  return r;
}

const nextTask = () => new Promise((r) => setTimeout(r, 0));

// integrated / software renderers (the lab targets a discrete NVIDIA RTX GPU)
export const SLOW_GPU_RE = /Intel|UHD|Iris|Radeon\(TM\) Graphics|Radeon Graphics|Vega \d+ Graphics|Microsoft Basic|Basic Render|SwiftShader|llvmpipe|lavapipe|softpipe|Software|Mali|Adreno|PowerVR/i;

// "ANGLE (NVIDIA, NVIDIA RTX PRO 4000 Blackwell Laptop GPU (0x...) Direct3D11 vs_5_0 ps_5_0, D3D11)" -> "NVIDIA RTX PRO 4000 Blackwell Laptop GPU"
export function shortGpuName(name) {
  let s = String(name || "");
  const m = /^ANGLE \(([^,]*),\s*(.*)\)\s*$/.exec(s);
  if (m) s = m[2].replace(/,\s*[^,]*$/, "");
  s = s.replace(/\s*\(0x[0-9a-f]+\)/gi, "").replace(/\s+Direct3D.*$/i, "").replace(/\s+vs_\d.*$/i, "").trim();
  if (/SwiftShader/i.test(s)) return "SwiftShader (software)";
  return s || String(name || "unknown GPU");
}

export function detectGpuInfo(gl) {
  let rendererName = "", vendor = "";
  try {
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    rendererName = String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || "");
    vendor = String(gl.getParameter(dbg ? dbg.UNMASKED_VENDOR_WEBGL : gl.VENDOR) || "");
  } catch { /* context lost or blocked */ }
  const slow = SLOW_GPU_RE.test(rendererName);
  const short = shortGpuName(rendererName);
  const warning = slow
    ? `Running on ${short}: set Chrome to the NVIDIA GPU in Windows Graphics settings (Settings › System › Display › Graphics › Google Chrome › High performance), then restart Chrome.`
    : null;
  return Object.freeze({ renderer: rendererName, short, vendor, slow, warning });
}

export function createSceneRenderer(THREE, renderer, model, opts = {}) {
  const sm = normalizeSceneModel(model);
  const sc = sm.scene;
  let quality = normalizeSceneQuality(opts.quality ?? sc.quality);
  let targetFps = opts.targetFps ?? 60;
  const stillDelayMs = opts.stillDelayMs ?? 180;
  const stillBudgetMs = opts.stillBudgetMs ?? 45;   // max GPU time per interactive still frame before a sample is split into strips
  // GPU time a moving frame's accumulation pass may take: 85% of the frame (TAA resolve, display pass, compositing and UI
  // need the rest: ~14 ms at 60 fps)
  let budgetOverride = opts.movingBudgetMs ?? null;
  const budgetMs = () => budgetOverride ?? (1000 / targetFps) * 0.85;
  const gl = renderer.getContext();
  const gpuInfo = detectGpuInfo(gl);

  const bounds = sm.bounds || { min: [-50, -50, -50], max: [50, 50, 50] };
  const base = buildSceneFragmentShader(sm, { defines: SCENE_QUALITY_PRESETS.high.defines });
  // explicit preset budgets; the model's scene.maxSteps / shadowSteps cap every preset number (see SCENE_QUALITY_PRESETS)
  const capSteps = Math.max(16, Math.round(Number(sc.maxSteps) || 192));
  const capShadow = Math.max(8, Math.round(Number(sc.shadowSteps) || 64));
  const { features, paramUniforms } = base;

  const uniforms = {
    uRes: { value: new THREE.Vector2(1, 1) },
    uJitter: { value: new THREE.Vector2(0, 0) },
    uBlend: { value: 1 },
    uPrev: { value: null },
    uCamPos: { value: new THREE.Vector3() },
    uCamRot: { value: new THREE.Matrix3() },
    uTanHalfFov: { value: Math.tan((35 * Math.PI) / 360) },
    iTime: { value: 0 },
    uMaxSteps: { value: sc.maxSteps },
    uShadowSteps: { value: sc.shadowSteps },
    uSecSteps: { value: Math.max(16, Math.round(sc.maxSteps * 0.4)) },
    uBounces: { value: 2 },
    uMaxDist: { value: sc.maxDist },
    uBackground: { value: new THREE.Vector3(...(sc.background || [0, 0, 0]).map(Number)) },
    uExposure: { value: sc.exposure },
    uBoundsMin: { value: new THREE.Vector3(...bounds.min) },
    uBoundsMax: { value: new THREE.Vector3(...bounds.max) },
    uClipBounds: { value: sc.clipToBounds && sm.bounds ? 1 : 0 },
    uAoRadius: { value: sc.aoRadius },
    uShadowBias: { value: sc.shadowBias },
    uSeed: { value: 0 },
    uFrame: { value: 0 },
    uStochastic: { value: 0 },
    uFireflyClamp: { value: 16 },
    uRelax: { value: Math.min(4, Math.max(1, Number(opts.relax ?? sc.relax) || 1.25)) },
    uEpsScale: { value: 0.75 },
    uShadowProxyStart: { value: Math.max(0, Number(sc.shadowProxyStart) || 0) },
  };
  for (const [name, u] of Object.entries(paramUniforms)) {
    if (!uniforms[name]) uniforms[name] = { value: Array.isArray(u.value) ? u.value.slice() : u.value };
  }
  const params = { ...sm.definition.defaultParameterValues };
  // extra model uniforms (scene.uniforms): zero-initialised; arrays are flat Float32Array / Int32Array
  const extraUniforms = normalizeSceneUniforms(sc.uniforms);
  function zeroUniform(d) {
    const size = SCENE_UNIFORM_SIZES[d.type];
    if (d.type === "float" || d.type === "int") return d.count ? new (d.type === "int" ? Int32Array : Float32Array)(d.count) : 0;
    const make = () => (size === 2 ? new THREE.Vector2() : size === 3 ? new THREE.Vector3() : new THREE.Vector4());
    return d.count ? new Float32Array(d.count * size) : make();
  }
  for (const [name, d] of Object.entries(extraUniforms)) {
    if (uniforms[name]) throw new Error(`scene.uniforms.${name} collides with an engine or param uniform`);
    uniforms[name] = { value: zeroUniform(d) };
  }
  // ---- baked 3D textures (scene.textures3d): THREE.Data3DTexture uniforms (three assigns the units), a 1x1x1 placeholder
  // and <name>Ready = 0 until the data is uploaded; files are fetched asynchronously (never blocks compile or drawing).
  // Relative `file` URLs resolve against opts.baseUrl, then model.baseUrl (the model module's directory), then
  // document.baseURI; `url` / absolute files are used as they are. sr.texturesReady resolves when all are loaded.
  const tex3dDefs = normalizeSceneTextures3d(sc.textures3d);
  const floatLinear = !!gl.getExtension("OES_texture_float_linear");
  function makeTex3d(d, data, size) {
    const [nx, ny, nz] = size;
    const half = d.format === "r16f";
    const t = new THREE.Data3DTexture(data, nx, ny, nz);
    t.format = THREE.RedFormat;
    t.type = half ? THREE.HalfFloatType : THREE.FloatType;
    t.internalFormat = half ? "R16F" : "R32F";
    const lin = d.filter === "linear" && (half || floatLinear);
    t.minFilter = t.magFilter = lin ? THREE.LinearFilter : THREE.NearestFilter;
    t.wrapS = t.wrapT = t.wrapR = THREE.ClampToEdgeWrapping;
    t.generateMipmaps = false;
    t.unpackAlignment = 1;
    t.needsUpdate = true;
    return t;
  }
  function setTexture(name, data, size = null) {
    if (tex2dDefs[name]) return setTexture2d(name, data, size);
    const d = tex3dDefs[name];
    if (!d) throw new Error(`setTexture: "${name}" is not declared in scene.textures3d`);
    const sz = size ? size.map((x) => Math.max(1, Math.floor(+x))) : d.size;
    const half = d.format === "r16f";
    const n3 = sz[0] * sz[1] * sz[2];
    let arr = data;
    if (data instanceof ArrayBuffer) arr = half ? new Uint16Array(data) : new Float32Array(data);
    else if (half && !(data instanceof Uint16Array)) throw new Error(`setTexture: ${name} is r16f, expects a Uint16Array (half floats)`);
    else if (!half && !(data instanceof Float32Array)) arr = Float32Array.from(data);
    if (arr.length !== n3) throw new Error(`setTexture: ${name} has ${arr.length} texels, expected ${sz.join("x")} = ${n3}`);
    const old = uniforms[name].value;
    uniforms[name].value = makeTex3d(d, arr, sz);
    old?.dispose?.();
    uniforms[`${name}Ready`].value = 1;
    resetAccumulation();
    markGeom();
    needDisplay = true;
  }
  const texBase = opts.baseUrl ?? sm.raw?.baseUrl ?? null;
  const texLoads = [];
  for (const [name, d] of Object.entries(tex3dDefs)) {
    if (uniforms[name] || uniforms[`${name}Ready`]) throw new Error(`scene.textures3d.${name} collides with an engine or param uniform`);
    uniforms[name] = { value: makeTex3d({ ...d, filter: "nearest" }, d.format === "r16f" ? new Uint16Array(1) : new Float32Array(1), [1, 1, 1]) };
    uniforms[`${name}Ready`] = { value: 0 };
    if (d.data) { texLoads.push(Promise.resolve().then(() => setTexture(name, d.data))); continue; }
    const src = d.url ?? d.file;
    if (!src) continue;
    let url;
    try { url = new URL(src, texBase ?? globalThis.document?.baseURI ?? undefined).href; } catch (e) { console.error(`scene.textures3d.${name}: bad URL "${src}"`, e); continue; }
    texLoads.push(fetch(url).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); })
      .then((buf) => setTexture(name, buf))
      .catch((e) => console.error(`scene.textures3d.${name}: loading ${url} failed (the model keeps its exact field)`, e)));
  }
  // ---- 2D textures (scene.textures2d): THREE.DataTexture, same placeholder / <name>Ready / file rules as textures3d.
  // sr.setTexture(name, data, { rows: [y0, y1], size }) : data = the FULL array (r16f Uint16Array, r32f Float32Array,
  // rgba8 Uint8Array); with `rows` only rows y0..y1-1 are re-uploaded (texture.addUpdateRange -> texSubImage2D per row).
  // Uploads are eager (renderer.initTexture), so a partial update never lands on an unallocated texture.
  const tex2dDefs = normalizeSceneTextures2d(sc.textures2d);
  function makeTex2d(d, data, size) {
    const [nx, nz] = size;
    const t = new THREE.DataTexture(data, nx, nz);
    if (d.format === "rgba8") { t.format = THREE.RGBAFormat; t.type = THREE.UnsignedByteType; t.internalFormat = "RGBA8"; }
    else {
      const half = d.format === "r16f";
      t.format = THREE.RedFormat;
      t.type = half ? THREE.HalfFloatType : THREE.FloatType;
      t.internalFormat = half ? "R16F" : "R32F";
    }
    const lin = d.filter === "linear" && (d.format !== "r32f" || floatLinear);
    t.minFilter = t.magFilter = lin ? THREE.LinearFilter : THREE.NearestFilter;
    t.wrapS = t.wrapT = d.wrap === "repeat" ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
    t.generateMipmaps = false;
    t.flipY = false;
    t.unpackAlignment = 1;
    t.needsUpdate = true;
    return t;
  }
  function setTexture2d(name, data, opts2 = null) {
    const d = tex2dDefs[name];
    const o2 = Array.isArray(opts2) ? { size: opts2 } : (opts2 || {});
    const sz = o2.size ? o2.size.map((x) => Math.max(1, Math.floor(+x))) : d.size;
    const ch = d.format === "rgba8" ? 4 : 1;
    const Arr = d.format === "rgba8" ? Uint8Array : d.format === "r16f" ? Uint16Array : Float32Array;
    let arr = data;
    if (data instanceof ArrayBuffer) arr = new Arr(data);
    else if (!(data instanceof Arr)) {
      if (d.format === "r32f") arr = Float32Array.from(data);
      else throw new Error(`setTexture: ${name} is ${d.format}, expects a ${Arr.name}`);
    }
    if (arr.length !== sz[0] * sz[1] * ch) throw new Error(`setTexture: ${name} has ${arr.length} values, expected ${sz.join("x")}x${ch}`);
    const cur = uniforms[name].value;
    const live = uniforms[`${name}Ready`].value === 1 && cur.image.width === sz[0] && cur.image.height === sz[1];
    if (o2.rows && live) {
      // rows: [y0, y1] (half-open) or a list of such runs [[y0, y1], ...]
      let nRows = 0;
      for (const r of Array.isArray(o2.rows[0]) ? o2.rows : [o2.rows]) {
        const y0 = Math.max(0, Math.floor(r[0])), y1 = Math.min(sz[1], Math.ceil(r[1]));
        // three's update ranges count 4 components per texel whatever the format: one range per row (start, count in x4 units)
        for (let y = y0; y < y1; y++, nRows++) cur.addUpdateRange(y * sz[0] * 4, sz[0] * 4);
      }
      if (!nRows) return;
      // past 1/4 of the rows one whole-image texSubImage2D (no reallocation) beats one call per row
      if (nRows * 4 > sz[1]) cur.clearUpdateRanges();
      cur.image.data = arr;
      cur.needsUpdate = true;
      renderer.initTexture(cur);
    } else {
      const t = makeTex2d(d, arr, sz);
      renderer.initTexture(t);
      uniforms[name].value = t;
      cur?.dispose?.();
      uniforms[`${name}Ready`].value = 1;
    }
    resetAccumulation();
    markGeomChanged();
  }
  for (const [name, d] of Object.entries(tex2dDefs)) {
    if (uniforms[name] || uniforms[`${name}Ready`]) throw new Error(`scene.textures2d.${name} collides with an engine, param or 3D texture uniform`);
    const ph = d.format === "rgba8" ? new Uint8Array(4) : d.format === "r16f" ? new Uint16Array(1) : new Float32Array(1);
    uniforms[name] = { value: makeTex2d({ ...d, filter: "nearest" }, ph, [1, 1]) };
    uniforms[`${name}Ready`] = { value: 0 };
    if (d.data) { texLoads.push(Promise.resolve().then(() => setTexture2d(name, d.data))); continue; }
    const src = d.url ?? d.file;
    if (!src) continue;
    let url;
    try { url = new URL(src, texBase ?? globalThis.document?.baseURI ?? undefined).href; } catch (e) { console.error(`scene.textures2d.${name}: bad URL "${src}"`, e); continue; }
    texLoads.push(fetch(url).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); })
      .then((buf) => setTexture2d(name, buf))
      .catch((e) => console.error(`scene.textures2d.${name}: loading ${url} failed`, e)));
  }
  const texturesReady = Promise.all(texLoads).then(() => undefined);

  // setUniform(name, value): numbers for float/int, arrays / typed arrays (flat, or of [x,y,z,w]) for vectors and arrays.
  // Any change restarts accumulation.
  function setUniform(name, value) {
    const d = extraUniforms[name];
    if (!d) throw new Error(`setUniform: "${name}" is not declared in scene.uniforms`);
    const u = uniforms[name];
    if (typeof u.value === "number") {
      const v = d.type === "int" ? Math.round(+value) : +value;
      if (v !== u.value) { u.value = v; markGeomChanged(); }
      return;
    }
    const flat = ArrayBuffer.isView(value) ? value : (Array.isArray(value) ? value.flat(2) : [value.x, value.y, value.z, value.w].filter((x) => x != null));
    const dst = ArrayBuffer.isView(u.value) ? u.value : null;
    if (dst) {
      let ch = false;
      const nn = Math.min(dst.length, flat.length);
      for (let i = 0; i < nn; i++) { const x = +flat[i]; if (dst[i] !== x) { dst[i] = x; ch = true; } }
      if (ch) markGeomChanged();
    } else {
      const old = u.value.toArray();
      u.value.fromArray(Array.from(flat).map(Number));
      if (u.value.toArray().some((x, i) => x !== old[i])) markGeomChanged();
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  const fsCam = new THREE.Camera();

  // ---- one accumulation program per quality, built lazily and compiled asynchronously (KHR_parallel_shader_compile via
  // renderer.compileAsync), ONE AT A TIME through a queue: heavy fields take minutes on some drivers (ANGLE/D3D11), and
  // two concurrent compiles would double that. Nothing heavy is drawn with a program that is not ready; meanwhile
  // render() draws with another ready program (quality switch) or keeps the current canvas (first compile).
  // renderShot compiles synchronously.
  const programs = {};
  const compileQueue = [];
  let compileActive = null;    // { q, t0 }
  const compileMs = {};        // quality -> measured async compile time (ms)
  const parallelCompile = typeof renderer.compileAsync === "function" && !!gl.getExtension("KHR_parallel_shader_compile");
  let compileLive = false;     // the queue starts with the first render() (shot mode never compiles in the background)
  function program(q) {
    if (!programs[q]) {
      const built = q === "high" ? base : buildSceneFragmentShader(sm, { defines: SCENE_QUALITY_PRESETS[q].defines });
      const mat = new THREE.RawShaderMaterial({
        name: `scene:${sm.name}:${q}`, glslVersion: THREE.GLSL3, vertexShader: SCENE_VERTEX_SHADER, fragmentShader: built.source,
        uniforms, depthTest: false, depthWrite: false,
      });
      programs[q] = { mat, source: built.source, ready: false, queued: false };
    }
    return programs[q];
  }
  // true when q can be drawn now without a synchronous compile stall; kicks off a parallel compile otherwise
  function programReady(q, { sync = false } = {}) {
    const p = program(q);
    if (p.ready) return true;
    // without KHR_parallel_shader_compile an async compile cannot run in the background: compile on the first draw
    // (drawAccum measures it into compileMs)
    if (sync || !parallelCompile) { p.ready = true; return true; }
    if (!p.queued) { p.queued = true; compileQueue.push(q); pumpCompile(); }
    return false;
  }
  function pumpCompile() {
    if (!compileLive || compileActive || !compileQueue.length) return;
    const q = compileQueue.shift();
    const p = program(q);
    if (p.ready) { pumpCompile(); return; }
    const s = new THREE.Scene();
    const m = new THREE.Mesh(geo, p.mat);
    m.frustumCulled = false;
    s.add(m);
    compileActive = { q, t0: performance.now() };
    let started;
    try { started = renderer.compileAsync(s, fsCam); } catch (e) { started = Promise.reject(e); }
    Promise.resolve(started).catch((e) => console.error(`scene: compiling the ${q} program failed`, e)).then(() => {
      compileMs[q] = Math.round(performance.now() - compileActive.t0);
      p.ready = true;
      compileActive = null;
      if (q === quality || q === movingProg()) resetAccumulation();
      pumpCompile();
    });
  }

  const dispUniforms = {
    uAccum: { value: null }, uUvScale: { value: new THREE.Vector2(1, 1) }, uUvMax: { value: new THREE.Vector2(1, 1) },
    uOutRes: { value: new THREE.Vector2(1, 1) }, uGrainSeed: { value: 0 },
    uTonemap: { value: (opts.tonemap ?? sc.tonemap) === "neutral" ? 1 : 0 },
  };
  const dispMat = new THREE.RawShaderMaterial({
    name: "scene:display", glslVersion: THREE.GLSL3, vertexShader: SCENE_VERTEX_SHADER, fragmentShader: SCENE_DISPLAY_FRAGMENT,
    uniforms: dispUniforms, depthTest: false, depthWrite: false,
  });
  const mesh = new THREE.Mesh(geo, program(quality).mat);
  mesh.frustumCulled = false;
  const scene = new THREE.Scene();
  scene.add(mesh);
  // initial programs: queued (ultra: high first, used for moving frames and the prior, then ultra)
  if (quality === "ultra") programReady("high");
  programReady(quality);

  const rtOpts = { type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false, stencilBuffer: false,
    minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false };
  // two attachments: 0 = linear HDR (rgb) + grain (a), 1 = hit distance (TAA reprojection)
  let rtRead = new THREE.WebGLRenderTarget(4, 4, { ...rtOpts, count: 2 });
  let rtWrite = new THREE.WebGLRenderTarget(4, 4, { ...rtOpts, count: 2 });

  // ---- temporal accumulation (TAAU) of moving frames: full-resolution history ping-pong (same two attachments),
  // resolved by SCENE_TAA_FRAGMENT (see sceneShader.js). opts.taa (default true) / sr.taa; opts.taaFeedback (camera
  // motion, default 0.9) / opts.taaFeedbackAnim (time / params / uniforms changing, default 0.75)
  let taaOn = opts.taa ?? true;
  let taaFeedback = Math.min(0.98, Math.max(0, opts.taaFeedback ?? 0.9));
  let taaFeedbackAnim = Math.min(0.98, Math.max(0, opts.taaFeedbackAnim ?? 0.75));
  let hRead = new THREE.WebGLRenderTarget(4, 4, { ...rtOpts, count: 2 });
  let hWrite = new THREE.WebGLRenderTarget(4, 4, { ...rtOpts, count: 2 });
  let histValid = false;   // hRead holds a history of the current size
  let showHist = false;    // the display shows the history (moving, and the still phase until its first sample is done)
  let taaIdx = 0;          // Halton index of the moving jitter
  let geomFrames = 0;      // frames left at the animation feedback after a geometry change (time / params / uniforms)
  let geomAt = -1;         // time of the last geometry change
  let staticFrames = 0;    // consecutive resolves without camera or geometry change (history usable as the still prior)
  let lastFb = null;       // feedback of the last resolve
  let taaMs = null;        // smoothed GPU time of the resolve pass (timer queries)
  // models that never read iTime: setTime() is not a geometry change (an AUTO orbit sets the time every frame)
  const usesTime = /\biTime\b/.test(sm.glsl.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, ""));
  // camera snapshots: histCam = camera of the history (hRead), drawCam = camera of the last accumulation draw (rtRead)
  const mkCam = () => ({ pos: new THREE.Vector3(), rot: new THREE.Matrix3(), tan: 1, aspect: 1, valid: false });
  const histCam = mkCam(), drawCam = mkCam();
  const taaUniforms = {
    uCur: { value: null }, uCurAux: { value: null }, uHist: { value: null }, uHistAux: { value: null },
    uCurSize: { value: new THREE.Vector2(1, 1) }, uOutRes: { value: new THREE.Vector2(1, 1) }, uJitter: { value: new THREE.Vector2() },
    uMode: { value: 1 }, uFeedback: { value: 0.9 }, uClipWiden: { value: 1 },
    uCamPos: uniforms.uCamPos, uCamRot: uniforms.uCamRot, uTanHalfFov: uniforms.uTanHalfFov, uAspect: { value: 1 },
    uPrevCamPos: { value: new THREE.Vector3() }, uPrevCamRot: { value: new THREE.Matrix3() }, uPrevTanHalfFov: { value: 1 }, uPrevAspect: { value: 1 },
  };
  const taaMat = new THREE.RawShaderMaterial({
    name: "scene:taa", glslVersion: THREE.GLSL3, vertexShader: SCENE_VERTEX_SHADER, fragmentShader: SCENE_TAA_FRAGMENT,
    uniforms: taaUniforms, depthTest: false, depthWrite: false,
  });

  const fullSize = new THREE.Vector2(4, 4);   // drawing-buffer size (target size)
  let scale = 1;
  let n = 0;              // accumulated samples
  let accW = 0;           // accumulated weight (n plus the prior's weight)
  let frameNo = 0;        // RNG stream counter
  let dirty = true;
  let lastChange = -1e9;
  let lastFrame = 0;
  let frameMs = 1000 / targetFps;
  let grainSeed = 0;
  let stillPhase = false;
  // strip-split still samples
  let strips = 1, stripY = 0, sampleOpen = false, sampleProg = null;
  let drawn = 0;          // render() calls that drew something
  const sampleCost = {};  // program -> smoothed ms per full-resolution sample
  let lastStill = null;
  const movingCost = {};   // program -> smoothed ms of one moving frame's accumulation pass at full resolution (ms / scale^2)
  const maxStrips = opts.maxStrips ?? 128;
  let moving = true;       // mode of the last render() call (presetInfo)
  let needDisplay = false; // display-only change (tone map) while converged
  const camState = new Float64Array(20).fill(NaN);
  const tmpBuf = new Float32Array(4);

  // ---- GPU timer queries (EXT_disjoint_timer_query_webgl2), async ring; gpuMs stays null without the extension
  const tq = gl.getExtension("EXT_disjoint_timer_query_webgl2");
  let gpuMs = null;          // smoothed accumulation-pass GPU time of the current mode (moving / still)
  let gpuMode = null;
  const tqFree = [], tqPending = [];
  let tqActive = null;
  function timerBegin(meta) {
    if (!tq || tqActive || tqPending.length > 6) return;
    const q = tqFree.pop() || gl.createQuery();
    gl.beginQuery(tq.TIME_ELAPSED_EXT, q);
    tqActive = { q, meta };
  }
  function timerEnd() {
    if (!tqActive) return;
    gl.endQuery(tq.TIME_ELAPSED_EXT);
    tqPending.push(tqActive);
    tqActive = null;
  }
  function timerPoll() {
    if (!tq) return;
    while (tqPending.length) {
      const p = tqPending[0];
      if (!gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) break;
      tqPending.shift();
      const disjoint = gl.getParameter(tq.GPU_DISJOINT_EXT);
      if (!disjoint) {
        const ms = gl.getQueryParameter(p.q, gl.QUERY_RESULT) / 1e6;
        if (p.meta.taa) { taaMs = taaMs == null ? ms : taaMs + (ms - taaMs) * 0.3; tqFree.push(p.q); continue; }
        const mode = p.meta.still ? "still" : "moving";
        gpuMs = gpuMs == null || gpuMode !== mode ? ms : gpuMs + (ms - gpuMs) * 0.3;
        gpuMode = mode;
        if (p.meta.still) noteSampleCost(p.meta.prog, ms / p.meta.frac);
        else { noteMovingCost(p.meta.prog, ms / Math.max(p.meta.area, 0.01)); costFresh = true; }
      }
      tqFree.push(p.q);
    }
  }
  let costFresh = false;   // a new moving-cost measurement arrived since the last scale decision
  function noteMovingCost(prog, ms) {
    if (!(ms > 0) || !Number.isFinite(ms)) return;
    const c = movingCost[prog];
    // a 2x jump (zooming into a heavy region) is taken at once; noise is smoothed
    movingCost[prog] = c == null || ms > c * 2 ? ms : c + (ms - c) * 0.35;
  }
  function noteSampleCost(prog, ms) {
    if (!(ms > 0) || !Number.isFinite(ms)) return;
    sampleCost[prog] = sampleCost[prog] == null ? ms : sampleCost[prog] + (ms - sampleCost[prog]) * 0.3;
  }

  const preset = () => SCENE_QUALITY_PRESETS[quality];
  const maxSpp = () => opts.maxSamples ?? preset().maxSamples;
  const internalSize = () => ({ w: Math.max(1, Math.round(fullSize.x * scale)), h: Math.max(1, Math.round(fullSize.y * scale)) });
  const movingProg = () => (quality === "draft" ? "draft" : "high");
  // the moving / prior program, or (while it still compiles in parallel) any program that is ready: no compile stall
  const readyProg = () => {
    const want = movingProg();
    if (programReady(want) && !programs[want].broken) return want;
    return ["high", "draft", "ultra"].find((q) => programs[q]?.ready && !programs[q].broken) ?? null;
  };
  // adaptive-scale range; detected slow GPUs (integrated / software) may go down to 0.25 so they stay interactive
  const scaleRange = () => {
    const P = preset();
    const hi = Math.min(1, Math.max(0.1, opts.maxScale ?? P.movingMaxScale ?? 1));
    let lo = opts.minScale ?? P.movingMinScale ?? 0.5;
    if (opts.minScale == null && gpuInfo.slow) lo = Math.min(lo, 0.25);
    return { lo: Math.min(hi, Math.max(0.1, lo)), hi };
  };
  const stillScale = () => Math.min(1, Math.max(0.25, opts.resScale ?? preset().resScale ?? 1));

  // effective budget of quality q (moving or still): preset numbers capped by the model's own step counts
  function budget(q, mov) {
    const P = SCENE_QUALITY_PRESETS[q];
    return {
      steps: Math.max(16, Math.min(mov ? P.movingSteps : P.steps, capSteps)),
      shadowSteps: Math.max(8, Math.min(mov ? P.movingShadowSteps : P.shadowSteps, capShadow)),
      secSteps: Math.max(16, Math.min(P.secSteps ?? 160, capSteps)),
      eps: opts.epsScale ?? (mov ? P.movingEps : P.eps) ?? 0.75,
      bounces: P.bounces ?? 2,
      fireflyClamp: P.fireflyClamp ?? 16,
    };
  }
  function applyBudget(mov) {
    const b = budget(quality, mov);
    // the hit epsilon is in pixel footprints of the INTERNAL resolution: at a reduced moving scale it is scaled down so it
    // stays the same size on screen (otherwise the silhouette of an under-estimating field fattens and breathes as the
    // adaptive scale changes)
    uniforms.uEpsScale.value = b.eps * (mov ? Math.max(scale, 0.25) : 1);
    uniforms.uMaxSteps.value = b.steps;
    uniforms.uShadowSteps.value = b.shadowSteps;
    uniforms.uSecSteps.value = b.secSteps;
    uniforms.uBounces.value = b.bounces;
    uniforms.uFireflyClamp.value = b.fireflyClamp;
    return b;
  }

  function markChanged() { dirty = true; lastChange = performance.now(); }
  // geometry / shading inputs changed (no motion vectors for them): the TAA feedback drops for a few frames
  function markGeom() { geomFrames = 3; staticFrames = 0; geomAt = performance.now(); }
  function markGeomChanged() { markGeom(); markChanged(); }

  function resetAccumulation() { n = 0; accW = 0; stripY = 0; sampleOpen = false; }

  function resize(w, h) {
    if (opts.pixelRatio != null) renderer.setPixelRatio(opts.pixelRatio);
    renderer.setSize(w, h, opts.updateStyle ?? true);
    renderer.getDrawingBufferSize(fullSize);
    rtRead.setSize(fullSize.x, fullSize.y);
    rtWrite.setSize(fullSize.x, fullSize.y);
    hRead.setSize(fullSize.x, fullSize.y);
    hWrite.setSize(fullSize.x, fullSize.y);
    histValid = false; showHist = false;   // a resize is the one hard history reset
    resetAccumulation();
    markChanged();
  }

  function setParams(obj = {}) {
    for (const [k, v] of Object.entries(obj)) {
      if (!(k in uniforms) || !sm.definition.parameterMap[k]) continue;
      const val = typeof v === "boolean" ? (v ? 1 : 0) : v;
      const cur = uniforms[k].value;
      if (Array.isArray(val)) {
        if (!Array.isArray(cur) || val.some((x, i) => x !== cur[i])) { uniforms[k].value = val.slice(); params[k] = val.slice(); markGeomChanged(); }
      } else {
        const num = Number(val);
        if (Number.isFinite(num) && num !== cur) { uniforms[k].value = num; params[k] = num; markGeomChanged(); }
      }
    }
  }

  function setTime(t) {
    t = Number(t) || 0;
    if (t !== uniforms.iTime.value) { uniforms.iTime.value = t; if (usesTime) markGeomChanged(); else markChanged(); }
  }

  function setCamera(camera) {
    camera.updateMatrixWorld();
    const e = camera.matrixWorld.elements;
    let changed = false;
    for (let i = 0; i < 16; i++) if (!(Math.abs(camState[i] - e[i]) <= 2e-4)) changed = true;   // NaN-safe; damping tails below 0.2 mm / 2e-4 rad are ignored
    if (changed) for (let i = 0; i < 16; i++) camState[i] = e[i];
    if (camState[16] !== camera.fov) { changed = true; camState[16] = camera.fov; }
    if (!changed) return false;
    uniforms.uCamPos.value.setFromMatrixPosition(camera.matrixWorld);
    uniforms.uCamRot.value.setFromMatrix4(camera.matrixWorld);
    uniforms.uTanHalfFov.value = Math.tan((camera.fov * Math.PI) / 360);
    markChanged();
    return true;
  }

  function setScale(s) {
    const { lo, hi } = scaleRange();
    s = Math.min(hi, Math.max(lo, Math.round(s * 20) / 20));
    if (s !== scale) { scale = s; resetAccumulation(); }
  }

  // ---- adaptive internal resolution while moving.
  // GPU timer path: every measured moving frame gives the cost of a full-resolution frame (ms / scale^2), so the scale
  // that fits the budget is predicted directly: sqrt(budget / cost). Down-steps are taken at once (at most -30% per
  // decision), up-steps only beyond a dead band (cost < 83% of the budget, or the full scale fits) and +0.05 at a time; after a change the controller waits for a
  // measurement of the new scale (timer results arrive 1-3 frames late), so it converges in a few frames without
  // oscillating. Frame-interval fallback (no timer queries): the interval is vsync-bound, so it only shows that a frame
  // was too slow; a slow run (median of the last 3 moving intervals > 1.2 x target) predicts the scale the same way and
  // sets a ceiling just under the scale that was too slow; on-time frames probe upward +0.05 every 300 ms up to that
  // ceiling, which itself relaxes by 0.05 every 2 s.
  const dtHist = [];
  let lastMovingArea = 1, prevMoving = false, holdFrames = 0;
  let ceil = 1, ceilT = 0, probeT = 0;
  function adaptScale(now, dt) {
    const { lo, hi } = scaleRange();
    const target = 1000 / targetFps;
    if (holdFrames > 0) holdFrames--;
    const cost = movingCost[movingProg()];
    if (!prevMoving) {
      // motion (re)starts: jump straight to the predicted scale
      dtHist.length = 0;
      if (cost != null) setScale(Math.sqrt(budgetMs() / cost));
      else setScale(gpuInfo.slow ? lo : hi);
      holdFrames = 2;
      return;
    }
    if (tq) {
      if (cost == null || !costFresh || holdFrames > 0) return;
      costFresh = false;
      const b = budgetMs();
      const want = Math.min(hi, Math.max(lo, Math.sqrt(b / cost)));
      // down at once when the frame costs more than 115% of the budget; up (+0.1 at most per decision, on the 0.05 grid)
      // whenever the predicted cost of the next step still fits the budget, up to hi (full DPR). The gap between the two
      // thresholds is the dead band (timer noise must not move the scale), e.g. 8 ms at 0.8 (12.5 ms full) with a
      // 14.2 ms budget: 0.8 -> 0.9 -> 1.0, then 1.0 holds until a full frame costs more than 16.3 ms.
      if (cost * scale * scale > b * 1.15) { setScale(Math.max(want, scale * 0.7)); holdFrames = 2; }
      else if (scale < hi) {
        const next = Math.min(hi, Math.floor(Math.min(want, scale + 0.1) * 20 + 1e-6) / 20);
        if (next > scale + 1e-6 && cost * next * next <= b) { setScale(next); holdFrames = 2; }
      }
      return;
    }
    if (!(dt > 0 && dt < 1000)) return;
    dtHist.push(dt); if (dtHist.length > 3) dtHist.shift();
    if (now - ceilT > 2000 && ceil < hi) { ceil = Math.min(hi, ceil + 0.05); ceilT = now; }
    if (holdFrames > 0 || dtHist.length < 3) return;
    const med = [...dtHist].sort((a, b) => a - b)[1];
    if (med > target * 1.2) {
      noteMovingCost(movingProg(), (med * 0.9) / Math.max(lastMovingArea, 0.01));
      const want = Math.sqrt(budgetMs() / movingCost[movingProg()]);
      if (want < scale - 0.025) {
        ceil = Math.max(lo, scale - 0.05); ceilT = now;
        setScale(Math.max(want, scale * 0.7));
        holdFrames = 3; dtHist.length = 0;
      }
    } else if (med < target * 1.1 && scale < Math.min(hi, ceil) - 1e-6 && now - probeT > 300) {
      setScale(Math.min(scale + 0.05, ceil));
      probeT = now; holdFrames = 3; dtHist.length = 0;
    }
  }

  function setQuality(q) {
    q = normalizeSceneQuality(q);
    if (q === quality) return quality;
    quality = q;
    if (q === "ultra") programReady("high");
    programReady(q);
    resetAccumulation();
    markGeom();   // the TAA history (other program) fades out through the clamp instead of a hard reset
    stillPhase = false;
    return quality;
  }

  // display only: no accumulation reset; a converged image is re-displayed on the next render()
  function setTonemap(name) {
    const v = name === "neutral" ? 1 : 0;
    if (v !== dispUniforms.uTonemap.value) { dispUniforms.uTonemap.value = v; needDisplay = true; }
  }

  let readScale = 1;   // internal scale the rtRead contents were rendered at
  function swap() { const t = rtRead; rtRead = rtWrite; rtWrite = t; readScale = scale; }

  // ---- TAA helpers
  function swapHist() { const t = hRead; hRead = hWrite; hWrite = t; }
  function camGrab(c) {
    c.t = performance.now();
    c.pos.copy(uniforms.uCamPos.value); c.rot.copy(uniforms.uCamRot.value);
    c.tan = uniforms.uTanHalfFov.value; c.aspect = fullSize.x / fullSize.y; c.valid = true;
  }
  function camCopy(d, c) { d.pos.copy(c.pos); d.rot.copy(c.rot); d.tan = c.tan; d.aspect = c.aspect; d.valid = c.valid; }
  function camSame(c) {
    return c.valid && c.pos.equals(uniforms.uCamPos.value) && c.rot.equals(uniforms.uCamRot.value) && c.tan === uniforms.uTanHalfFov.value;
  }
  // a cut rather than motion: the view direction turned > ~25 deg or the fov changed > 20% since the history
  function camCut(c) {
    if (!c.valid) return true;
    const a = c.rot.elements, b = uniforms.uCamRot.value.elements;
    const r = uniforms.uTanHalfFov.value / c.tan;
    return a[6] * b[6] + a[7] * b[7] + a[8] * b[8] < 0.9 || r > 1.2 || r < 1 / 1.2;
  }
  // one full-resolution SCENE_TAA_FRAGMENT pass: mode 0 resolve, 1 reset, 2 copy `src` (viewport at srcScale) -> target
  function taaPass(mode, src, srcScale, target = hWrite) {
    const U = taaUniforms;
    U.uMode.value = mode;
    U.uCur.value = src.textures[0]; U.uCurAux.value = src.textures[1];
    U.uHist.value = hRead.textures[0]; U.uHistAux.value = hRead.textures[1];
    U.uCurSize.value.set(Math.max(1, Math.round(fullSize.x * srcScale)), Math.max(1, Math.round(fullSize.y * srcScale)));
    U.uOutRes.value.copy(fullSize);
    U.uAspect.value = fullSize.x / fullSize.y;
    U.uPrevCamPos.value.copy(histCam.pos); U.uPrevCamRot.value.copy(histCam.rot);
    U.uPrevTanHalfFov.value = histCam.tan; U.uPrevAspect.value = histCam.aspect;
    const ac = renderer.autoClear;
    renderer.autoClear = false;
    const keep = mesh.material;
    mesh.material = taaMat;
    target.viewport.set(0, 0, fullSize.x, fullSize.y);
    target.scissorTest = false;
    renderer.setRenderTarget(target);
    renderer.render(scene, fsCam);
    mesh.material = keep;
    renderer.autoClear = ac;
  }
  // moving frame: blend the sample just drawn (rtRead, jitter jit, internal scale) into the history
  function taaResolve(jit) {
    const mode = histValid && !camCut(histCam) ? 0 : 1;
    const geom = geomFrames > 0;
    if (geom) geomFrames--;
    staticFrames = mode === 0 && !geom && camSame(histCam) ? staticFrames + 1 : 0;
    const fb = geom ? Math.min(taaFeedback, taaFeedbackAnim) : taaFeedback;
    taaUniforms.uFeedback.value = lastFb = fb;
    taaUniforms.uClipWiden.value = geom ? 0 : 1;
    taaUniforms.uJitter.value.set(jit[0], jit[1]);
    timerBegin({ taa: true });
    taaPass(mode, rtRead, scale);
    timerEnd();
    swapHist();
    camGrab(histCam);
    histValid = true; showHist = true;
  }

  // set the per-sample uniforms; weight = this sample's share of the running average
  function prepSample(jitter, blend) {
    const { w, h } = internalSize();
    uniforms.uRes.value.set(w, h);
    uniforms.uBlend.value = blend;
    uniforms.uPrev.value = rtRead.texture;
    if (Array.isArray(jitter)) uniforms.uJitter.value.set(jitter[0], jitter[1]);
    else if (jitter && n > 0) uniforms.uJitter.value.set(halton(n + 1, 2) - 0.5, halton(n + 1, 3) - 0.5);
    else uniforms.uJitter.value.set(0, 0);
    uniforms.uSeed.value = (n * 7.31) % 1013;
    uniforms.uFrame.value = frameNo = (frameNo + 1) % 1000000;
    rtWrite.viewport.set(0, 0, w, h);
    return { w, h };
  }

  function drawAccum(prog) {
    const ac = renderer.autoClear;
    renderer.autoClear = false;
    const p = program(prog);
    mesh.material = p.mat;
    renderer.setRenderTarget(rtWrite);
    const t0 = p.drawn ? 0 : performance.now();
    renderer.render(scene, fsCam);
    if (!p.drawn) {
      // a program that failed to compile / link is never used again (three logs the shader error once)
      const diag = renderer.properties.get(p.mat)?.currentProgram?.diagnostics;
      if (diag && diag.runnable === false) p.broken = true;
      // first draw (no parallel compile): drivers compile lazily, so wait for this draw to finish (one pixel read) to
      // measure compile + first draw (the stall would happen at the next sync point anyway)
      p.drawn = true;
      if (compileMs[prog] == null) {
        try { gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, tmpBuf); } catch { /* format not readable */ }
        compileMs[prog] = Math.round(performance.now() - t0);
      }
    }
    renderer.autoClear = ac;
  }

  function display() {
    const hist = showHist && histValid;
    const ds = hist ? 1 : readScale;
    const w = Math.max(1, Math.round(fullSize.x * ds)), h = Math.max(1, Math.round(fullSize.y * ds));
    dispUniforms.uAccum.value = hist ? hRead.texture : rtRead.texture;
    dispUniforms.uUvScale.value.set(w / fullSize.x, h / fullSize.y);
    dispUniforms.uUvMax.value.set((w - 0.5) / fullSize.x, (h - 0.5) / fullSize.y);
    dispUniforms.uOutRes.value.copy(fullSize);
    dispUniforms.uGrainSeed.value = grainSeed;
    const ac = renderer.autoClear;
    renderer.autoClear = false;
    const keep = mesh.material;
    mesh.material = dispMat;
    renderer.setRenderTarget(null);
    renderer.render(scene, fsCam);
    mesh.material = keep;
    renderer.autoClear = ac;
  }

  // One interactive progressive step. Returns true if something was drawn.
  function render() {
    const now = performance.now();
    const dt = lastFrame ? now - lastFrame : 0;
    lastFrame = now;
    if (dt > 0 && dt < 400) frameMs += (dt - frameMs) * 0.2;
    timerPoll();
    if (lastStill && !tq && dt > 0 && dt < 60000) noteSampleCost(lastStill.prog, dt / lastStill.frac);
    lastStill = null;
    const P = preset();
    moving = dirty || now - lastChange < stillDelayMs;

    if (!compileLive) { compileLive = true; pumpCompile(); }
    if (!readyProg()) return false;   // first compile still running: keep the canvas (HUD shows sr.compiling)

    if (moving) {
      // TAA: a still image on screen (complete still samples in rtRead) becomes the history, so starting to orbit does
      // not flash; while the history is on screen it simply continues (before adaptScale: a scale change resets n)
      if (taaOn && !showHist) {
        if (n > 0 && drawCam.valid) {
          camCopy(histCam, drawCam);
          if (geomAt < drawCam.t) geomFrames = 0;   // the still image already shows the current geometry
          taaPass(2, rtRead, readScale);
          swapHist();
          histValid = true; showHist = true; staticFrames = 0;
        } else histValid = false;
      }
      // one sample per pixel (analytic soft shadows + tap AO) at the adaptive internal scale: jittered and resolved into the
      // TAA history, or (taa off) deterministic and upscaled by the display pass
      adaptScale(now, dt);
      prevMoving = true;
      applyBudget(true);
      uniforms.uStochastic.value = 0;
      const prog = readyProg();
      resetAccumulation();
      dirty = false; stillPhase = false;
      rtWrite.scissorTest = false;
      // TAA: one sample per internal pixel, Halton (2,3) sub-pixel jitter (16-frame cycle); else deterministic, no jitter
      const ji = (taaIdx++ % 16) + 1;
      const jit = taaOn ? [halton(ji, 2) - 0.5, halton(ji, 3) - 0.5] : false;
      prepSample(jit, 1);
      lastMovingArea = scale * scale;
      timerBegin({ still: false, prog, frac: 1, area: lastMovingArea });
      drawAccum(prog);
      timerEnd();
      if (programs[prog].broken) { dirty = true; return false; }   // failed program: retry next frame with another
      swap();   // a moving frame is never accumulated into (n stays 0)
      camGrab(drawCam);
      if (taaOn) taaResolve(jit);
      else showHist = false;
      grainSeed = (grainSeed + 1) % 4096;
      display();
      needDisplay = false;
      drawn++;
      return true;
    }
    prevMoving = false;

    // still: straight to the preset's still resolution; until the first still sample is complete (it may be split
    // into strips over several frames) the display keeps showing the last moving image (the TAA history)
    if (!stillPhase) { stillPhase = true; scale = stillScale(); resetAccumulation(); }
    if (!sampleOpen && n >= maxSpp()) {
      // converged: no GPU work, the canvas keeps the last frame (re-displayed only after a tone-map change)
      if (needDisplay) { display(); needDisplay = false; drawn++; return true; }
      return false;
    }
    applyBudget(false);

    if (!sampleOpen && n === 0 && showHist && histValid && staticFrames >= 3 && scale === 1 && camSame(histCam)) {
      // TAA: the history converged on this very view (>= 3 static resolves) is the still prior: copied in one cheap
      // full-resolution pass instead of drawing the deterministic prior, so the switch to the still phase is seamless
      taaPass(2, hRead, 1, rtWrite);
      swap();
      camGrab(drawCam);
      n = 1; accW = Math.max(P.priorWeight, 1);
      showHist = false;
      grainSeed = (grainSeed + 1) % 4096;
      drawn++;
      display();
      needDisplay = false;
      return true;
    }
    if (!sampleOpen) {
      // choose the program for this sample: a deterministic (non-stochastic) prior first, then the preset's own
      let prog = quality, stoch = 1, weight = 1;
      if (n === 0 && P.priorWeight > 0) { prog = movingProg(); stoch = 0; weight = P.priorWeight; }
      // still compiling (or failed to compile): another program meanwhile (reset when ready)
      if (!programReady(prog) || program(prog).broken) prog = readyProg();
      uniforms.uStochastic.value = stoch;
      const blend = weight / (accW + weight);
      prepSample(true, blend);
      accW += weight;
      sampleProg = prog;
      stripY = 0;
      sampleOpen = true;
    }
    // Strip height from the latest cost of one full sample of this program (re-planned every frame, so a first strip
    // that turns out heavier than estimated shrinks the following ones). Unmeasured programs are estimated from the
    // moving frames (full-resolution cost x program factor) and start with at most 1/8 of the rows, so a heavy first
    // sample (ultra) is never one multi-second draw (GPU watchdog / TDR).
    const { w, h } = internalSize();
    let cost = sampleCost[sampleProg];
    const measured = cost != null;
    if (!measured) {
      const mv = movingCost[movingProg()] ?? (gpuInfo.slow ? 2000 : 30);
      cost = mv * (sampleProg === "ultra" ? 8 : sampleProg === "high" ? 2 : 1.5) * scale * scale;   // at the still scale
    }
    let rows = Math.max(Math.ceil(h / maxStrips), Math.min(h, Math.floor((h * stillBudgetMs) / Math.max(cost, 1e-3))));
    if (!measured) rows = Math.min(rows, Math.ceil(h / 8));
    rows = Math.max(1, rows);
    strips = Math.ceil(h / rows);
    const y0 = stripY, th = Math.min(rows, h - y0);
    const frac = Math.max(th, 1) / h;
    if (th < h) { rtWrite.scissor.set(0, y0, w, th); rtWrite.scissorTest = true; }
    else rtWrite.scissorTest = false;
    timerBegin({ still: true, prog: sampleProg, frac });
    const firstDraw = !program(sampleProg).drawn;
    drawAccum(sampleProg);
    timerEnd();
    rtWrite.scissorTest = false;
    if (programs[sampleProg].broken) { resetAccumulation(); return false; }   // failed program: restart without it
    lastStill = firstDraw ? null : { prog: sampleProg, frac };   // a first draw's interval includes the compile
    stripY += th;
    if (stripY >= h) {
      swap();
      camGrab(drawCam);
      showHist = false;   // the first complete still sample replaces the TAA history on screen
      n++;
      sampleOpen = false;
      grainSeed = (grainSeed + 1) % 4096;
    }
    drawn++;
    display();
    needDisplay = false;
    return true;
  }

  // Headless / offline: spp jittered samples at full res, drawn in horizontal tile strips with a sync + yield per tile.
  // Honours the current quality (or opts.quality) with full step caps and no prior: every sample is the preset's own.
  // Tiles adapt: each tile aims at tileMs (default 1500 ms) of GPU work, so no single draw runs long enough to trip a
  // GPU watchdog (SwiftShader, weak GPUs); tileHeight sets the first tile (default 32 rows ultra, 64 otherwise).
  // Diagnostics: { moving: true, scale } renders exactly what an interactive moving frame shows (moving program and
  // budget, deterministic, no jitter, internal scale `scale` upscaled by the display pass).
  async function renderShot({ spp = 16, tileHeight = null, tileMs = 1500, onProgress = null, seed = 0, quality: q = null,
    moving: shotMoving = false, scale: shotScale = 1 } = {}) {
    await texturesReady;   // deterministic shots: baked textures are always in
    if (q) setQuality(q);
    const prog = shotMoving ? movingProg() : quality;
    programReady(prog, { sync: true });
    scale = shotMoving ? Math.min(1, Math.max(0.1, +shotScale || 1)) : 1;
    resetAccumulation(); dirty = false; stillPhase = !shotMoving; moving = shotMoving;
    showHist = false; histValid = false;   // shots never use the TAA history
    applyBudget(shotMoving);
    uniforms.uStochastic.value = quality === "draft" || shotMoving ? 0 : 1;
    if (shotMoving) spp = 1;
    grainSeed = seed;
    frameNo = (Math.round(seed) * 7919) % 1000000;
    let rows = tileHeight ?? (quality === "ultra" ? 32 : 64);
    const t0 = performance.now();
    for (let s = 0; s < spp; s++) {
      const { w, h } = prepSample(!shotMoving, 1 / (n + 1));
      for (let y = 0; y < h;) {
        const th = Math.min(Math.max(1, Math.round(rows)), h - y);
        rtWrite.scissor.set(0, y, w, th);
        rtWrite.scissorTest = true;
        const tt = performance.now();
        drawAccum(prog);
        // bound the queued work: force completion of this tile before queueing the next one
        try { gl.readPixels(0, y, 1, 1, gl.RGBA, gl.FLOAT, tmpBuf); } catch { gl.finish(); }
        const ms = performance.now() - tt;
        if (ms > 1) rows = Math.min(512, Math.max(2, rows * Math.min(2, Math.max(0.25, tileMs / ms))));
        y += th;
        await nextTask();
      }
      rtWrite.scissorTest = false;
      swap();
      n++; accW++;
      onProgress?.(n, spp, performance.now() - t0);
    }
    renderer.setRenderTarget(null);
    display();
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    return { spp: n, ms: performance.now() - t0, quality };
  }

  function dispose() {
    rtRead.dispose(); rtWrite.dispose(); hRead.dispose(); hWrite.dispose(); dispMat.dispose(); taaMat.dispose(); geo.dispose();
    for (const k of Object.keys(tex3dDefs)) uniforms[k].value?.dispose?.();
    for (const k of Object.keys(tex2dDefs)) uniforms[k].value?.dispose?.();
    for (const p of Object.values(programs)) p.mat.dispose();
    if (tq) for (const q of [...tqFree, ...tqPending.map((p) => p.q)]) gl.deleteQuery(q);
  }

  const sr = {
    model: sm,
    definition: sm.definition,
    features,
    uniforms,
    params,
    gpuInfo,
    qualities: Object.keys(SCENE_QUALITY_PRESETS),
    setParams, setTime, setCamera, render,
    // external resets (a view switch, a param the page changed itself): the still accumulation restarts and the TAA
    // history is treated like a geometry change (lower feedback for a few frames, cuts are detected from the camera)
    resetAccumulation() { resetAccumulation(); markGeom(); },
    resize, renderShot, display, dispose,
    markChanged, setQuality, setTonemap, setUniform, setTexture,
    texturesReady,
    get textures3d() { return Object.fromEntries(Object.keys(tex3dDefs).map((k) => [k, uniforms[`${k}Ready`].value === 1])); },
    get textures2d() { return Object.fromEntries(Object.keys(tex2dDefs).map((k) => [k, uniforms[`${k}Ready`].value === 1])); },
    get quality() { return quality; },
    set quality(q) { setQuality(q); },
    get shaderSource() { return program(quality).source; },
    get sampleCount() { return n; },
    get scale() { return scale; },
    set scale(v) { setScale(v); },
    get internalSize() { return internalSize(); },
    get frameMs() { return frameMs; },
    get gpuMs() { return gpuMs; },
    get sampleMs() { return sampleCost[quality] ?? null; },
    get strips() { return strips; },
    get drawn() { return drawn; },
    get converged() { return n >= maxSpp(); },
    get maxSamples() { return maxSpp(); },
    // currently effective budget (for the HUD): moving -> the moving caps / program, still -> the preset's own
    // frame-rate target of the adaptive scale; movingBudgetMs = GPU ms one moving frame may take (default 75% of the frame)
    get targetFps() { return targetFps; },
    set targetFps(v) { targetFps = Math.max(1, +v || 60); },
    get movingBudgetMs() { return budgetMs(); },
    set movingBudgetMs(v) { budgetOverride = v == null ? null : Math.max(0.5, +v); },
    // temporal accumulation of moving frames (TAAU); false = single deterministic samples upscaled by the display pass
    get taa() { return taaOn; },
    set taa(v) { v = !!v; if (v !== taaOn) { taaOn = v; histValid = false; showHist = false; } },
    get taaFeedback() { return taaFeedback; },
    set taaFeedback(v) { taaFeedback = Math.min(0.98, Math.max(0, +v || 0)); },
    get taaFeedbackAnim() { return taaFeedbackAnim; },
    set taaFeedbackAnim(v) { taaFeedbackAnim = Math.min(0.98, Math.max(0, +v || 0)); },
    get taaMs() { return taaMs; },
    get presetInfo() {
      const mov = moving;
      const prog = mov ? movingProg() : quality;
      const b = budget(quality, mov);
      const { w, h } = internalSize();
      const { lo, hi } = scaleRange();
      const info = {
        quality, moving: mov, steps: b.steps, shadowSteps: b.shadowSteps,
        aoTaps: SCENE_QUALITY_PRESETS[prog].aoTaps ?? SCENE_QUALITY_PRESETS[prog].defines.ENGINE_AO_TAPS ?? 5,
        eps: b.eps, scale, resScale: stillScale(), minScale: lo, maxScale: hi,
        internal: { w, h }, spp: n, maxSamples: maxSpp(), strips: mov ? 1 : strips,
        taa: taaOn, feedback: taaOn ? (lastFb ?? taaFeedback) : null,
      };
      if (prog === "ultra") { info.secSteps = b.secSteps; info.bounces = b.bounces; info.fireflyClamp = b.fireflyClamp; }
      return info;
    },
    get programReady() { return !!programs[quality]?.ready; },
    get programBroken() { return !!programs[quality]?.broken; },
    // null, or the program compiling right now: { quality, seconds } (queued ones follow, one at a time)
    get compiling() { return compileActive ? { quality: compileActive.q, seconds: (performance.now() - compileActive.t0) / 1000, queued: compileQueue.slice() } : null; },
    get compileMs() { return { ...compileMs }; },
  };
  return sr;
}
