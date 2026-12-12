// Numeric self-check of a baked map on the GPU that will draw it. Browser only.
// A small sphere trace of the brick sampler and of the exact GLSL field runs in its own WebGL2
// context with the map's real textures (rgba8 atlas, r32f volumes), and the numbers come back as
// floats. A wrong bake, a wrong texel decode or a precision problem moves these numbers; a frame
// time does not. `probeBrickMap` never throws: a failure is `{ ok: false, error }`.
//
//   hitBrick / hitExact   fraction of probe rays that reach a surface in each field
//   maskDiff              fraction of rays where only one of the two hits
//   surfErrMean / Max     exact distance at the brick hit point (metres; 0..~2E on a sound map)
//   overMax               largest brick sample at an exact hit point (must be <= ~0: conservative)
//   dtMedian              median |t_brick - t_exact| over rays that hit in both

import { brickSampleGLSL } from './glsl.js';

const VS = `#version 300 es
in vec2 a;
void main() { gl_Position = vec4(a, 0.0, 1.0); }
`;

function shader(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error((gl.getShaderInfoLog(s) || 'compile failed').slice(0, 1200));
  return s;
}

/**
 * opts:
 *   glsl, fn        exact field, `float <fn>(vec3 p)` (the bake GLSL; a `uniform int uBase` is set to 0)
 *   camera          { pos, target, fov } (vertical fov, degrees)
 *   w, h            probe size (default 160 x 90)
 *   maxDist, steps  march limits (default 120 m, 320 steps)
 *   bounds          { min, max } rays are clipped to this box (default: the level-0 brick grid). Outside the
 *                   grid the sampler's bound is the grid floor minus the distance, which is negative, so a
 *                   march has to start inside, exactly like the scene's sceneBounds clip.
 *   tight           probe the display variant (<fn>Tight) for the hit points; `overMax` always uses the conservative sample
 *   tolerance       pass thresholds, see `limits` in the result
 */
export function probeBrickMap(map, opts = {}) {
  const w = opts.w || 160, h = opts.h || 90;
  const out = { ok: false, w, h };
  let gl = null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    gl = canvas.getContext('webgl2', { antialias: false, powerPreference: 'high-performance' });
    if (!gl) throw new Error('no WebGL2 context');
    if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('EXT_color_buffer_float is missing');
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    out.renderer = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : '';
    const fn = opts.fn || 'brkField';
    const body = String(opts.glsl || '').replace(/^\s*#version[^\n]*\n/m, '');
    const E = map.levels[0].E;
    const fs = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler3D;
uniform sampler2D brkAtlas;
uniform sampler3D brkIndir;
uniform sampler3D brkFeat;
uniform sampler3D brkAnch;
const float brkAtlasReady = 1.0, brkIndirReady = 1.0, brkFeatReady = 1.0, brkAnchReady = 1.0;
uniform vec3 uPos, uFwd, uRight, uUp;
uniform vec2 uRes;
uniform float uTan, uMaxDist;
uniform int uSteps;
uniform vec3 uLo, uHi;
out vec4 o;
${body}
${brickSampleGLSL(map, { fn: 'prbBrick' })}
float prbDraw(vec3 p) { return ${opts.tight ? 'prbBrickTight(p, 0.0)' : 'prbBrick(p, 0.0)'}; }
float prbField(int which, vec3 p) { return which == 0 ? prbDraw(p) : ${fn}(p); }
float prbMarch(int which, vec3 ro, vec3 rd) {
  vec3 inv = 1.0 / (rd + vec3(equal(rd, vec3(0.0))) * 1.0e-9);
  vec3 ta = (uLo - ro) * inv, tb = (uHi - ro) * inv;
  vec3 tn = min(ta, tb), tf = max(ta, tb);
  float t = max(max(max(tn.x, tn.y), tn.z), 0.0);
  float tEnd = min(min(min(tf.x, tf.y), tf.z), uMaxDist);
  if (t >= tEnd) return -1.0;
  for (int i = 0; i < uSteps; i++) {
    float d = prbField(which, ro + rd * t);
    if (d < 1.0e-3 + 5.0e-4 * t) return t;
    t += d;
    if (t > tEnd) break;
  }
  return -1.0;
}
void main() {
  vec2 ndc = (gl_FragCoord.xy / uRes) * 2.0 - 1.0;
  vec3 rd = normalize(uFwd + uRight * (ndc.x * uTan * uRes.x / uRes.y) + uUp * (ndc.y * uTan));
  float tb = prbMarch(0, uPos, rd);
  float te = prbMarch(1, uPos, rd);
  float atBrick = tb >= 0.0 ? ${fn}(uPos + rd * tb) : 0.0;
  float atExact = te >= 0.0 ? prbBrick(uPos + rd * te, 0.0) : 0.0;
  o = vec4(tb, te, atBrick, atExact);
}
`;
    const prog = gl.createProgram();
    gl.attachShader(prog, shader(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, shader(gl, gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(prog, 0, 'a');
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error((gl.getProgramInfoLog(prog) || 'link failed').slice(0, 1200));
    gl.useProgram(prog);
    const U = (n) => gl.getUniformLocation(prog, n);

    // Render target first, on a unit no sampler uses, and unbound again (no feedback loop).
    gl.activeTexture(gl.TEXTURE7);
    const dst = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, dst);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dst, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('RGBA32F framebuffer is incomplete');

    const g = map.gpu;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, g.atlasW, g.atlasH, 0, gl.RGBA, gl.UNSIGNED_BYTE, g.atlas);
    gl.uniform1i(U('brkAtlas'), 0);
    [['brkIndir', g.indir], ['brkFeat', g.feat], ['brkAnch', g.anch]].forEach(([name, data], i) => {
      gl.activeTexture(gl.TEXTURE1 + i);
      gl.bindTexture(gl.TEXTURE_3D, gl.createTexture());
      for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_3D, p, gl.NEAREST);
      for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, p, gl.CLAMP_TO_EDGE);
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.R32F, g.size3[0], g.size3[1], g.size3[2], 0, gl.RED, gl.FLOAT, data);
      gl.uniform1i(U(name), 1 + i);
    });

    const cam = opts.camera || { pos: [10, 6, 14], target: [0, 0.5, 0], fov: 40 };
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
    const fwd = norm(sub(cam.target, cam.pos));
    const right = norm(cross(fwd, [0, 1, 0]));
    const up = cross(right, fwd);
    gl.uniform3fv(U('uPos'), cam.pos);
    gl.uniform3fv(U('uFwd'), fwd);
    gl.uniform3fv(U('uRight'), right);
    gl.uniform3fv(U('uUp'), up);
    gl.uniform2f(U('uRes'), w, h);
    gl.uniform1f(U('uTan'), Math.tan(((cam.fov || 40) * Math.PI) / 360));
    gl.uniform1f(U('uMaxDist'), opts.maxDist || 120);
    gl.uniform1i(U('uSteps'), opts.steps || 320);
    const L0 = map.levels[0].bounds;
    const bb = opts.bounds || { min: [L0[0], L0[1], L0[2]], max: [L0[3], L0[4], L0[5]] };
    gl.uniform3fv(U('uLo'), bb.min);
    gl.uniform3fv(U('uHi'), bb.max);
    const uBase = U('uBase');
    if (uBase) gl.uniform1i(uBase, 0);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.viewport(0, 0, w, h);
    const t0 = performance.now();
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const px = new Float32Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, px);
    out.ms = performance.now() - t0;
    const err = gl.getError();
    if (err) throw new Error(`GL error 0x${err.toString(16)}`);

    const n = w * h;
    let hb = 0, he = 0, diff = 0, both = 0, sErr = 0, sMax = 0, over = -Infinity, bad = 0;
    const dts = [];
    for (let i = 0; i < n; i++) {
      const tb = px[i * 4], te = px[i * 4 + 1], atB = px[i * 4 + 2], atE = px[i * 4 + 3];
      if (!Number.isFinite(tb) || !Number.isFinite(te) || !Number.isFinite(atB) || !Number.isFinite(atE)) { bad++; continue; }
      const b = tb >= 0, e = te >= 0;
      if (b) { hb++; sErr += Math.abs(atB); if (Math.abs(atB) > sMax) sMax = Math.abs(atB); }
      if (e) { he++; if (atE > over) over = atE; }
      if (b !== e) diff++;
      if (b && e) { both++; dts.push(Math.abs(tb - te)); }
    }
    dts.sort((x, y) => x - y);
    out.hitBrick = hb / n;
    out.hitExact = he / n;
    out.maskDiff = diff / n;
    out.surfErrMean = hb ? sErr / hb : 0;
    out.surfErrMax = sMax;
    out.overMax = he ? over : 0;
    out.dtMedian = dts.length ? dts[dts.length >> 1] : 0;
    out.nonFinite = bad / n;
    out.E = E;
    out.tight = !!opts.tight;
    const tol = opts.tolerance || {};
    const limits = {
      minHit: tol.minHit ?? 0.05,
      maskDiff: tol.maskDiff ?? 0.05,
      surfErrMean: tol.surfErrMean ?? (opts.tight ? 0.6 : 1.5) * E + 0.01,
      surfErrMax: tol.surfErrMax ?? 3 * E + 0.05,
      overMax: tol.overMax ?? 0.01,
    };
    out.limits = limits;
    const why = [];
    if (bad) why.push(`${bad} non-finite probe pixels`);
    if (!(out.hitBrick >= limits.minHit)) why.push(`brick hit fraction ${out.hitBrick.toFixed(3)} < ${limits.minHit}`);
    if (!(out.maskDiff <= limits.maskDiff)) why.push(`hit masks differ on ${(out.maskDiff * 100).toFixed(1)} % of rays`);
    if (!(out.surfErrMean <= limits.surfErrMean)) why.push(`mean surface error ${out.surfErrMean.toFixed(3)} m > ${limits.surfErrMean.toFixed(3)}`);
    if (!(out.surfErrMax <= limits.surfErrMax)) why.push(`max surface error ${out.surfErrMax.toFixed(3)} m > ${limits.surfErrMax.toFixed(3)}`);
    if (!(out.overMax <= limits.overMax)) why.push(`brick sample overestimates by ${out.overMax.toFixed(4)} m at an exact surface`);
    out.why = why;
    out.ok = why.length === 0;
  } catch (e) {
    out.error = String(e && e.message || e);
    out.why = [out.error];
  } finally {
    try { gl?.getExtension('WEBGL_lose_context')?.loseContext(); } catch { /* context already gone */ }
  }
  return out;
}

/**
 * Difference of two RGBA8 images of width `w` (0..255 per channel). Both are box-averaged over
 * `block` x `block` pixels first, so sample noise and voxel facets average out and what is left is
 * a difference in what the frame shows. `meanAbs` is the mean, `over` the share of blocks above `thr`.
 */
export function imageDiff(a, b, w, block = 8, thr = 24) {
  const h = Math.floor((Math.min(a.length, b.length) >> 2) / w);
  const bw = Math.max(1, Math.floor(w / block)), bh = Math.max(1, Math.floor(h / block));
  let sum = 0, big = 0;
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const acc = [0, 0, 0];
      for (let y = by * block; y < (by + 1) * block; y++) {
        for (let x = bx * block; x < (bx + 1) * block; x++) {
          const o = (y * w + x) * 4;
          acc[0] += a[o] - b[o]; acc[1] += a[o + 1] - b[o + 1]; acc[2] += a[o + 2] - b[o + 2];
        }
      }
      const d = (Math.abs(acc[0]) + Math.abs(acc[1]) + Math.abs(acc[2])) / (3 * block * block);
      sum += d;
      if (d > thr) big++;
    }
  }
  const n = bw * bh;
  return { meanAbs: n ? sum / n : 0, over: n ? big / n : 0, thr, block };
}
