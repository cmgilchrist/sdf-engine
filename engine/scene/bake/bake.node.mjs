// Copyright (c) 2026 Colin M. Gilchrist, MIT (see /LICENSE).
// Node baker: evaluates ANY static GLSL distance function `float <fnName>(vec3 p)` in headless Chrome (SwiftShader
// WebGL2, RGBA32F targets, short scissor strips, 4 z slices per pass) over a 3D grid, and writes an R16F distance
// texture + metadata; then measures the shipped sampler (bake.glsl.js) against the exact field to get ERR.
//   1. coarse pass over coarse = { origin, voxel, size }: the region where the field is below band (+ one coarse voxel)
//   2. fine pass at res over that region (clipped to crop + margin when a crop box is given), clamp to +-band, halves
//   3. margin = smallest gap between a grid face (not the top face) and the piece; Lipschitz of the trilinear field
//   4. ERR = max (baked - clamp(exact)) over random points with |baked| >= refine (GPU trilinear via the shipped GLSL)
// Writes <outDir>/<name>.r16f.bin, <name>.json (grid + stats), <name>.meta.js (export const BAKE_META = {...}).
// Not browser-safe (node + playwright-core); the browser side is bake.glsl.js / index.js.
//
// API:  import { bakeField } from './bake.node.mjs';  await bakeField({ glsl, fnName, coarse, res, outDir, name, ... })
//   glsl      GLSL that defines `float <fnName>(vec3)` (and whatever it needs)
//   prelude   declarations placed before glsl (engine stand-ins, uniforms the glsl reads); '#version' lines are dropped
//   init      GLSL statements run at the top of main() before evaluating (globals setup)
//   uniforms  { name: number | number[2..4] } set on every program (declare them in prelude)
//   coarse    { origin: [x,y,z], voxel, size: [nx,ny,nz] }  must enclose the whole band region
//   crop      { lo, hi } optional: the piece the scene shows lies inside; the fine grid is clipped to crop + margin
//   res, band = 10, refine = 1.5, margin = 1.5 (crop padding), samples = 20000, topAxis = 'z' | 'x' | 'y' | null
//   errRegion { lo, hi } optional: points counted in the error stats (default crop, else the grid box)
//   cap       crop-box check compares min(baked, cap) with min(exact, cap) (default band)
//   what, json (extra fields for <name>.json), metaHeader (first line of <name>.meta.js), chrome (executable), quiet
// CLI:  flock /tmp/sdf-chrome.lock node engine/scene/bake/bake.node.mjs --spec spec.mjs [--outDir dir]
//   spec.mjs default-exports the options object (or a (possibly async) function returning it).

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { toHalf, fromHalf } from './half.js';
import { bakedFieldGLSL, sampleBakedJS } from './bake.glsl.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const AX = { x: 0, y: 1, z: 2 };
// base64 -> Float32Array (copy: node may decode small buffers into a shared pool at a non-zero byteOffset)
const f32b64 = (s) => { const b = Buffer.from(s, 'base64'); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
const CHROME_ARGS = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox'];

export async function bakeField(o) {
  const { glsl, fnName, coarse, res: RES, outDir, name } = o;
  for (const [k, v] of Object.entries({ glsl, fnName, coarse, res: RES, outDir, name })) if (v == null) throw new Error(`bakeField: missing ${k}`);
  const BAND = o.band ?? 10, REFINE = o.refine ?? 1.5, NERR = o.samples ?? 20000, PAD = o.margin ?? 1.5;
  const topAxis = o.topAxis === undefined ? 'z' : o.topAxis, TA = topAxis === null ? -1 : AX[topAxis];
  if (topAxis !== null && TA === undefined) throw new Error(`bakeField: topAxis must be 'x', 'y', 'z' or null`);
  const uniforms = o.uniforms ?? {}, init = o.init ?? '', crop = o.crop ?? null;
  const log = o.quiet ? () => {} : (...a) => console.log(...a);
  const prog = o.quiet ? () => {} : (s) => process.stdout.write(s);
  const { chromium } = await import(pathToFileURL(path.join(here, '..', '..', 'node_modules', 'playwright-core', 'index.mjs')).href);

  const PRE = 'precision highp float; precision highp int; precision highp sampler3D;\n' + (o.prelude ?? '').replace(/^\s*#version[^\n]*\n/m, '') + '\n';
  // bake program: pixel (i, j) of slab z0 -> 4 z slices in RGBA
  const SRC_BAKE = '#version 300 es\n' + PRE + glsl + `
uniform vec3 uOrigin; uniform float uVox; uniform float uZ0; out vec4 o;
void main() {
  ${init}
  vec2 c = floor(gl_FragCoord.xy);
  vec4 r;
  for (int k = 0; k < 4; k++) r[k] = ${fnName}(uOrigin + uVox * vec3(c.x, c.y, uZ0 + float(k)));
  o = r;
}`;
  // check program: points in -> (exact, baked pure without ERR, refine flag). The caller's glsl compiles without
  // ENGINE_TEX3D (its own baked stand-ins stay stubs); the check sampler gets it defined after.
  const checkSrc = (meta) => '#version 300 es\n' + PRE + glsl + '\n#ifndef ENGINE_TEX3D\n#define ENGINE_TEX3D 1\n#endif\n' +
    'uniform highp sampler3D bkCheckTex;\n' + bakedFieldGLSL({ meta: { ...meta, err: 0 }, fn: 'bk_check', tex: 'bkCheckTex', ready: 'bkCheckTexReady', consts: 'BK_CHECK', topAxis }) + `
uniform highp sampler2D uIn; uniform int uMode; uniform float uVoxT; out vec4 o;
void main() {
  ${init}
  vec3 p = texelFetch(uIn, ivec2(gl_FragCoord.xy), 0).xyz;
  if (uMode > 0) {                                                    // timing: 16 evaluations, exact (1) or baked (2)
    float acc = 0.0;
    for (int i = 0; i < 16; i++) { vec3 q = p + vec3(0.37, 0.21, 0.13) * float(i) * uVoxT; acc += uMode == 1 ? ${fnName}(q) : bk_checkPure(q); }
    o = vec4(acc); return;
  }
  bool ex; float b = bk_check(p, ex);
  o = vec4(${fnName}(p), b, ex ? 1.0 : 0.0, 0.0);
}`;

  const browser = await chromium.launch({ executablePath: o.chrome ?? '/usr/bin/google-chrome', args: CHROME_ARGS });
  const T0 = Date.now();
  try {
    const page = await browser.newPage();
    page.on('console', (m) => log('[page]', m.text().slice(0, 500)));
    page.setDefaultTimeout(0);
    await page.setContent('<html><body></body></html>');
    // page-side GL helpers
    await page.evaluate(({ uniforms }) => {
      const cv = document.createElement('canvas');
      const gl = cv.getContext('webgl2');
      if (!gl) throw new Error('no webgl2');
      if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('no EXT_color_buffer_float');
      const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s).slice(0, 3000)); return s; };
      const prog = (fs) => { const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, '#version 300 es\nin vec2 a; void main(){ gl_Position = vec4(a, 0.0, 1.0); }'));
        gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.bindAttribLocation(p, 0, 'a'); gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p)); return p; };
      const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      const setUniforms = (p) => { gl.useProgram(p); for (const [k, v] of Object.entries(uniforms)) { const u = gl.getUniformLocation(p, k); if (!u) continue;
        if (typeof v === 'number') gl.uniform1f(u, v); else gl['uniform' + v.length + 'fv'](u, v); } };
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
      window.BK = { gl, prog, setUniforms, target, draw, b64, unb64 };
    }, { uniforms });

    // one bake over a grid -> Float32Array (x fastest, then y, then z)
    const bakeGrid = async (origin, vox, n, label) => {
      const [nx, ny, nz] = n;
      await page.evaluate(({ src, origin, vox, nx, ny }) => {
        const B = window.BK, gl = B.gl;
        if (!B.pBake) B.pBake = B.prog(src);
        B.setUniforms(B.pBake);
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
        const px = f32b64(s);
        for (let k = 0; k < 4 && z0 + k < nz; k++) {
          const off = (z0 + k) * nx * ny;
          for (let i = 0; i < nx * ny; i++) out[off + i] = px[i * 4 + k];
        }
        if (z0 % 20 === 0) prog(`\r${label} z ${Math.min(z0 + 4, nz)}/${nz}  ${((Date.now() - t0) / 1000).toFixed(0)} s   `);
      }
      prog('\n');
      return out;
    };

    // 1. coarse pass: the region where the field is below band (+ one coarse voxel)
    const CV = coarse.voxel, CLo = coarse.origin, CN = coarse.size;
    const cvals = await bakeGrid(CLo, CV, CN, 'coarse');
    const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    for (let k = 0; k < CN[2]; k++) for (let j = 0; j < CN[1]; j++) for (let i = 0; i < CN[0]; i++) {
      if (cvals[(k * CN[1] + j) * CN[0] + i] < BAND + CV) {
        const p = [CLo[0] + CV * i, CLo[1] + CV * j, CLo[2] + CV * k];
        for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], p[a]); hi[a] = Math.max(hi[a], p[a]); }
      }
    }
    if (lo[0] > hi[0]) throw new Error('bakeField: the field is >= band everywhere on the coarse grid');
    const edge = lo.some((v, a) => v <= CLo[a]) || hi.some((v, a) => v >= CLo[a] + CV * (CN[a] - 1));
    log(`coarse region (field < band+${CV}):`, lo, hi, edge ? 'WARNING: touches the coarse box' : '');
    // 2. fine grid: region + one coarse voxel, clipped to crop + margin, snapped to the fine voxel
    const cLo = crop ? crop.lo : null, cHi = crop ? crop.hi : null;
    const rLo = lo.map((v, a) => crop ? Math.max(v - CV, cLo[a] - PAD) : v - CV), rHi = hi.map((v, a) => crop ? Math.min(v + CV, cHi[a] + PAD) : v + CV);
    const origin = rLo.map((v) => +(Math.floor(v / RES) * RES).toFixed(6));
    const size = rHi.map((v, a) => Math.ceil((v - origin[a]) / RES) + 1);
    const gHi = origin.map((v, a) => v + RES * (size[a] - 1));
    if (TA >= 0 && gHi[TA] < hi[TA]) throw new Error('bakeField: grid top below the band region (crop box too low for topAxis?)');
    const nvox = size[0] * size[1] * size[2];
    log(`fine grid ${size.join('x')} = ${(nvox / 1e6).toFixed(2)} M voxels, ${(nvox * 2 / 1048576).toFixed(1)} MiB at ${RES}`);
    const tb = Date.now();
    const fine = await bakeGrid(origin, RES, size, 'fine');
    const bakeSec = (Date.now() - tb) / 1000;
    // clamp + half floats
    const half = new Uint16Array(nvox), dec = new Float32Array(nvox);
    let minD = 1e9;
    for (let i = 0; i < nvox; i++) { half[i] = toHalf(Math.max(-BAND, Math.min(BAND, fine[i]))); dec[i] = fromHalf(half[i]); minD = Math.min(minD, fine[i]); }
    const [nx, ny, nz] = size;
    // margin: per face (not the top face) the gap between the grid face and the piece = max(gap to the crop box,
    // gap to the nearest solid voxel - one voxel); the smallest over the faces
    const sLo = [1e9, 1e9, 1e9], sHi = [-1e9, -1e9, -1e9];
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) if (dec[(k * ny + j) * nx + i] <= 0) {
      const q = [i, j, k]; for (let a = 0; a < 3; a++) { sLo[a] = Math.min(sLo[a], q[a]); sHi[a] = Math.max(sHi[a], q[a]); } }
    const faceGap = [];
    for (let a = 0; a < 3; a++) {
      faceGap.push(Math.max(crop ? cLo[a] - origin[a] : -Infinity, (sLo[a] - 1) * RES));
      if (a !== TA) faceGap.push(Math.max(crop ? gHi[a] - cHi[a] : -Infinity, (size[a] - 2 - sHi[a]) * RES));
    }
    const margin = Math.max(0, Math.min(...faceGap));
    log('face gaps:', faceGap.map((v) => v.toFixed(3)).join(' '), '-> margin', margin.toFixed(3));
    // top face must be clamped (the outside rule returns >= band past it)
    let boundaryBelow = 0;
    if (TA >= 0) for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      if ([i, j, k][TA] === size[TA] - 1 && dec[(k * ny + j) * nx + i] < BAND) boundaryBelow++;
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
      if (L > lipMax) { lipMax = L; lipAt = [origin[0] + RES * (i + 0.5), origin[1] + RES * (j + 0.5), origin[2] + RES * (k + 0.5)].map((v) => +v.toFixed(4)); }
      lipHist[Math.min(63, Math.floor(L * 32))]++; cells++;
    }
    const lipPct = (q) => { let c = 0; for (let b = 0; b < 64; b++) { c += lipHist[b]; if (c >= q * cells) return (b + 1) / 32; } return 2; };

    // 3. error: exact vs baked (GPU trilinear through the shipped GLSL) at random points
    const meta = { origin, voxel: RES, size, format: 'r16f', band: BAND, refine: REFINE, margin };
    if (topAxis !== 'z') meta.topAxis = topAxis;
    let seed = 987654; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const pts = [], kind = [];
    const boxLo = origin, boxHi = gHi;
    for (let i = 0; i < NERR; i++) { pts.push(...boxLo.map((v, a) => v + rnd() * (boxHi[a] - v)), 1); kind.push(0); }   // uniform in the grid box
    const nearPick = o.nearPick ?? Math.max(REFINE * 4 / 3, 2 * RES), nearThr = o.nearSurface ?? REFINE * 2 / 3;
    const near = []; for (let i = 0; i < nvox; i++) if (Math.abs(dec[i]) < nearPick) near.push(i);
    if (near.length) for (let i = 0; i < NERR; i++) {                                                                  // near the surface
      const id = near[Math.floor(rnd() * near.length)]; const ii = id % nx, jj = Math.floor(id / nx) % ny, kk = Math.floor(id / (nx * ny));
      pts.push(origin[0] + RES * (ii + rnd() - 0.5), origin[1] + RES * (jj + rnd() - 0.5), origin[2] + RES * (kk + rnd() - 0.5), 1); kind.push(1);
    }
    if (crop) for (let i = 0; i < NERR / 4; i++) { pts.push(...cLo.map((v, a) => v + rnd() * (cHi[a] - v)), 1); kind.push(2); }   // crop box (partly outside the grid)
    const n = kind.length, W = 256, H = Math.ceil(n / W);
    const inp = new Float32Array(W * H * 4); inp.set(pts);
    const tc = Date.now();
    const resB64 = await page.evaluate(({ src, half, nx, ny, nz, inp, W, H, vox }) => {
      const B = window.BK, gl = B.gl;
      const p = B.prog(src); B.setUniforms(p);
      gl.uniform1f(gl.getUniformLocation(p, 'uVoxT'), vox);
      const t3 = gl.createTexture(); gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_3D, t3);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);   // rows of nx halves are not 4-byte aligned
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.R16F, nx, ny, nz, 0, gl.RED, gl.HALF_FLOAT, new Uint16Array(B.unb64(half)));
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, w, gl.CLAMP_TO_EDGE);
      gl.uniform1i(gl.getUniformLocation(p, 'bkCheckTex'), 1);
      const tg = B.target(W, H);
      const ti = gl.createTexture(); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, ti);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, W, H, 0, gl.RGBA, gl.FLOAT, new Float32Array(B.unb64(inp)));
      gl.uniform1i(gl.getUniformLocation(p, 'uIn'), 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, tg.fb); gl.useProgram(p); gl.uniform1i(gl.getUniformLocation(p, 'uMode'), 0); B.draw(W, H, 8);
      const px = new Float32Array(W * H * 4); gl.readPixels(0, 0, W, H, gl.RGBA, gl.FLOAT, px);
      // timing (SwiftShader, shared CPU: indicative only): exact field vs baked sample over the same points
      const tm = {};
      for (const [k, mode] of [['exact', 1], ['baked', 2], ['exact2', 1], ['baked2', 2]]) {
        gl.uniform1i(gl.getUniformLocation(p, 'uMode'), mode); const t = performance.now(); B.draw(W, H, H); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, new Float32Array(4));
        tm[k] = (performance.now() - t) * 1000 / (W * H * 16); }
      window.BK.timing = { exactUsPerEval: Math.min(tm.exact, tm.exact2), bakedUsPerEval: Math.min(tm.baked, tm.baked2) };
      return B.b64(px);
    }, { src: checkSrc(meta), half: Buffer.from(half.buffer, half.byteOffset, half.byteLength).toString('base64'), nx, ny, nz, inp: Buffer.from(inp.buffer).toString('base64'), W, H, vox: RES });
    const out = f32b64(resB64);
    const timing = await page.evaluate(() => window.BK.timing);
    // JS trilinear of the same data (checks the GPU sampling / texel mapping)
    const triJS = sampleBakedJS({ ...meta, err: 0 }, dec);
    const cap = o.cap ?? BAND, cropTol = o.cropTol ?? RES / 16;
    const eLo = o.errRegion ? o.errRegion.lo : crop ? cLo : boxLo, eHi = o.errRegion ? o.errRegion.hi : crop ? cHi : boxHi;
    const st = { refineHit: 0, gpuVsJs: 0, cropBad: 0, cropN: 0, missed: 0 };
    const worst = [], cropBad = [];
    let errFarMax = 0, errFarMin = 0; const farAbs = [], nearAbs = [];
    const r3 = (q) => q.map((v) => +v.toFixed(4));
    for (let i = 0; i < n; i++) {
      const ex = out[i * 4], bk = out[i * 4 + 1], flag = out[i * 4 + 2];
      const q = pts.slice(i * 4, i * 4 + 3);
      st.gpuVsJs = Math.max(st.gpuVsJs, Math.abs(bk - triJS(q[0], q[1], q[2])));
      if (kind[i] === 2) {   // crop-box points: is the baked value consistent where it matters (min with cap)?
        st.cropN++; if (Math.min(bk, cap) > Math.min(ex, cap) + cropTol) { st.cropBad++; cropBad.push([+(Math.min(bk, cap) - Math.min(ex, cap)).toFixed(4), +ex.toFixed(4), +bk.toFixed(4), r3(q)]); }
        continue;
      }
      if (q.some((v, a) => v < boxLo[a] || v > boxHi[a] || v < eLo[a] || v > eHi[a])) continue;   // stats inside the grid and the error region
      const e = bk - Math.max(-BAND, Math.min(BAND, ex));   // vs the clamped exact (beyond the band the stored value is the clamp)
      worst.push([Math.abs(e), +e.toFixed(4), +ex.toFixed(4), +bk.toFixed(4), r3(q)]);
      if (Math.abs(bk) >= REFINE) { errFarMax = Math.max(errFarMax, e); errFarMin = Math.min(errFarMin, e); farAbs.push(Math.abs(e)); }
      if (Math.abs(ex) < nearThr) { nearAbs.push(Math.abs(e)); if (flag < 0.5) st.missed++; else st.refineHit++; }
    }
    const pctl = (a, q) => { if (!a.length) return 0; const s = Float64Array.from(a).sort(); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
    const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
    const ERR = Math.ceil(Math.max(errFarMax, 0) * 1000) / 1000;
    meta.err = ERR;
    const stats = {
      bakeSec: +bakeSec.toFixed(1), totalSec: +((Date.now() - T0) / 1000).toFixed(1), checkSec: +((Date.now() - tc) / 1000).toFixed(1),
      timingSwiftShader: Object.fromEntries(Object.entries(timing).map(([k, v]) => [k, +v.toFixed(3)])),
      samples: n, gpuVsJsMaxAbs: +st.gpuVsJs.toExponential(2),
      offSurface: { note: '|baked| >= refine, baked - clamp(exact)', n: farAbs.length, maxOver: +errFarMax.toFixed(4), maxUnder: +errFarMin.toFixed(4), meanAbs: +mean(farAbs).toFixed(4), p99Abs: +pctl(farAbs, 0.99).toFixed(4) },
      nearSurface: { note: `|exact| < ${+nearThr.toFixed(4)}`, n: nearAbs.length, maxAbs: +pctl(nearAbs, 1).toFixed(4), p99Abs: +pctl(nearAbs, 0.99).toFixed(4), meanAbs: +mean(nearAbs).toFixed(4), flaggedExact: st.refineHit, missedRefine: st.missed },
      ...(crop ? { cropBox: { note: `points in the crop box: min(baked, ${cap}) > min(exact, ${cap}) + ${+cropTol.toFixed(4)}`, n: st.cropN, bad: st.cropBad, worst: cropBad.sort((a, b) => b[0] - a[0]).slice(0, 6) } } : {}),
      lipschitz: { max: +lipMax.toFixed(3), p999: lipPct(0.999), p99: lipPct(0.99) },
      worst: worst.sort((a, b) => b[0] - a[0]).slice(0, 12).map((w) => w.slice(1)), topFaceVoxelsBelowBand: TA >= 0 ? boundaryBelow : null, lipschitzMaxAt: lipAt, minStored: +minD.toFixed(4),
      coarseTouchesBox: edge,
    };
    fs.mkdirSync(outDir, { recursive: true });
    const files = { bin: path.join(outDir, name + '.r16f.bin'), json: path.join(outDir, name + '.json'), meta: path.join(outDir, name + '.meta.js') };
    fs.writeFileSync(files.bin, Buffer.from(half.buffer));
    const json = {
      what: o.what ?? `baked signed distance of ${fnName}`,
      ...meta, err: ERR, topAxis,
      layout: 'voxel (i,j,k) centre = origin + voxel*(i,j,k); index = i + nx*(j + ny*k) (x fastest, then y, then z); little-endian IEEE half',
      file: name + '.r16f.bin', bytes: nvox * 2, crop,
      ...(o.json ?? {}),
      uniforms, stats,
    };
    fs.writeFileSync(files.json, JSON.stringify(json, null, 2) + '\n');
    const header = o.metaHeader ?? `// generated by engine/scene/bake/bake.node.mjs — grid of ${name}.r16f.bin (see ${name}.json)`;
    fs.writeFileSync(files.meta, `${header}\nexport const BAKE_META = ${JSON.stringify(meta)};\n`);
    log(JSON.stringify(stats, null, 1));
    log(`wrote ${name}.r16f.bin (${(nvox * 2 / 1048576).toFixed(2)} MiB), ${name}.json, ${name}.meta.js`);
    return { meta, stats, files, half };
  } finally { await browser.close(); }
}

// ---------------------------------------------------------------- CLI
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
  const spec = arg('spec');
  if (!spec) { console.error('usage: node engine/scene/bake/bake.node.mjs --spec spec.mjs [--outDir dir]'); process.exit(2); }
  (async () => {
    let opts = (await import(pathToFileURL(path.resolve(spec)).href)).default;
    if (typeof opts === 'function') opts = await opts();
    if (arg('outDir')) opts = { ...opts, outDir: arg('outDir') };
    await bakeField(opts);
  })().catch((e) => { console.error(e); process.exitCode = 1; });
}
