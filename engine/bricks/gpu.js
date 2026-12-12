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
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, pts);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, COLS, rows, 0, gl.RGBA, gl.FLOAT, upload);
      gl.bindTexture(gl.TEXTURE_2D, dst);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, COLS, rows, 0, gl.RGBA, gl.FLOAT, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dst, 0);
      gl.viewport(0, 0, COLS, rows);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const px = new Float32Array(pix * 4);
      gl.readPixels(0, 0, COLS, rows, gl.RGBA, gl.FLOAT, px);
      for (let i = 0; i < m; i++) out[base + i] = px[i * 4];
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, saved);
    return out;
  }

  function dispose() {
    gl.deleteProgram(prog); gl.deleteShader(vs); gl.deleteShader(fsSh);
    gl.deleteBuffer(buf); gl.deleteTexture(pts); gl.deleteTexture(dst); gl.deleteFramebuffer(fb);
  }
  return { many, dispose };
}

/** Bake with a GLSL field. Same options as bakeBrickMap, plus `glsl` and `fn`. */
export function bakeBrickMapGPU(gl, opts = {}) {
  const ev = createGpuField(gl, opts);
  try { return bakeBrickMap(ev, opts); }
  finally { ev.dispose(); }
}
