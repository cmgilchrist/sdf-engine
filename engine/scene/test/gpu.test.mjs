// engine/core + engine/scene GPU checks (headless Chrome, SwiftShader WebGL2; run under the box lock):
//   flock /tmp/sdf-chrome.lock node engine/scene/test/gpu.test.mjs
// 1. every core GLSL chunk compiles stand-alone and together; 2. the BVH GLSL (texture and uniform variants) returns the
// same candidate sets as the CPU tree (scene/bvh.js) for random rays, and the same point distances.
import path from 'path';
import { fileURLToPath } from 'url';
import { SDFKIT_GLSL } from '../../core/sdfkit.glsl.js';
import { NOISE_GLSL } from '../../core/noise.glsl.js';
import { KIT_REPEAT_GLSL } from '../../core/repeat.glsl.js';
import { KIT_LIPSCHITZ_GLSL } from '../../core/lipschitz.glsl.js';
import { createBvh } from '../bvh.js';
import { bvhGlsl } from '../bvh.glsl.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = await import(path.join(here, '..', '..', 'node_modules', 'playwright-core', 'index.mjs'));
let fails = 0, seed = 4242;
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) fails++; };

const HEAD = '#version 300 es\nprecision highp float; precision highp int; precision highp sampler2D;\n';
const kitUse = `
out vec4 o;
void main() {
  vec3 p = vec3(gl_FragCoord.xy * 0.01, 0.3);
  vec3 id; vec3 q = kit_repCell(p, vec3(0.5), id); vec3 nb = kit_repNb(p, vec3(0.5), id);
  float lod = kit_repLod(0.5, 0.01);
  vec2 f = kit_LSmin(kit_LDisp(kit_L(kit_sdSphere(q, 0.2)), lab_fbm(p * 3.0), 0.1, 3.0 * KIT_FBM_LIP), kit_L(kit_sdBox(q - nb * 0.0, vec3(0.1))), 0.05);
  float d = KIT_REP_PICK(kit_Ldist(f), kit_repSlab(p.y, -0.2, 0.2), lod);
  o = vec4(d, kit_repShell(length(p), 0.1, 0.3), float(kit_repNeedNb(0.5, 0.01)), 1.0);
}`;

// BVH test program: pixel i = ray i; output (count, hash of the id set, first id, point distance)
const N = 200, boxes = Array.from({ length: N }, () => {
  const c = [0, 1, 2].map(() => (rand() * 2 - 1) * 40), e = [0, 1, 2].map(() => 0.3 + rand() * 4);
  return { min: c.map((x, k) => x - e[k]), max: c.map((x, k) => x + e[k]) };
});
const tree = createBvh(boxes);
const R = 256, rays = [];
for (let i = 0; i < R; i++) {
  const ro = [0, 1, 2].map(() => (rand() * 2 - 1) * 70), tg = [0, 1, 2].map(() => (rand() * 2 - 1) * 20);
  const d = tg.map((x, k) => x - ro[k]), l = Math.hypot(...d);
  rays.push(ro, d.map((x) => x / l));
}
rays[0] = [0, 0, -100]; rays[1] = [0, 0, 1];   // axis-parallel ray (zero components: safe inverse)
const LIST = 64;
const bvhMain = (src) => HEAD + (src === 'uniform' ? `uniform vec4 sceneBvh[${2 * tree.nodeCount}]; uniform int sceneBvhCount;\n` : '') +
  bvhGlsl({ name: 'scene', source: src, maxNodes: tree.nodeCount, maxList: LIST, maxStack: 32 }) + `
uniform vec4 uRay[${2 * R}];
out vec4 o;
void main() {
  int i = int(gl_FragCoord.x);
  vec3 ro = uRay[2 * i].xyz, rd = uRay[2 * i + 1].xyz;
  int ids[${LIST}]; vec2 rng[${LIST}];
  int n = sceneBvhRay(ro, rd, 0.0, 150.0, ids, rng);
  float h = 0.0; for (int k = 0; k < ${LIST}; k++) { if (k >= n) break; h += float(ids[k] * 7919 % 10007); }
  o = vec4(float(n), h, n > 0 ? float(ids[0]) : -1.0, sceneBvhPointDist(ro, 1e9));
}`;

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome',
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox'] });
try {
  const page = await browser.newPage();
  await page.setContent('<html><body></body></html>');
  const res = await page.evaluate(({ srcs, bvh, nodes, nodeCount, rays, R }) => {
    const gl = document.createElement('canvas').getContext('webgl2');
    gl.getExtension('EXT_color_buffer_float');
    const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o).slice(0, 1500)); return o; };
    const prog = (fs) => { const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, '#version 300 es\nin vec2 a; void main(){ gl_Position = vec4(a, 0.0, 1.0); }'));
      gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.bindAttribLocation(p, 0, 'a'); gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p)); return p; };
    const out = { compile: {} };
    for (const [k, s] of Object.entries(srcs)) { try { prog(s); out.compile[k] = 'ok'; } catch (e) { out.compile[k] = String(e.message || e); } }
    const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const tg = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tg); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, R, 1, 0, gl.RGBA, gl.FLOAT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tg, 0);
    const rayData = new Float32Array(R * 8); rays.forEach((v, i) => rayData.set([...v, 0], i * 4));
    const nodeData = new Float32Array(nodes);
    for (const [k, s] of Object.entries(bvh)) {
      const p = prog(s); gl.useProgram(p);
      gl.uniform4fv(gl.getUniformLocation(p, 'uRay'), rayData);
      gl.uniform1i(gl.getUniformLocation(p, 'sceneBvhCount'), nodeCount);
      if (k === 'uniform') gl.uniform4fv(gl.getUniformLocation(p, 'sceneBvh'), nodeData);
      else {
        const W = 64, H = Math.ceil(nodeCount * 2 / W), tex = new Float32Array(W * H * 4); tex.set(nodeData);
        const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, W, H, 0, gl.RGBA, gl.FLOAT, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.uniform1i(gl.getUniformLocation(p, 'sceneBvhTex'), 1); gl.activeTexture(gl.TEXTURE0);
      }
      gl.viewport(0, 0, R, 1); gl.drawArrays(gl.TRIANGLES, 0, 3);
      const px = new Float32Array(R * 4); gl.readPixels(0, 0, R, 1, gl.RGBA, gl.FLOAT, px); out[k] = Array.from(px);
    }
    return out;
  }, {
    srcs: {
      'SDFKIT_GLSL alone': HEAD + SDFKIT_GLSL + '\nout vec4 o; void main(){ o = vec4(kit_sdSphere(vec3(1.0), 0.5)); }',
      'NOISE_GLSL alone': HEAD + NOISE_GLSL + '\nout vec4 o; void main(){ o = vec4(lab_fbm(vec3(gl_FragCoord.xy, 1.0))); }',
      'kit + noise + repeat + lipschitz': HEAD + SDFKIT_GLSL + NOISE_GLSL + KIT_REPEAT_GLSL + KIT_LIPSCHITZ_GLSL + kitUse,
    },
    bvh: { uniform: bvhMain('uniform'), texture: bvhMain('texture') },
    nodes: Array.from(tree.data), nodeCount: tree.nodeCount, rays: Array.from({ length: R * 2 }, (_, i) => rays[i]), R,
  });
  for (const [k, v] of Object.entries(res.compile)) ok(v === 'ok', `compile ${k}${v === 'ok' ? '' : ': ' + v}`);
  for (const k of ['uniform', 'texture']) {
    let bad = 0, firstBad = 0, distBad = 0, total = 0;
    for (let i = 0; i < R; i++) {
      const hits = tree.raycast(rays[2 * i], rays[2 * i + 1], 150).slice(0, LIST);
      const h = hits.reduce((s, x) => s + (x.item * 7919 % 10007), 0);
      const g = res[k].slice(i * 4, i * 4 + 4);
      total += hits.length;
      if (g[0] !== hits.length || Math.abs(g[1] - h) > 0.5) bad++;
      if (hits.length && g[2] !== hits[0].item) firstBad++;
      if (Math.abs(g[3] - tree.pointDistance(rays[2 * i])) > 1e-3 * Math.max(1, g[3])) distBad++;
    }
    ok(bad === 0 && firstBad === 0 && distBad === 0, `GPU bvh (${k}, ${tree.nodeCount} nodes, ${total} candidates): set mismatches ${bad}, first-id mismatches ${firstBad}, point-distance mismatches ${distBad} of ${R}`);
  }
} finally { await browser.close(); }
console.log(fails ? `${fails} FAILED` : 'all GPU checks passed');
process.exitCode = fails ? 1 : 0;
