// Per-ray object culling cost: linear bound-sphere loop (the world layer's worldSceneRay) vs the bounds tree
// (scene/bvh.glsl.js), per pixel one ray, N objects scattered in a 100 m box. SwiftShader on a shared CPU: indicative.
//   flock /tmp/sdf-chrome.lock node engine/scene/test/cull.bench.mjs
import path from 'path';
import { fileURLToPath } from 'url';
import { createBvh, sphereBox } from '../bvh.js';
import { bvhGlsl } from '../bvh.glsl.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = await import(path.join(here, '..', '..', 'node_modules', 'playwright-core', 'index.mjs'));
let seed = 99; const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const W = 192, H = 108, HEAD = '#version 300 es\nprecision highp float; precision highp int; precision highp sampler2D;\n';
const cases = [];
for (const N of [8, 64, 512]) {
  const sph = Array.from({ length: N }, () => [(rand() * 2 - 1) * 50, rand() * 5, (rand() * 2 - 1) * 50, 0.5 + rand() * 2]);
  const tree = createBvh(sph.map((s) => sphereBox(s, s[3])));
  const cam = `vec3 ro = vec3(0.0, 8.0, -70.0); vec2 uv = (gl_FragCoord.xy - vec2(${W / 2}.0, ${H / 2}.0)) / ${H}.0;
  vec3 rd = normalize(vec3(uv.x, uv.y - 0.1, 1.0));`;
  const linear = HEAD + `uniform highp sampler2D uS; out vec4 o;
void main() { ${cam}
  float n = 0.0, first = 1e9;
  for (int i = 0; i < ${N}; i++) { vec4 s = texelFetch(uS, ivec2(i % 64, i / 64), 0); vec3 oc = ro - s.xyz;
    float b = dot(oc, rd), c = dot(oc, oc) - s.w * s.w, disc = b * b - c;
    if (disc >= 0.0) { float t = -b - sqrt(disc); if (t > 0.0) { n += 1.0; first = min(first, t); } } }
  o = vec4(n, first, 0.0, 1.0); }`;
  const bvh = HEAD + bvhGlsl({ name: 'scene', source: 'texture', maxNodes: tree.nodeCount, maxList: 32, maxStack: 32 }) + `out vec4 o;
void main() { ${cam}
  int ids[32]; vec2 rng[32]; int n = sceneBvhRay(ro, rd, 0.0, 1e4, ids, rng);
  o = vec4(float(n), n > 0 ? rng[0].x : 1e9, 0.0, 1.0); }`;
  const sData = new Float32Array(64 * Math.ceil(N / 64) * 4); sph.forEach((s, i) => sData.set(s, i * 4));
  cases.push({ N, nodes: tree.nodeCount, linear, bvh, sData: Array.from(sData), sH: Math.ceil(N / 64), tData: Array.from(tree.data), tN: tree.nodeCount });
}
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome',
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox'] });
try {
  const page = await browser.newPage();
  await page.setContent('<html><body></body></html>');
  const res = await page.evaluate(({ cases, W, H }) => {
    const gl = document.createElement('canvas').getContext('webgl2'); gl.getExtension('EXT_color_buffer_float');
    const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o)); return o; };
    const prog = (fs) => { const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, '#version 300 es\nin vec2 a; void main(){ gl_Position = vec4(a, 0.0, 1.0); }'));
      gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.bindAttribLocation(p, 0, 'a'); gl.linkProgram(p); return p; };
    const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const tg = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tg); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, W, H, 0, gl.RGBA, gl.FLOAT, null);
    const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tg, 0);
    const tex = (unit, w, h, data) => { const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, data); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST); };
    const time = (p) => { gl.useProgram(p); gl.viewport(0, 0, W, H); const px = new Float32Array(4); let best = 1e9;
      for (let r = 0; r < 4; r++) { const t = performance.now(); gl.drawArrays(gl.TRIANGLES, 0, 3); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, px); if (r) best = Math.min(best, performance.now() - t); }
      const all = new Float32Array(W * H * 4); gl.readPixels(0, 0, W, H, gl.RGBA, gl.FLOAT, all); let n = 0; for (let i = 0; i < W * H; i++) n += all[i * 4];
      return { ms: best, avgCandidates: n / (W * H) }; };
    return cases.map((c) => {
      tex(1, 64, c.sH, new Float32Array(c.sData));
      const tw = 64, th = Math.ceil(c.tN * 2 / tw), td = new Float32Array(tw * th * 4); td.set(c.tData); tex(2, tw, th, td);
      const pl = prog(c.linear); gl.useProgram(pl); gl.uniform1i(gl.getUniformLocation(pl, 'uS'), 1);
      const pb = prog(c.bvh); gl.useProgram(pb); gl.uniform1i(gl.getUniformLocation(pb, 'sceneBvhTex'), 2); gl.uniform1i(gl.getUniformLocation(pb, 'sceneBvhCount'), c.tN);
      return { N: c.N, nodes: c.nodes, linear: time(pl), bvh: time(pb) };
    });
  }, { cases, W, H });
  for (const r of res) console.log(`N ${String(r.N).padStart(4)} (${r.nodes} nodes): linear ${r.linear.ms.toFixed(2)} ms (${r.linear.avgCandidates.toFixed(2)} hits/ray)   bvh ${r.bvh.ms.toFixed(2)} ms (${r.bvh.avgCandidates.toFixed(2)} candidates/ray)   ${(r.linear.ms / r.bvh.ms).toFixed(2)}x`);
} finally { await browser.close(); }
