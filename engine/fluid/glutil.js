// Raw WebGL2 GPGPU helpers for engine/fluid (programs with typed uniform upload, float textures, framebuffers with
// several colour attachments, a fullscreen triangle and attribute-less point draws). The fluid runs in the SAME GL
// context as the raymarcher, so its result textures are sampled by the scene program without any copy; callers that
// share the context with three.js call renderer.resetState() after a batch of passes.

const VS_FULLSCREEN = `#version 300 es
void main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`;

export function createGlUtil(gl) {
  const ext = {
    colorFloat: !!gl.getExtension('EXT_color_buffer_float'),
    floatBlend: !!gl.getExtension('EXT_float_blend'),
    floatLinear: !!gl.getExtension('OES_texture_float_linear'),
    maxDrawBuffers: gl.getParameter(gl.MAX_DRAW_BUFFERS),
  };
  const vao = gl.createVertexArray();   // attribute-less draws (gl_VertexID)

  function compile(type, src, name) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(s);
      const lines = src.split('\n').map((l, i) => `${i + 1}: ${l}`);
      const m = /ERROR: \d+:(\d+)/.exec(log || '');
      const at = m ? lines.slice(Math.max(0, +m[1] - 4), +m[1] + 2).join('\n') : '';
      throw new Error(`fluid: shader "${name}" failed to compile\n${log}\n${at}`);
    }
    return s;
  }

  // program(name, fragmentSource[, vertexSource]) -> { use(uniforms), handle }; uniforms: { name: number | array |
  // Float32Array | WebGLTexture }. Samplers get texture units in the order they are set within one use() call.
  function program(name, fs, vs = VS_FULLSCREEN) {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vs, name + ':vs'));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs, name + ':fs'));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`fluid: program "${name}" failed to link\n${gl.getProgramInfoLog(p)}`);
    const info = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const u = gl.getActiveUniform(p, i);
      const base = u.name.replace(/\[0\]$/, '');
      info[base] = { type: u.type, size: u.size, loc: gl.getUniformLocation(p, u.name) };
    }
    function use(uniforms = {}) {
      gl.useProgram(p);
      let unit = 0;
      for (const k in uniforms) {
        const u = info[k], v = uniforms[k];
        if (!u || v == null) continue;
        switch (u.type) {
          case gl.FLOAT: if (u.size > 1) gl.uniform1fv(u.loc, v); else gl.uniform1f(u.loc, v); break;
          case gl.INT: case gl.BOOL: if (u.size > 1) gl.uniform1iv(u.loc, v); else gl.uniform1i(u.loc, v); break;
          case gl.FLOAT_VEC2: gl.uniform2fv(u.loc, v); break;
          case gl.FLOAT_VEC3: gl.uniform3fv(u.loc, v); break;
          case gl.FLOAT_VEC4: gl.uniform4fv(u.loc, v); break;
          case gl.INT_VEC2: gl.uniform2iv(u.loc, v); break;
          case gl.INT_VEC3: gl.uniform3iv(u.loc, v); break;
          case gl.INT_VEC4: gl.uniform4iv(u.loc, v); break;
          case gl.FLOAT_MAT3: gl.uniformMatrix3fv(u.loc, false, v); break;
          case gl.FLOAT_MAT4: gl.uniformMatrix4fv(u.loc, false, v); break;
          case gl.SAMPLER_2D:
            gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, v); gl.uniform1i(u.loc, unit++); break;
          default: throw new Error(`fluid: uniform ${k} of program ${name} has an unsupported type`);
        }
      }
    }
    return { use, handle: p, name, has: (k) => !!info[k], dispose: () => gl.deleteProgram(p) };
  }

  // texture(w, h, format, { linear }): format 'rgba32f' | 'rgba16f' | 'r32f' | 'r16f' | 'rgba8'
  const FORMATS = {
    rgba32f: [gl.RGBA32F, gl.RGBA, gl.FLOAT], rgba16f: [gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT],
    r32f: [gl.R32F, gl.RED, gl.FLOAT], r16f: [gl.R16F, gl.RED, gl.HALF_FLOAT], rgba8: [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE],
  };
  function texture(w, h, format, { linear = false, data = null } = {}) {
    const [internal, fmt, type] = FORMATS[format];
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, fmt, type, data);
    const lin = linear && (!/32f/.test(format) || ext.floatLinear);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, lin ? gl.LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, lin ? gl.LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  // target(w, h, [formats], opts) -> { fbo, tex: [..], w, h }: one framebuffer with one colour attachment per format
  function target(w, h, formats, opts = {}) {
    const tex = formats.map((f) => texture(w, h, f, opts));
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    tex.forEach((t, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0));
    gl.drawBuffers(tex.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
    const st = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (st !== gl.FRAMEBUFFER_COMPLETE) throw new Error(`fluid: framebuffer incomplete (0x${st.toString(16)}) for ${formats.join(',')}`);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { fbo, tex, w, h, dispose() { gl.deleteFramebuffer(fbo); tex.forEach((t) => gl.deleteTexture(t)); } };
  }
  const pair = (w, h, formats, opts) => {
    const p = { read: target(w, h, formats, opts), write: target(w, h, formats, opts), swap() { const t = p.read; p.read = p.write; p.write = t; },
      dispose() { p.read.dispose(); p.write.dispose(); } };
    return p;
  };

  function bind(t, { clear = false, blend = null } = {}) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
    gl.viewport(0, 0, t.w, t.h);
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.STENCIL_TEST);
    gl.colorMask(true, true, true, true); gl.depthMask(false);
    if (clear) { gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); }
    if (blend === 'add') { gl.enable(gl.BLEND); gl.blendEquation(gl.FUNC_ADD); gl.blendFunc(gl.ONE, gl.ONE); }
    else if (blend === 'add-max') { gl.enable(gl.BLEND); gl.blendEquationSeparate(gl.FUNC_ADD, gl.MAX); gl.blendFunc(gl.ONE, gl.ONE); }
    else gl.disable(gl.BLEND);
    gl.bindVertexArray(vao);
  }
  const quad = () => gl.drawArrays(gl.TRIANGLES, 0, 3);
  const points = (count, instances = 1) => (instances > 1 ? gl.drawArraysInstanced(gl.POINTS, 0, count, instances) : gl.drawArrays(gl.POINTS, 0, count));

  // GPU timer (EXT_disjoint_timer_query_webgl2): begin()/end() around a batch; poll() -> latest ms or null
  function timer() {
    const tq = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    const pending = [], free = [];
    let active = null;
    return {
      supported: !!tq,
      begin() { if (!tq || active || pending.length > 8) return; active = free.pop() || gl.createQuery(); gl.beginQuery(tq.TIME_ELAPSED_EXT, active); },
      end() { if (!active) return; gl.endQuery(tq.TIME_ELAPSED_EXT); pending.push(active); active = null; },
      poll() {
        const out = [];
        while (tq && pending.length && gl.getQueryParameter(pending[0], gl.QUERY_RESULT_AVAILABLE)) {
          const q = pending.shift();
          if (!gl.getParameter(tq.GPU_DISJOINT_EXT)) out.push(gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
          free.push(q);
        }
        return out;
      },
    };
  }

  return { gl, ext, program, texture, target, pair, bind, quad, points, timer, VS_FULLSCREEN };
}
