// In-browser part of gpu.test.mjs: a small SDF scene with a mixed light list, rendered by every pipeline
// configuration. Results land on window.__restirTest (see gpu.test.mjs for the checks).
import { createRestirRenderer } from '../index.js';

const model = {
  schema: 'implicit.js/0.1.0', name: 'restir test', units: 'm', params: {},
  bounds: [[-4, -0.2, -4], [4, 3.2, 4]],
  scene: { maxDist: 30, maxSteps: 96, shadowSteps: 48, exposure: 1, background: [0, 0, 0], shadowBias: 0.01, aoRadius: 0.2 },
  glsl: /* glsl */ `
float tsBox(vec3 p, vec3 b) { vec3 q = abs(p) - b; return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0); }
vec2 map(vec3 p) {
  vec2 r = vec2(p.y, 1.0);
  float s = length(p - vec3(-0.7, 0.5, 0.0)) - 0.5;
  if (s < r.x) r = vec2(s, 2.0);
  float b = tsBox(p - vec3(0.9, 0.35, 0.3), vec3(0.35)) - 0.02;
  if (b < r.x) r = vec2(b, 3.0);
  float w = tsBox(p - vec3(0.0, 1.0, -2.0), vec3(3.0, 1.0, 0.1));
  if (w < r.x) r = vec2(w, 1.0);
  return r;
}
void material(float id, vec3 p, vec3 n, inout Mat m) {
  m.albedo = id < 1.5 ? vec3(0.6) : id < 2.5 ? vec3(0.8, 0.3, 0.2) : vec3(0.2, 0.5, 0.8);
  m.roughness = id < 2.5 ? 0.7 : 0.35; m.spec = 0.04;
}
void environment(inout Env e) { e.sunColor = vec3(0.0); e.skyColor = vec3(0.0); e.bounceColor = vec3(0.0); e.vignette = 0.0; e.rim = 0.0; }
`,
};

// deterministic light list: spheres and points on a ring, one spot, one tube
function lights() {
  let s = 12345;
  const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  const out = [];
  for (let i = 0; i < 22; i++) {
    const a = (i / 22) * Math.PI * 2, r = 1.2 + 1.2 * rnd();
    out.push({ type: i % 3 === 0 ? 'point' : 'sphere', pos: [Math.cos(a) * r, 0.4 + 1.6 * rnd(), Math.sin(a) * r * 0.8 + 0.4],
      color: [0.3 + 0.7 * rnd(), 0.3 + 0.7 * rnd(), 0.3 + 0.7 * rnd()], intensity: 0.25 + 0.5 * rnd(), radius: 0.05 + 0.06 * rnd() });
  }
  out.push({ type: 'spot', pos: [0.2, 2.6, 0.6], dir: [0, -1, 0], color: [1, 0.9, 0.7], intensity: 4, radius: 0.04, inner: 18, outer: 30 });
  out.push({ type: 'tube', pos: [-1.5, 2.2, -1.2], end: [1.5, 2.2, -1.2], color: [0.5, 0.8, 1], intensity: 2, radius: 0.04 });
  return out;
}

const W = 128, H = 72;
const canvas = document.getElementById('c');
const cam = { pos: [0.4, 1.7, 4.2], target: [0, 0.6, 0], fov: 40 };
const out = { errors: [], runs: {} };
window.addEventListener('error', (e) => out.errors.push(String(e.message)));

async function waitReady(rr) {
  const t0 = performance.now();
  rr.compile();
  while (!rr.ready) { if (performance.now() - t0 > 600000) throw new Error('compile timeout'); await new Promise((r) => setTimeout(r, 30)); }
}
// mean linear RGB + luminance image of an accumulated run
async function accumulated(name, opts, frames) {
  const rr = createRestirRenderer(canvas, model, { width: W, height: H, lights: lights(), taa: 0, denoise: 0, accumulate: true, ...opts });
  rr.setCamera(cam);
  await waitReady(rr);
  console.log(`compiled ${name}: ${JSON.stringify(rr.compileMs)}`);
  const t0 = performance.now();
  for (let i = 0; i < frames; i++) if (!rr.render()) throw new Error('not ready');
  const img = rr.readAccumulation();
  const glErr = rr.gl.getError();
  const lum = new Float32Array(W * H);
  let mean = 0;
  for (let i = 0; i < W * H; i++) { lum[i] = 0.2126 * img.data[i * 4] + 0.7152 * img.data[i * 4 + 1] + 0.0722 * img.data[i * 4 + 2]; mean += lum[i]; }
  out.runs[name] = { frames, mean: mean / (W * H), ms: Math.round(performance.now() - t0), glErr, compileMs: rr.compileMs, timers: rr.timerQueries };
  rr.dispose();
  console.log(`run ${name}: ${JSON.stringify(out.runs[name])}`);
  return lum;
}
// error of a run against the reference: mean ratio, and relative L1 after an 8x8 box average (removes pixel noise)
function compare(name, a, ref) {
  const B = 8; let l1 = 0, sum = 0, ma = 0, mr = 0;
  for (let by = 0; by + B <= H; by += B) for (let bx = 0; bx + B <= W; bx += B) {
    let x = 0, y = 0;
    for (let j = 0; j < B; j++) for (let i = 0; i < B; i++) { x += a[(by + j) * W + bx + i]; y += ref[(by + j) * W + bx + i]; }
    l1 += Math.abs(x - y); sum += y; ma += x; mr += y;
  }
  out.runs[name].ratio = ma / mr; out.runs[name].relL1 = l1 / sum;
}
// live pipeline (denoiser + TAA): frames to the canvas, checks the 8-bit output
async function live(name, opts, frames) {
  const rr = createRestirRenderer(canvas, model, { width: W, height: H, lights: lights(), ...opts });
  await waitReady(rr);
  let mean = 0, nan = 0, timed = 0;
  rr.onGpuFrame = () => { timed++; };
  for (let i = 0; i < frames; i++) {
    const a = i * 0.02;
    rr.setCamera({ ...cam, pos: [0.4 + Math.sin(a), 1.7, 4.2 * Math.cos(a * 0.3)] });
    rr.setTime(i / 30);
    if (!rr.render()) throw new Error('not ready');
    await new Promise((r) => setTimeout(r, 0));   // timer query results only arrive between tasks
  }
  rr.render();
  const gl = rr.gl, px = new Uint8Array(W * H * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
  for (let i = 0; i < W * H; i++) { const v = px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2]; mean += v / 3; if (!Number.isFinite(v)) nan++; }
  out.runs[name] = { frames, mean8: mean / (W * H), nan, glErr: gl.getError(), info: rr.info, compileMs: rr.compileMs, gpuMs: rr.gpuMs, timed };
  rr.dispose();
}

// run-time switches (lightScale, quality, mode, resize) on one renderer: no GL errors, still a lit image
async function liveToggle(name) {
  const rr = createRestirRenderer(canvas, model, { width: W, height: H, lights: lights(), quality: 'high' });
  rr.setCamera(cam);
  const steps = [() => {}, () => rr.set({ lightScale: 1 }), () => rr.set({ lightScale: 0.5 }), () => rr.setMode('plain'), () => rr.setQuality('ultra'),
    () => rr.setMode('restir'), () => rr.resize(W - 27, H - 9), () => rr.setQuality('high'), () => rr.setMode('reference'), () => rr.setMode('restir'), () => rr.resize(W, H)];
  let glErr = 0;
  const sizes = [];
  for (const st of steps) {
    st();
    await waitReady(rr);
    for (let i = 0; i < 3; i++) { rr.setTime(rr.frame / 30); if (!rr.render()) throw new Error('not ready'); }
    glErr = glErr || rr.gl.getError();
    sizes.push(`${rr.info.lighting.w}x${rr.info.lighting.h}`);
  }
  const gl = rr.gl, px = new Uint8Array(W * H * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let mean = 0;
  for (let i = 0; i < W * H; i++) mean += (px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2]) / 3;
  out.runs[name] = { frames: steps.length * 3, mean8: mean / (W * H), nan: 0, glErr: glErr || gl.getError(), sizes };
  rr.dispose();
}

(async () => {
  try {
    const N = +(new URLSearchParams(location.search).get('frames') || 96);
    const ref = await accumulated('reference', { mode: 'reference', refSamples: 8 }, N * 2);
    compare('reference', ref, ref);
    compare('plain-area', await accumulated('plain-area', { mode: 'plain', shadows: 'area', plainSamples: 4 }, N), ref);
    compare('restir-unbiased', await accumulated('restir-unbiased', { quality: 'ultra' }, N), ref);
    compare('restir-unbiased-1pass', await accumulated('restir-unbiased-1pass', { quality: 'ultra', spatialPasses: 1 }, N), ref);
    compare('restir-unbiased-nospatial', await accumulated('restir-unbiased-nospatial', { quality: 'ultra', spatialSamples: 0 }, N), ref);
    compare('restir-unbiased-notemporal', await accumulated('restir-unbiased-notemporal', { quality: 'ultra', temporal: 0 }, N), ref);
    compare('restir-biased-area', await accumulated('restir-biased-area', { quality: 'high', shadows: 'area', lightScale: 1 }, N), ref);
    compare('restir-biased-cone', await accumulated('restir-biased-cone', { quality: 'high', lightScale: 1 }, N), ref);
    // half-resolution lighting (the High default): same energy as full-resolution lighting
    compare('restir-half-area', await accumulated('restir-half-area', { quality: 'high', shadows: 'area' }, N), ref);
    compare('restir-half-cone', await accumulated('restir-half-cone', { quality: 'high' }, N), ref);
    compare('plain-half-cone', await accumulated('plain-half-cone', { quality: 'high', mode: 'plain', plainSamples: 4 }, N), ref);
    compare('plain-cone', await accumulated('plain-cone', { mode: 'plain', plainSamples: 4, lightScale: 1 }, N), ref);
    await live('live-draft', { quality: 'draft' }, 12);
    await live('live-high', { quality: 'high' }, 12);
    await live('live-ultra', { quality: 'ultra' }, 8);
    await live('live-plain', { quality: 'high', mode: 'plain' }, 8);
    await liveToggle('live-toggle');
  } catch (e) { out.errors.push(String(e && e.stack || e)); }
  out.done = true;
  window.__restirTest = out;
})();
