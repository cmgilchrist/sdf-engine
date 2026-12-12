// GPU baker (WebGL2 fragment passes, no compute). Browser-safe: pass a WebGL2 context.
// The field is GLSL `float <fn>(vec3 p)`. Voxels are evaluated on the GPU and quantized on the
// CPU with the same round-down as bakeBrickMap, so the Lipschitz bound is the one in quant.js.
// If the context cannot render to RGBA32F, bakeBrickMapGPU throws and the caller uses the CPU field.

import { bakeBrickMap } from './bake.js';

const VS = `#version 300 es
in vec2 a;
void main() { gl_Position = vec4(a, 0.0, 1.0); }
`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s) || 'compile failed';
    gl.deleteShader(s);
    throw new Error(log.slice(0, 1500));
  }
  return s;
}

/**
 * Build a batched evaluator. `glsl` defines `float <fn>(vec3 p)` and anything it needs.
 * Returns `{ many(Float32Array xyz) -> Float32Array, dispose() }`.
 */
export function createGpuField(gl, { glsl, fn = 'brkField' } = {}) {
  if (!gl) throw new Error('createGpuField: WebGL2 context required');
  if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('createGpuField: EXT_color_buffer_float is missing');
  const body = String(glsl || '').replace(/^\s*#version[^\n]*\n/m, '');
  const fs = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uPts;
out vec4 o;
${body}
void main() {
  vec3 p = texelFetch(uPts, ivec2(gl_FragCoord.xy), 0).xyz;
  o = vec4(${fn}(p), 0.0, 0.0, 1.0);
}
`;
  const prog = gl.createProgram();
  const vs = compile(gl, gl.VERTEX_SHADER, VS);
  const fsSh = compile(gl, gl.FRAGMENT_SHADER, fs);
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fsSh);
  gl.bindAttribLocation(prog, 0, 'a');
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || 'link failed');
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const pts = gl.createTexture();
  const dst = gl.createTexture();
  const fb = gl.createFramebuffer();
  const COLS = 256;
  const MAX_ROWS = 256;
  const chunk = COLS * MAX_ROWS;

  function many(xyz) {
    const n = xyz.length / 3 | 0;
    const out = new Float32Array(n);
    const saved = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    while (gl.getError()) { /* drop stale errors so the check after the loop is this call's */ }
    gl.disable(gl.BLEND); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.DEPTH_TEST);
    gl.colorMask(true, true, true, true);
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.uniform1i(gl.getUniformLocation(prog, 'uPts'), 0);
    // Left at 0 the driver may still not initialise it. The bake loop starts here so it is not unrolled.
    const uBase = gl.getUniformLocation(prog, 'uBase');
    if (uBase) gl.uniform1i(uBase, 0);
    for (let base = 0; base < n; base += chunk) {
      const m = Math.min(chunk, n - base);
      const rows = Math.ceil(m / COLS);
      const pix = COLS * rows;
      const upload = new Float32Array(pix * 4);
      for (let i = 0; i < m; i++) {
        const s = (base + i) * 3;
        upload[i * 4] = xyz[s]; upload[i * 4 + 1] = xyz[s + 1]; upload[i * 4 + 2] = xyz[s + 2];
      }
      // The target is set up on unit 1. Unit 0 must still hold the point texture at the draw: with
      // the target bound there the draw samples its own attachment, which WebGL rejects
      // (INVALID_OPERATION, nothing drawn, every distance reads back 0).
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, dst);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, COLS, rows, 0, gl.RGBA, gl.FLOAT, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, pts);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, COLS, rows, 0, gl.RGBA, gl.FLOAT, upload);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dst, 0);
      if (base === 0 && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, saved);
        throw new Error('createGpuField: RGBA32F framebuffer is incomplete');
      }
      gl.viewport(0, 0, COLS, rows);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const px = new Float32Array(pix * 4);
      gl.readPixels(0, 0, COLS, rows, gl.RGBA, gl.FLOAT, px);
      for (let i = 0; i < m; i++) out[base + i] = px[i * 4];
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, saved);
    const err = gl.getError();
    if (err) throw new Error(`createGpuField: GL error 0x${err.toString(16)} while evaluating the field`);
    return out;
  }

  function dispose() {
    gl.deleteProgram(prog); gl.deleteShader(vs); gl.deleteShader(fsSh);
    gl.deleteBuffer(buf); gl.deleteTexture(pts); gl.deleteTexture(dst); gl.deleteFramebuffer(fb);
  }
  return { many, dispose };
}

/**
 * Worst |gpu - cpu| over `n` pseudo-random points of `bounds`. `ref(x, y, z)` is the CPU field.
 * A driver that returns a constant, zeros or half-float garbage shows up here before a bake uses it.
 */
export function checkGpuField(ev, ref, bounds, n = 512) {
  const pts = new Float32Array(n * 3);
  let s = 0x9e3779b9;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  for (let i = 0; i < n; i++) {
    for (let a = 0; a < 3; a++) pts[i * 3 + a] = bounds.min[a] + rnd() * (bounds.max[a] - bounds.min[a]);
  }
  const got = ev.many(pts);
  let maxAbs = 0, lo = Infinity, hi = -Infinity;
  for (let i = 0; i < n; i++) {
    const g = got[i];
    const e = Math.abs(g - ref(pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]));
    if (!(e <= maxAbs)) maxAbs = Number.isNaN(e) ? Infinity : e;
    if (g < lo) lo = g;
    if (g > hi) hi = g;
  }
  return { n, maxAbs, min: lo, max: hi };
}

/**
 * Bake with a GLSL field. Same options as bakeBrickMap, plus `glsl` and `fn`.
 * `verify(x, y, z)`: optional CPU reference of the same field. The evaluator is compared with it
 * first and the bake throws when they differ by more than `verifyTol` (default 1e-3 m), so the
 * caller falls back to the CPU bake instead of shipping a wrong map. The result is `map.gpuCheck`.
 */
export function bakeBrickMapGPU(gl, opts = {}) {
  const ev = createGpuField(gl, opts);
  try {
    let check = null;
    if (typeof opts.verify === 'function') {
      check = checkGpuField(ev, opts.verify, opts.bounds, opts.verifyPoints || 512);
      const tol = opts.verifyTol == null ? 1e-3 : +opts.verifyTol;
      if (!(check.maxAbs <= tol)) {
        throw new Error(`bakeBrickMapGPU: GPU field differs from the CPU reference by ${check.maxAbs} m (range ${check.min}..${check.max})`);
      }
    }
    const map = bakeBrickMap(ev, opts);
    map.gpuCheck = check;
    return map;
  } finally { ev.dispose(); }
}
