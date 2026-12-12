// New code (not part of the port): Copyright (c) 2026 Colin M. Gilchrist, MIT (see /LICENSE).
// It extends earthtojake's ported sandworm (sandworm.implicit.js, MIT, see ./NOTICE) without changing the port.
// Baked distance texture for the STATIC base of the sandworm (plinth slab + ten hoodoos = `baseAll` in sculpture()),
// valid for the finished build (build >= 5.6: plinth and every hoodoo popped, kPlinth = spire k = 1, sGround = 1).
// Still an SDF: a 3D grid of signed distances (his Z-up mm frame, R16F half floats, clamped to +-band), sampled with
// hardware trilinear filtering; near the surface the caller refines with the exact field.
//
// Browser-safe module (the model imports it): exports BAKE_META, BAKE_GLSL, BAKE_TEXTURES, bakeGLSL(meta).
// Node:  cd engine && node examples/sandworm/bake.js [--res 0.75] [--band 10] [--refine 1.5] [--port 5xxx]
//   evaluates the model's own GLSL (sculpture()'s plinth / outcrops() lines, extracted from model.glsl) in headless
//   Chrome (SwiftShader WebGL2, RGBA32F targets, short strips), writes examples/sandworm/baked/base.r16f.bin, base.json and
//   base.meta.js (the grid constants this module imports), then measures the baked field against the exact one.

// ---------------------------------------------------------------- grid metadata (written by the bake)
let META = null;
try { META = (await import('./baked/base.meta.js')).BAKE_META; } catch (e) { META = null; }
export const BAKE_META = META;

const f = (x) => { const s = (+x).toPrecision(9); return s.includes('.') || s.includes('e') ? s : s + '.0'; };

// GLSL for a given grid. p is in his frame (Z up, mm).
//   float sw_baseBakedPure(vec3 p): pure texture (shadow / AO / any lower-precision use). The grid covers the crop box
//     (+ margin) up to where the field reaches band; outside it: distance to the grid + margin (a lower bound of the
//     distance to the CROPPED piece, which is all sculpture() shows), and >= band above the top.
//   float sw_baseBaked(vec3 p, out bool exact): the same value; exact = true when |d| < SW_BAKE_REFINE, i.e. the
//     caller should evaluate the exact base there (near-surface refinement).
// Both subtract SW_BAKE_ERR (the largest measured overestimate of the baked value off the surface), so they stay
// conservative wherever they stand in for the exact field.
export function bakeGLSL(m) {
  if (!m) return /* glsl */ `
// ---------------------------------------------------------------- baked base (sandworm/bake.js): no bake on disk
#ifndef ENGINE_TEX3D
const float swBaseTexReady = 0.0;
#endif
float sw_baseBakedPure(vec3 p) { return 1e5; }
float sw_baseBaked(vec3 p, out bool exact) { exact = true; return 1e5; }
`;
  const [nx, ny, nz] = m.size;
  return /* glsl */ `
// ---------------------------------------------------------------- baked base (sandworm/bake.js, baked/base.json)
// plinth + hoodoos at build >= 5.6, his frame (mm): voxel (i,j,k) centre = SW_BAKE_LO + SW_BAKE_VOX * (i,j,k)
const vec3  SW_BAKE_LO = vec3(${f(m.origin[0])}, ${f(m.origin[1])}, ${f(m.origin[2])});
const vec3  SW_BAKE_N = vec3(${f(nx)}, ${f(ny)}, ${f(nz)});
const float SW_BAKE_VOX = ${f(m.voxel)};
const float SW_BAKE_BAND = ${f(m.band)};      // stored distances are clamped to +-band
const float SW_BAKE_REFINE = ${f(m.refine)};  // |d| below this: evaluate the exact base
const float SW_BAKE_ERR = ${f(m.err ?? 0)};   // max measured (baked - exact) for |baked| >= refine
const float SW_BAKE_MARGIN = ${f(m.margin ?? 0)}; // the grid reaches this far past the crop box (sides, bottom)
#ifndef ENGINE_TEX3D
// stand-alone compile (verify harness, no sampler3D): the bake is never used
const float swBaseTexReady = 0.0;
float sw_baseBakedPure(vec3 p) { return 1e5; }
#else
float sw_baseBakedPure(vec3 p) {
  vec3 g = (p - SW_BAKE_LO) / SW_BAKE_VOX;            // voxel coordinates
  vec3 gc = clamp(g, vec3(0.0), SW_BAKE_N - 1.0);
  float outside = length(g - gc) * SW_BAKE_VOX;      // distance to the grid box
  // outside the grid: past the sides / bottom the crop box is >= margin away (the cropped piece lies inside it);
  // above the top the field is >= band (the grid holds every point where it is below band), so blends stay identical
  float d = outside > 0.0 ? max(outside + SW_BAKE_MARGIN, g.z > SW_BAKE_N.z - 1.0 ? SW_BAKE_BAND : 0.0)
                          : texture(swBaseTex, (gc + 0.5) / SW_BAKE_N).r;
  return d - SW_BAKE_ERR;
}
#endif
float sw_baseBaked(vec3 p, out bool exact) {
  float d = sw_baseBakedPure(p);
  exact = abs(d + SW_BAKE_ERR) < SW_BAKE_REFINE;
  return d;
}
`;
}
export const BAKE_GLSL = bakeGLSL(META);
// scene.textures3d entry (file relative to the sandworm dir / the model module)
export const BAKE_TEXTURES = META ? { swBaseTex: { file: 'baked/base.r16f.bin', size: META.size, format: 'r16f', filter: 'linear', wrap: 'clamp' } } : {};

// ---------------------------------------------------------------- the base, extracted from the model's sculpture()
// The plinth / hoodoo lines of sculpture() (from `vec3 slabC` to `unionRound(slab, rocks, 2.5)`), as a function of pb.
export function baseFnGLSL(modelGlsl) {
  const m = modelGlsl.match(/vec3 slabC = vec3\(0, -4, 3\);[\s\S]*?unionRound\(slab, rocks, 2\.5\);/);
  if (!m) throw new Error('bake: could not find the plinth/hoodoo lines (vec3 slabC ... unionRound(slab, rocks, 2.5)) in model.glsl');
  const body = m[0].replace(/baseAll\s*=\s*unionRound\(slab, rocks, 2\.5\);$/, 'return unionRound(slab, rocks, 2.5);');
  if (!/return unionRound/.test(body)) throw new Error('bake: unexpected base assignment');
  return `float sw_bakeExactBase(vec3 pb) {\n  ${body}\n}\n`;
}

// ---------------------------------------------------------------- node: the bake
const isNodeMain = typeof window === 'undefined' && typeof process !== 'undefined' && process.argv && /(^|[\\/])bake\.js$/.test(process.argv[1] || '');
// (not awaited: bakeMain imports the model, which may import this module — a top-level await here would deadlock the cycle)
if (isNodeMain) bakeMain().catch((e) => { console.error(e); process.exitCode = 1; });

async function bakeMain() {
  const fs = await import('fs');
  const path = await import('path');
  const { fileURLToPath } = await import('url');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
  const RES = +arg('res', 0.8), BAND = +arg('band', 10), REFINE = +arg('refine', 1.5);
  const NERR = +arg('samples', 20000);
  const model = (await import(path.join(here, 'sandworm.implicit.js'))).default;
  const { chromium } = await import(path.join(here, '..', '..', 'node_modules', 'playwright-core', 'index.mjs'));

  // params: model defaults, finished build, exact (lod 0)
  const params = {};
  for (const [k, d] of Object.entries(model.params)) params[k] = d.default;
  params.build = 6; params.lod = 0;
  const glsl = model.glsl;
  // uniforms: every param the model GLSL does not already declare as a stand-alone const (swallow / long-worm fallbacks)
  const declared = (n) => new RegExp(`const\\s+float[^;]*\\b${n}\\b`).test(glsl);
  const uniParams = Object.keys(params).filter((n) => !declared(n));
  const PRE = `#version 300 es
precision highp float; precision highp int; precision highp sampler3D;
${uniParams.map((n) => `uniform float ${n};`).join('\n')}
uniform float iTime; uniform vec3 uCamPos; uniform mat3 uCamRot;
struct Mat { vec3 albedo; float roughness; float metal; float spec; float sss; vec3 sssColor; vec3 emissive; float bump; float bumpFreq; float occ; };
struct Env { vec3 sunDir; vec3 sunColor; vec3 skyColor; vec3 bounceColor; vec3 fogColor; float fogDensity; float fogHeight; float fogFalloff;
             float sunScatter; float exposure; float shadowSoftness; float grain; float vignette; float rim; };
float gPixel; float gRayT; int gPass;
bool engineBoxClip(vec3 ro, vec3 rd, vec3 bmin, vec3 bmax, out float t0, out float t1) {
  vec3 inv = 1.0 / rd; vec3 ta = (bmin - ro) * inv, tb = (bmax - ro) * inv;
  vec3 tn = min(ta, tb), tf = max(ta, tb); t0 = max(max(tn.x, tn.y), tn.z); t1 = min(min(tf.x, tf.y), tf.z); return t1 > max(t0, 0.0);
}
`;
  const BASEFN = baseFnGLSL(glsl);
  // bake program: pixel (i, j) of slab z0 -> 4 z slices in RGBA
  const SRC_BAKE = PRE + glsl + '\n' + BASEFN + `
uniform vec3 uOrigin; uniform float uVox; uniform float uZ0; out vec4 o;
void main() {
  gPixel = 0.0; gRayT = 0.0; gPass = 0; sw_globals();
  vec2 c = floor(gl_FragCoord.xy);
  vec4 r;
  for (int k = 0; k < 4; k++) r[k] = sw_bakeExactBase(uOrigin + uVox * vec3(c.x, c.y, uZ0 + float(k)));
  o = r;
}`;
  // check program: points in -> (exact, baked pure without ERR)
  const checkSrc = (meta) => '#version 300 es\n#define ENGINE_TEX3D 1\n' + PRE.replace('#version 300 es\n', '') +
    'uniform highp sampler3D swBaseTex; uniform float swBaseTexReady;\n' + glsl + '\n' + BASEFN + bakeGLSL({ ...meta, err: 0 }) + `
uniform highp sampler2D uIn; uniform int uMode; out vec4 o;
void main() {
  gPixel = 0.0; gRayT = 0.0; gPass = 0; sw_globals();
  vec3 p = texelFetch(uIn, ivec2(gl_FragCoord.xy), 0).xyz;
  if (uMode > 0) {                                                    // timing: 16 evaluations, exact (1) or baked (2)
    float acc = 0.0;
    for (int i = 0; i < 16; i++) { vec3 q = p + vec3(0.37, 0.21, 0.13) * float(i); acc += uMode == 1 ? sw_bakeExactBase(q) : sw_baseBakedPure(q); }
    o = vec4(acc); return;
  }
  bool ex; float b = sw_baseBaked(p, ex);
  o = vec4(sw_bakeExactBase(p), b, ex ? 1.0 : 0.0, 0.0);
}`;

  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome',
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox'] });
  const T0 = Date.now();
  try {
    const page = await browser.newPage();
    page.on('console', (m) => console.log('[page]', m.text().slice(0, 500)));
    page.setDefaultTimeout(0);
    await page.setContent('<html><body></body></html>');
    // page-side GL helpers
    await page.evaluate(({ params }) => {
      const cv = document.createElement('canvas');
      const gl = cv.getContext('webgl2');
      if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('no EXT_color_buffer_float');
      const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s).slice(0, 3000)); return s; };
      const prog = (fs) => { const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, '#version 300 es\nin vec2 a; void main(){ gl_Position = vec4(a, 0.0, 1.0); }'));
        gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.bindAttribLocation(p, 0, 'a'); gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p)); return p; };
      const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      const setParams = (p) => { gl.useProgram(p); for (const [k, v] of Object.entries(params)) { const u = gl.getUniformLocation(p, k); if (u) gl.uniform1f(u, v); } };
      const target = (W, H) => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, W, H, 0, gl.RGBA, gl.FLOAT, null);
        const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
        return { t, fb, W, H }; };
      const draw = (W, H, rows) => { gl.viewport(0, 0, W, H); gl.enable(gl.SCISSOR_TEST);
        for (let y = 0; y < H; y += rows) { gl.scissor(0, y, W, Math.min(rows, H - y)); gl.drawArrays(gl.TRIANGLES, 0, 3); gl.finish(); }
        gl.disable(gl.SCISSOR_TEST); };
      const b64 = (f32) => { const u8 = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength); let s = '';
        for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
      const unb64 = (s) => { const bin = atob(s); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); return u8.buffer; };
      window.BK = { gl, prog, setParams, target, draw, b64, unb64 };
    }, { params });

    // one bake over a grid -> Float32Array (x fastest, then y, then z)
    const bakeGrid = async (origin, vox, n, label) => {
      const [nx, ny, nz] = n;
      await page.evaluate(({ src, origin, vox, nx, ny }) => {
        const B = window.BK, gl = B.gl;
        if (!B.pBake) B.pBake = B.prog(src);
        B.setParams(B.pBake);
        gl.uniform3fv(gl.getUniformLocation(B.pBake, 'uOrigin'), origin); gl.uniform1f(gl.getUniformLocation(B.pBake, 'uVox'), vox);
        if (B.tg) { gl.deleteTexture(B.tg.t); gl.deleteFramebuffer(B.tg.fb); }
        B.tg = B.target(nx, ny);
      }, { src: SRC_BAKE, origin, vox, nx, ny });
      const out = new Float32Array(nx * ny * nz);
      const t0 = Date.now();
      for (let z0 = 0; z0 < nz; z0 += 4) {
        const s = await page.evaluate(({ z0, nx, ny }) => {
          const B = window.BK, gl = B.gl;
          gl.useProgram(B.pBake); gl.bindFramebuffer(gl.FRAMEBUFFER, B.tg.fb);
          gl.uniform1f(gl.getUniformLocation(B.pBake, 'uZ0'), z0);
          B.draw(nx, ny, Math.max(1, Math.floor(4096 / nx)));
          const px = new Float32Array(nx * ny * 4); gl.readPixels(0, 0, nx, ny, gl.RGBA, gl.FLOAT, px);
          return B.b64(px);
        }, { z0, nx, ny });
        const px = new Float32Array(Buffer.from(s, 'base64').buffer.slice(0));
        for (let k = 0; k < 4 && z0 + k < nz; k++) {
          const off = (z0 + k) * nx * ny;
          for (let i = 0; i < nx * ny; i++) out[off + i] = px[i * 4 + k];
        }
        if (z0 % 20 === 0) process.stdout.write(`\r${label} z ${z0 + 4}/${nz}  ${((Date.now() - t0) / 1000).toFixed(0)} s   `);
      }
      process.stdout.write('\n');
      return out;
    };

    // 1. coarse pass (2 mm): the region where the base field is below band (+ coarse margin)
    const CV = 2.0, CLo = [-116, -116, -16], CN = [117, 117, 56];   // x,y -116..116, z -16..94
    const coarse = await bakeGrid(CLo, CV, CN, 'coarse');
    const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    for (let k = 0; k < CN[2]; k++) for (let j = 0; j < CN[1]; j++) for (let i = 0; i < CN[0]; i++) {
      if (coarse[(k * CN[1] + j) * CN[0] + i] < BAND + CV) {
        const p = [CLo[0] + CV * i, CLo[1] + CV * j, CLo[2] + CV * k];
        for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], p[a]); hi[a] = Math.max(hi[a], p[a]); }
      }
    }
    const edge = lo.some((v, a) => v <= CLo[a]) || hi.some((v, a) => v >= CLo[a] + CV * (CN[a] - 1));
    console.log('coarse region (field < band+2):', lo, hi, edge ? 'WARNING: touches the coarse box' : '');
    // 2. fine grid: region + one coarse voxel, snapped to the fine voxel
    // clipped to his crop box [-112,-112,0]..[112,112,222] + MARGIN: sculpture() crops everything outside it
    const MARGIN = +arg('margin', 1.5), cLo = [-112, -112, 0], cHi = [112, 112, 222];
    const rLo = lo.map((v, a) => Math.max(v - CV, cLo[a] - MARGIN)), rHi = hi.map((v, a) => Math.min(v + CV, cHi[a] + MARGIN));
    const origin = rLo.map((v) => +(Math.floor(v / RES) * RES).toFixed(6));
    const size = rHi.map((v, a) => Math.ceil((v - origin[a]) / RES) + 1);
    const gHi = origin.map((v, a) => v + RES * (size[a] - 1));
    if (gHi[2] < hi[2]) throw new Error('grid top below the band region');
    const nvox = size[0] * size[1] * size[2];
    console.log(`fine grid ${size.join('x')} = ${(nvox / 1e6).toFixed(2)} M voxels, ${(nvox * 2 / 1048576).toFixed(1)} MiB at ${RES} mm`);
    const tb = Date.now();
    const fine = await bakeGrid(origin, RES, size, 'fine');
    const bakeSec = (Date.now() - tb) / 1000;
    // clamp + half floats
    const half = new Uint16Array(nvox);
    const dec = new Float32Array(nvox);
    let boundaryBelow = 0, minD = 1e9;
    for (let i = 0; i < nvox; i++) { const v = Math.max(-BAND, Math.min(BAND, fine[i])); half[i] = toHalf(v); dec[i] = fromHalf(half[i]); minD = Math.min(minD, fine[i]); }
    const [nx, ny, nz] = size;
    // margin: per face (not the top) the gap between the grid face and the cropped piece = max(gap to the crop box,
    // gap to the nearest solid voxel - one voxel); the smallest over the five faces
    const sLo = [1e9, 1e9, 1e9], sHi = [-1e9, -1e9, -1e9];
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) if (dec[(k * ny + j) * nx + i] <= 0) {
      const q = [i, j, k]; for (let a = 0; a < 3; a++) { sLo[a] = Math.min(sLo[a], q[a]); sHi[a] = Math.max(sHi[a], q[a]); } }
    const faceGap = [];
    for (let a = 0; a < 3; a++) {
      faceGap.push(Math.max(cLo[a] - origin[a], (sLo[a] - 1) * RES));
      if (a < 2) faceGap.push(Math.max(gHi[a] - cHi[a], (size[a] - 2 - sHi[a]) * RES));
    }
    const margin = Math.max(0, Math.min(...faceGap));
    console.log('face gaps (mm):', faceGap.map((v) => v.toFixed(2)).join(' '), '-> margin', margin.toFixed(2));
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      if (i && j && k && i < nx - 1 && j < ny - 1 && k < nz - 1) continue;
      if (k === nz - 1 && dec[(k * ny + j) * nx + i] < BAND) boundaryBelow++;   // top face must be clamped (sides/bottom are past the crop)
    }
    // Lipschitz of the trilinear field: per cell, |grad| <= sqrt(sum over axes of max |edge difference|^2) / voxel
    let lipMax = 0, lipAt = null; const lipHist = new Float64Array(64); let cells = 0;
    const at = (i, j, k) => dec[(k * ny + j) * nx + i];
    for (let k = 0; k < nz - 1; k++) for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
      let gx = 0, gy = 0, gz = 0;
      for (let b = 0; b < 4; b++) {
        const u = b & 1, v = b >> 1;
        gx = Math.max(gx, Math.abs(at(i + 1, j + u, k + v) - at(i, j + u, k + v)));
        gy = Math.max(gy, Math.abs(at(i + u, j + 1, k + v) - at(i + u, j, k + v)));
        gz = Math.max(gz, Math.abs(at(i + u, j + v, k + 1) - at(i + u, j + v, k)));
      }
      const L = Math.hypot(gx, gy, gz) / RES;
      if (L > lipMax) { lipMax = L; lipAt = [origin[0] + RES * (i + 0.5), origin[1] + RES * (j + 0.5), origin[2] + RES * (k + 0.5)].map((v) => +v.toFixed(2)); } lipHist[Math.min(63, Math.floor(L * 32))]++; cells++;
    }
    const lipPct = (q) => { let c = 0; for (let b = 0; b < 64; b++) { c += lipHist[b]; if (c >= q * cells) return (b + 1) / 32; } return 2; };

    // 3. error: exact vs baked (GPU trilinear through the shipped GLSL) at random points
    const meta = { origin, voxel: RES, size, band: BAND, refine: REFINE, margin };
    let seed = 987654; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const pts = [], kind = [];
    const boxLo = origin, boxHi = origin.map((v, a) => v + RES * (size[a] - 1));
    for (let i = 0; i < NERR; i++) { pts.push(...boxLo.map((v, a) => v + rnd() * (boxHi[a] - v)), 1); kind.push(0); }   // uniform in the grid box
    const near = []; for (let i = 0; i < nvox; i++) if (Math.abs(dec[i]) < 2.0) near.push(i);
    for (let i = 0; i < NERR; i++) {                                                                                    // near the surface
      const id = near[Math.floor(rnd() * near.length)]; const ii = id % nx, jj = Math.floor(id / nx) % ny, kk = Math.floor(id / (nx * ny));
      pts.push(origin[0] + RES * (ii + rnd() - 0.5), origin[1] + RES * (jj + rnd() - 0.5), origin[2] + RES * (kk + rnd() - 0.5), 1); kind.push(1);
    }
    for (let i = 0; i < NERR / 4; i++) { pts.push((rnd() * 2 - 1) * 112, (rnd() * 2 - 1) * 112, rnd() * 222, 1); kind.push(2); }   // crop box (mostly outside the grid)
    const n = kind.length, W = 256, H = Math.ceil(n / W);
    const inp = new Float32Array(W * H * 4); inp.set(pts);
    const tc = Date.now();
    const res = await page.evaluate(({ src, half, nx, ny, nz, inp, W, H }) => {
      const B = window.BK, gl = B.gl;
      const p = B.prog(src); B.setParams(p);
      const t3 = gl.createTexture(); gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_3D, t3);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);   // rows of nx halves are not 4-byte aligned
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.R16F, nx, ny, nz, 0, gl.RED, gl.HALF_FLOAT, new Uint16Array(B.unb64(half)));
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, w, gl.CLAMP_TO_EDGE);
      gl.uniform1i(gl.getUniformLocation(p, 'swBaseTex'), 1); gl.uniform1f(gl.getUniformLocation(p, 'swBaseTexReady'), 1);
      const tg = B.target(W, H);
      const ti = gl.createTexture(); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, ti);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, W, H, 0, gl.RGBA, gl.FLOAT, new Float32Array(B.unb64(inp)));
      gl.uniform1i(gl.getUniformLocation(p, 'uIn'), 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, tg.fb); gl.useProgram(p); B.draw(W, H, 8);
      const px = new Float32Array(W * H * 4); gl.readPixels(0, 0, W, H, gl.RGBA, gl.FLOAT, px);
      // timing (SwiftShader, shared CPU: indicative only): exact base vs baked sample over the same points
      const tm = {};
      for (const [k, mode] of [['exact', 1], ['baked', 2], ['exact2', 1], ['baked2', 2]]) {
        gl.uniform1i(gl.getUniformLocation(p, 'uMode'), mode); const t = performance.now(); B.draw(W, H, H); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, new Float32Array(4));
        tm[k] = (performance.now() - t) * 1000 / (W * H * 16); }
      window.BK.timing = { exactUsPerEval: Math.min(tm.exact, tm.exact2), bakedUsPerEval: Math.min(tm.baked, tm.baked2) };
      return B.b64(px);
    }, { src: checkSrc(meta), half: Buffer.from(half.buffer).toString('base64'), nx, ny, nz, inp: Buffer.from(inp.buffer).toString('base64'), W, H });
    const out = new Float32Array(Buffer.from(res, 'base64').buffer.slice(0));
    const timing = await page.evaluate(() => window.BK.timing);
    // JS trilinear of the same data (checks the GPU sampling / texel mapping)
    const triJS = (x, y, z) => {
      const g = [(x - origin[0]) / RES, (y - origin[1]) / RES, (z - origin[2]) / RES];
      const gc = g.map((v, a) => Math.min(Math.max(v, 0), size[a] - 1));
      const o = Math.hypot(g[0] - gc[0], g[1] - gc[1], g[2] - gc[2]) * RES;
      if (o > 0) return Math.max(o + margin, g[2] > size[2] - 1 ? BAND : 0);
      const i0 = gc.map((v, a) => Math.min(Math.floor(v), size[a] - 2)), fr = gc.map((v, a) => v - i0[a]);
      let s = 0;
      for (let c = 0; c < 8; c++) { const u = c & 1, v = (c >> 1) & 1, w = c >> 2;
        s += (u ? fr[0] : 1 - fr[0]) * (v ? fr[1] : 1 - fr[1]) * (w ? fr[2] : 1 - fr[2]) * at(i0[0] + u, i0[1] + v, i0[2] + w); }
      return s;
    };
    const st = { far: [], near: [], refineHit: 0, nearN: 0, gpuVsJs: 0, outsideBelow8: 0, outsideN: 0, clampedWrong: 0 };
    const worst = [], cropBad = [];
    let errFarMax = 0, errFarMin = 0, errNearAbsMax = 0; const farAbs = [], nearAbs = [], nearExactAbs = [];
    for (let i = 0; i < n; i++) {
      const ex = out[i * 4], bk = out[i * 4 + 1], flag = out[i * 4 + 2];
      st.gpuVsJs = Math.max(st.gpuVsJs, Math.abs(bk - triJS(pts[i * 4], pts[i * 4 + 1], pts[i * 4 + 2])));
      if (kind[i] === 2) {   // crop-box points: is the baked value consistent where it matters (min with the 8 mm worm blend)?
        st.outsideN++; if (Math.min(bk, 8) > Math.min(ex, 8) + 0.05) { st.outsideBelow8++; cropBad.push([+(Math.min(bk, 8) - Math.min(ex, 8)).toFixed(3), +ex.toFixed(3), +bk.toFixed(3), pts.slice(i * 4, i * 4 + 3).map((v) => +v.toFixed(2))]); }
        continue;
      }
      const q = pts.slice(i * 4, i * 4 + 3);   // stats inside the grid and above the crop floor (below it sculpture() takes -p.z)
      if (q[2] < 0 || q.some((v, a) => v < boxLo[a] || v > boxHi[a])) continue;
      const e = bk - Math.max(-BAND, Math.min(BAND, ex));   // vs the clamped exact (beyond the band the stored value is the clamp)
      worst.push([Math.abs(e), +e.toFixed(3), +ex.toFixed(3), +bk.toFixed(3), pts.slice(i * 4, i * 4 + 3).map((v) => +v.toFixed(2))]);
      if (Math.abs(bk) >= REFINE) { errFarMax = Math.max(errFarMax, e); errFarMin = Math.min(errFarMin, e); farAbs.push(Math.abs(e)); }
      if (Math.abs(ex) < 1.0) { nearAbs.push(Math.abs(e)); if (flag < 0.5) st.clampedWrong++; else st.refineHit++; st.nearN++; }
    }
    const pctl = (a, q) => { if (!a.length) return 0; const s = Float64Array.from(a).sort(); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
    const ERR = Math.ceil(Math.max(errFarMax, 0) * 1000) / 1000;
    const stats = {
      bakeSec: +bakeSec.toFixed(1), totalSec: +((Date.now() - T0) / 1000).toFixed(1), checkSec: +((Date.now() - tc) / 1000).toFixed(1),
      timingSwiftShader: Object.fromEntries(Object.entries(timing).map(([k, v]) => [k, +v.toFixed(3)])),
      samples: n, gpuVsJsMaxAbs: +st.gpuVsJs.toExponential(2),
      offSurface: { note: '|baked| >= refine, baked - clamp(exact)', n: farAbs.length, maxOver: +errFarMax.toFixed(4), maxUnder: +errFarMin.toFixed(4), meanAbs: +(farAbs.reduce((a, b) => a + b, 0) / farAbs.length).toFixed(4), p99Abs: +pctl(farAbs, 0.99).toFixed(4) },
      nearSurface: { note: '|exact| < 1 mm', n: nearAbs.length, maxAbs: +pctl(nearAbs, 1).toFixed(4), p99Abs: +pctl(nearAbs, 0.99).toFixed(4), meanAbs: +(nearAbs.reduce((a, b) => a + b, 0) / nearAbs.length).toFixed(4), flaggedExact: st.refineHit, missedRefine: st.clampedWrong },
      cropBox: { note: 'points in the crop box: min(baked, 8) > min(exact, 8) + 0.05', n: st.outsideN, bad: st.outsideBelow8, worst: cropBad.sort((a, b) => b[0] - a[0]).slice(0, 6) },
      lipschitz: { max: +lipMax.toFixed(3), p999: lipPct(0.999), p99: lipPct(0.99) },
      worst: worst.sort((a, b) => b[0] - a[0]).slice(0, 12).map((w) => w.slice(1)), topFaceVoxelsBelowBand: boundaryBelow, lipschitzMaxAt: lipAt, minStored: +minD.toFixed(3),
    };
    fs.mkdirSync(path.join(here, 'baked'), { recursive: true });
    fs.writeFileSync(path.join(here, 'baked', 'base.r16f.bin'), Buffer.from(half.buffer));
    const json = {
      what: 'sandworm base (plinth slab + ten hoodoos = baseAll in sculpture()), signed distance, his frame',
      frame: 'his mm (Z up): p_his = vec3(p.x, -p.z, p.y) * 1000 of the engine (Y-up metres)',
      origin, voxel: RES, size, format: 'r16f', band: BAND, refine: REFINE, margin, err: ERR,
      layout: 'voxel (i,j,k) centre = origin + voxel*(i,j,k); index = i + nx*(j + ny*k) (x fastest, then y, then z); little-endian IEEE half',
      file: 'base.r16f.bin', bytes: nvox * 2,
      valid: 'build >= 5.6 (kPlinth = spire k = 1, sGround = 1); independent of height/lean/headTilt/mawOpen/spineCount/roughness/palette; not for the long worm (gLong)',
      params, stats,
    };
    fs.writeFileSync(path.join(here, 'baked', 'base.json'), JSON.stringify(json, null, 2) + '\n');
    fs.writeFileSync(path.join(here, 'baked', 'base.meta.js'), `// generated by sandworm/bake.js — grid of baked/base.r16f.bin (see base.json)\nexport const BAKE_META = ${JSON.stringify({ origin, voxel: RES, size, format: 'r16f', band: BAND, refine: REFINE, margin, err: ERR })};\n`);
    console.log(JSON.stringify(stats, null, 1));
    console.log(`wrote baked/base.r16f.bin (${(nvox * 2 / 1048576).toFixed(2)} MiB), base.json, base.meta.js`);
  } finally { await browser.close(); }
}

// IEEE half conversion (round to nearest even)
function toHalf(v) {
  const f32 = new Float32Array([v]), u = new Uint32Array(f32.buffer)[0];
  const sign = (u >>> 16) & 0x8000; let exp = ((u >>> 23) & 0xff) - 127 + 15; let mant = u & 0x7fffff;
  if (exp <= 0) { if (exp < -10) return sign; mant |= 0x800000; const sh = 14 - exp; let h = mant >> sh; const rem = mant & ((1 << sh) - 1), hb = 1 << (sh - 1);
    if (rem > hb || (rem === hb && (h & 1))) h++; return sign | h; }
  if (exp >= 31) return sign | 0x7c00;
  let h = (exp << 10) | (mant >> 13); const rem = mant & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (h & 1))) h++;
  return sign | h;
}
function fromHalf(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}
