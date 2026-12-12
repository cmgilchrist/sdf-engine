// engine/matlayer tests (plain node, no deps):  node engine/matlayer/test/matlayer.test.mjs   (exit code 1 on failure)
//   1. opt-in / zero cost: an engine program built for a model that does not use the layer contains no layer code; apply()
//      returns a new model and leaves the wrapped one untouched
//   2. compiler: shared subgraphs once, unused features not emitted, wrapper structure, frames -> uniforms
//   3. displacement bounds: each pattern's range and Lipschitz constant hold numerically (JS mirror of the GLSL)
//   4. the displaced field the wrapper returns never exceeds the true distance to the displaced surface (brute force)
//   5. decals: box rows, rigid inverse, painter output
import * as M from '../index.js';
import { displacementBound, evalDisplacement, valueNoise } from '../displace.js';
import { buildSceneFragmentShader, normalizeSceneModel, SCENE_QUALITY_PRESETS } from '../../render/shader.js';

let fails = 0, seed = 987654321;
const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) fails++; };
const count = (s, re) => (s.match(re) || []).length;

const bare = {
  schema: 'implicit.js/0.1.0', name: 'bare', params: { wear: { type: 'number', default: 0.5, min: 0, max: 1 } },
  scene: { maxSteps: 120, uniforms: { foo: { type: 'float' } } },
  glsl: 'vec2 map(vec3 p) { return vec2(length(p) - 1.0, 1.0); }\nvoid material(float id, vec3 p, vec3 n, inout Mat m) { m.albedo = vec3(0.5); }\n',
};
const build = (model, q = 'high') => buildSceneFragmentShader(normalizeSceneModel(model), { defines: SCENE_QUALITY_PRESETS[q].defines });

// ---------------------------------------------------------------- 1. opt-in
{
  const src = build(bare).source;
  ok(!/\bml_|mlBase|mlTex|ML_/.test(src), 'a scene that does not use the layer gets no layer code in its program');
  const snapshot = JSON.stringify(bare);
  const layer = M.createMaterialLayer();
  layer.assign({ id: 1 }, M.surface({ albedo: '#804020' }));
  const skinned = layer.apply(bare);
  ok(JSON.stringify(bare) === snapshot && skinned !== bare && skinned.scene !== bare.scene, 'apply() returns a new model; the wrapped model is untouched');
  const b = build(skinned);
  ok(b.features.hasMap && b.features.hasMaterial, 'engine feature detection sees map() and material() of the wrapped model');
  ok(b.source.includes('#define map mlBaseMap') && b.source.includes('#undef material') && b.source.includes('#define material(ID, P, N, M) mlMaterialN(ID, P, N, M)'),
    'wrapper: renamed entry points and the shading-normal call macro');
  ok(b.source.indexOf('#define material(ID, P, N, M)') < b.source.indexOf('engine pipeline'), 'the call macro precedes the engine pipeline');
  ok(skinned.scene.uniforms.foo && skinned.scene.maxSteps === 120, 'scene block carried over');
  const empty = M.createMaterialLayer().apply(bare);
  ok(!build(empty).source.includes('#define material(ID'), 'a layer with no materials or decals leaves the material call alone');
  ok(!build(M.createMaterialLayer({ normalHook: false }).assign('all', M.base()).apply(bare)).source.includes('#define material(ID'), 'normalHook: false keeps the engine call');
}

// ---------------------------------------------------------------- 2. compiler
{
  const layer = M.createMaterialLayer();
  const n = M.fbm({ scale: 37, octaves: 3 });
  layer.assign({ id: 1 }, M.surface({ albedo: M.mix('#101010', '#f0f0f0', n), roughness: M.saturate(M.add(0.5, n)) }));
  const c = layer.compile();
  ok(count(c.glsl, /ml_fbmGradient\(P \* 37\.0/g) === 1, 'a shared subgraph is emitted once');
  ok(!c.glsl.includes('ml_fieldTaps') && !c.glsl.includes('mlTexA') && !c.glsl.includes('mlTexD') && !c.glsl.includes('ml_dKnurl'),
    'unused features are not emitted (no curvature taps, no texture arrays, no decals, no displacement)');
  ok(!c.uses.curv && !c.uses.tex && c.sets.length === 0 && Object.keys(c.uniforms).length === 0, 'usage report of a pure procedural layer');
  ok(!/\$\d|undefined|NaN/.test(c.glsl), 'no unresolved placeholders in the generated GLSL');
  const code = c.glsl.replace(/\/\/[^\n]*/g, '');
  ok(count(code, /\{/g) === count(code, /\}/g) && count(code, /\(/g) === count(code, /\)/g), 'balanced braces / parentheses');
}
{
  const layer = M.createMaterialLayer({ curvatureRadius: 0.002 });
  const f = layer.frame('link');
  const steel = M.pbr('cast_iron', { tile: 0.5 }), paint = M.surface({ albedo: '#c03020', bump: { height: M.fbm({ scale: 300 }), amount: 1e-5 } });
  layer.assign({ id: 1 }, M.blend(paint, steel, M.edgeWear({ amount: M.param('wear') }), { heightBlend: 0.4 }), { frame: f });
  layer.assign({ min: 2, max: 3 }, M.blend(M.base(), M.pbr('sand'), M.cavity()));
  layer.assign({ id: 4 }, M.surface({ albedo: '#202020' }));
  layer.displace({ id: 1 }, M.displace.knurl({ rMin: 0.02 }), { amplitude: 3e-4, frame: f });
  layer.decal({ image: 'warning', frame: f, size: [0.1, 0.05, 0.02] });
  layer.decal({ image: 'emblem', size: [0.05, 0.05, 0.02], ids: { id: 2 } });
  layer.decal({ image: 'warning', size: [0.05, 0.05, 0.02] });
  const c = layer.compile();
  ok(c.sets.join() === 'cast_iron,sand' && c.decalImages.join() === 'warning,emblem', 'texture sets and decal images are collected once each, in first-use order');
  ok(Object.keys(c.uniforms).join() === 'mlF_link0,mlF_link1,mlF_link2', 'a used frame declares three vec4 row uniforms');
  ok(count(c.glsl, /ml_fieldTaps\(p, n, max\(0\.002/g) === 1 && c.glsl.includes('bool mlWc = (id > 0.5 && id < 1.5) || (id > 1.5 && id < 3.5),'), 'one field-tap call, curvature only for the ids whose material reads it');
  ok(c.glsl.includes('mlWa = ML_STABLE_AO == 1 && uStochastic > 0.5 && ((id > 1.5 && id < 3.5));'), 'jitter-free AO taps only while accumulating and only for the ids whose material reads ao');
  ok(count(c.glsl, /mlBaseMap\(/g) === 2, 'the wrapped field has two call sites: map() and the field-tap loop');
  ok(c.glsl.includes('float mlH0(vec3 P, MlCtx c, MlS sBase)') && c.glsl.includes('#if ML_BUMP'), 'bump height compiles to a function, gated by ML_BUMP');
  ok(c.glsl.includes('wear') && c.bounds.length === 1 && c.bounds[0].L > 1, 'param node and displacement bound present');
  const src = build(layer.apply(bare)).source;
  ok(src.includes('uniform vec4 mlF_link0;') && src.includes('uniform highp sampler2DArray mlTexA;'), 'uniform declarations reach the program');
  for (const q of ['draft', 'high', 'ultra']) ok(build(layer.apply(bare), q).source.includes('#if ENGINE_QUALITY == 0'), `quality knobs block in the ${q} program`);
  let threw = false; try { layer.assign({ id: 9 }, M.surface({}), { frame: 'nope' }); } catch { threw = true; }
  ok(threw, 'unknown frame is rejected');
  threw = false; try { M.surface({ colour: 1 }); } catch { threw = true; }
  ok(threw, 'unknown surface field is rejected');
  threw = false; try { M.displace.custom({ glsl: 'sin(p.x)' }); } catch { threw = true; }
  ok(threw, 'custom displacement without a Lipschitz bound is rejected');
}

// ---------------------------------------------------------------- 3. pattern ranges and Lipschitz constants
{
  // value noise: analytic bound ML_VALUE_LIP per unit
  let g = 0, lo = 1e9, hi = -1e9; const h = 1e-4;
  for (let i = 0; i < 40000; i++) {
    const x = rand() * 40 - 20, y = rand() * 40 - 20, z = rand() * 40 - 20, v = valueNoise(x, y, z);
    lo = Math.min(lo, v); hi = Math.max(hi, v);
    g = Math.max(g, Math.hypot(valueNoise(x + h, y, z) - valueNoise(x - h, y, z), valueNoise(x, y + h, z) - valueNoise(x, y - h, z), valueNoise(x, y, z + h) - valueNoise(x, y, z - h)) / (2 * h));
  }
  ok(lo >= -1 && hi <= 1 && g <= M.ML_VALUE_LIP, `value noise in [${lo.toFixed(3)}, ${hi.toFixed(3)}], max |grad| ${g.toFixed(3)} <= ML_VALUE_LIP ${M.ML_VALUE_LIP.toFixed(3)}`);
  const pats = {
    cast: [M.displace.cast({ scale: 380, octaves: 2 }), 0.02],
    cast3: [M.displace.cast({ scale: 150, octaves: 3 }), 0.05],
    knurl: [M.displace.knurl({ origin: [0.01, 0, -0.02], axis: [0, 1, 0], count: 44, lead: 0.0045, rMin: 0.02, zRange: [0.015, 0.089] }), 0.06],
    knurlTilted: [M.displace.knurl({ axis: [1, 2, 0.5], count: 30, lead: 0.003, rMin: 0.012 }), 0.05],
    weld: [M.displace.weld({ a: [0, 0, 0], dir: [1, 0.2, 0], pitch: 0.0042 }), 0.05],
    grooves: [M.displace.grooves({ dir: [0, 1, 1], pitch: 0.002 }), 0.05],
  };
  for (const [name, [d, ext]] of Object.entries(pats)) {
    let lip = 0, mn = 1e9, mx = -1e9;
    for (let i = 0; i < 60000; i++) {
      const p = [(rand() * 2 - 1) * ext, (rand() * 2 - 1) * ext + (name === 'knurl' ? 0.05 : 0), (rand() * 2 - 1) * ext];
      // two-point Lipschitz quotient over a short random segment (valid across kinks, where gradients are not defined)
      const s = 2e-6 + rand() * 2e-5, th = rand() * 6.283, u = rand() * 2 - 1, r = Math.sqrt(1 - u * u);
      const q = [p[0] + s * r * Math.cos(th), p[1] + s * r * Math.sin(th), p[2] + s * u];
      const a = evalDisplacement(d, ...p), b = evalDisplacement(d, ...q);
      mn = Math.min(mn, a); mx = Math.max(mx, a);
      lip = Math.max(lip, Math.abs(a - b) / s);
    }
    ok(mn >= d.min - 1e-9 && mx <= d.max + 1e-9 && lip <= d.lip * (1 + 1e-6),
      `${name}: g in [${mn.toFixed(3)}, ${mx.toFixed(3)}] within [${d.min}, ${d.max}]; measured Lip ${lip.toFixed(0)} <= bound ${d.lip.toFixed(0)} / m (${(100 * lip / d.lip).toFixed(0)} %)`);
  }
}

// ---------------------------------------------------------------- 4. the wrapper's field is a safe sphere-tracing step
// Sphere of radius R displaced by each pattern. JS replica of the generated map() branch (shell test, conservative bound
// outside, (d - A g) / L inside). True distance to the displaced surface by brute force over a dense surface patch.
{
  const R = 0.05;
  const cases = [
    ['cast', M.displace.cast({ scale: 380, octaves: 2 }), 3.5e-4],
    ['knurl', M.displace.knurl({ axis: [0, 1, 0], count: 44, lead: 0.0045, rMin: 0.02 }), 4.5e-4],
    ['weld', M.displace.weld({ dir: [0, 1, 0], pitch: 0.0042 }), 6e-4],
  ];
  for (const [name, pat, A] of cases) {
    const b = displacementBound(pat, A, 1, 1), fw = 0;
    const base = (p) => Math.hypot(...p) - R;
    const f = (p) => base(p) - A * evalDisplacement(pat, ...p);
    const wrapped = (p) => { const d = base(p); return d > A * (pat.max + 1) + 0.9 * fw + 2.5e-4 ? d - A * pat.max : (d - A * evalDisplacement(pat, ...p)) / (b.L + 0.01); };
    // surface patch around +X: directions within 0.09 rad, radial root of f by bisection
    const pts = [];
    for (let i = 0; i < 60000; i++) {
      const a = (rand() * 2 - 1) * 0.09, c = (rand() * 2 - 1) * 0.09, dir = [Math.cos(a) * Math.cos(c), Math.sin(a), Math.cos(a) * Math.sin(c)];
      let lo = R - 2 * A, hi = R + 2 * A;
      for (let k = 0; k < 40; k++) { const m = 0.5 * (lo + hi); if (f(dir.map((x) => x * m)) > 0) hi = m; else lo = m; }
      pts.push(dir.map((x) => x * hi));
    }
    let worst = -1e9, inside = 0;
    for (let i = 0; i < 400; i++) {
      const a = (rand() * 2 - 1) * 0.02, c = (rand() * 2 - 1) * 0.02, r = R + A * pat.max + rand() * 2.5e-3;
      const p = [r * Math.cos(a) * Math.cos(c), r * Math.sin(a), r * Math.cos(a) * Math.sin(c)];
      let dm = 1e9; for (const s of pts) dm = Math.min(dm, Math.hypot(p[0] - s[0], p[1] - s[1], p[2] - s[2]));
      const w = wrapped(p);
      if (w < 0) inside++;
      worst = Math.max(worst, w - dm);
    }
    // tolerance: the patch is sampled at ~0.04 mm spacing
    ok(worst <= 4e-5 && inside === 0, `${name}: wrapped field - true distance <= ${(worst * 1e6).toFixed(1)} um (never oversteps), L = ${b.L.toFixed(3)}, shell ${(b.shell * 1e3).toFixed(2)} mm`);
  }
}

// ---------------------------------------------------------------- 5. decals
{
  const rows = M.decalRows({ center: [1, 2, 3], normal: [0, 0, 1], up: [0, 1, 0], size: [0.2, 0.1, 0.04] });
  const at = (p) => rows.map((r) => r[0] * p[0] + r[1] * p[1] + r[2] * p[2] + r[3]);
  const c = at([1, 2, 3]), e = at([1.1, 2.05, 3.02]);
  ok(c.every((v) => Math.abs(v) < 1e-12) && Math.abs(e[0] - 0.5) < 1e-12 && Math.abs(e[1] - 0.5) < 1e-12 && Math.abs(e[2] - 0.5) < 1e-12, 'decalRows: centre -> 0, box corner -> 0.5');
  const a = 0.7, m = [Math.cos(a), 0, -Math.sin(a), 0, 0, 1, 0, 0, Math.sin(a), 0, Math.cos(a), 0, 0.3, -0.2, 0.5, 1];
  const inv = M.rigidInverseRows(m), l = [0.1, 0.2, 0.3];
  const w = [m[0] * l[0] + m[4] * l[1] + m[8] * l[2] + m[12], m[1] * l[0] + m[5] * l[1] + m[9] * l[2] + m[13], m[2] * l[0] + m[6] * l[1] + m[10] * l[2] + m[14]];
  const back = inv.map((r) => r[0] * w[0] + r[1] * w[1] + r[2] * w[2] + r[3]);
  ok(back.every((v, i) => Math.abs(v - l[i]) < 1e-12), 'rigidInverseRows inverts a link transform');
  for (const name of Object.keys(M.DECAL_DESIGNS)) {
    const im = M.makeDecalImage(name, 96), im2 = M.makeDecalImage(name, 96);
    let opaque = 0, clear = 0, same = true;
    for (let i = 3; i < im.data.length; i += 4) { if (im.data[i] > 250) opaque++; if (im.data[i] < 5) clear++; }
    for (let i = 0; i < im.data.length; i++) if (im.data[i] !== im2.data[i]) { same = false; break; }
    ok(im.data.length === 96 * 96 * 4 && opaque > 50 && clear > 50 && same && im.aspect > 0, `decal "${name}": ${opaque} opaque / ${clear} clear texels, aspect ${im.aspect}, deterministic`);
  }
  // stencil lettering: the first and the last glyph end clear of the chevrons, for the default and for a long text
  for (const text of ['LIFT HERE', 'KEEP CLEAR OF MOVING PARTS']) {
    const S = 256, im = M.DECAL_DESIGNS.stencil(S, text), col = new Array(S).fill(0);
    for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) if (im.data[(j * S + i) * 4 + 3] > 40) col[i]++;
    const runs = []; let start = -1;
    for (let i = 0; i <= S; i++) { const on = i < S && col[i] > 0; if (on && start < 0) start = i; if (!on && start >= 0) { runs.push([start, i - 1]); start = -1; } }
    const first = runs[0], second = runs[1], last = runs[runs.length - 1], prev = runs[runs.length - 2];
    const chev = (r) => r[1] - r[0] + 1 < 0.08 * S;      // a chevron is ~6 % of the width, well under any word
    ok(runs.length >= 4 && chev(first) && chev(last) && second[0] - first[1] > 0.02 * S && last[0] - prev[1] > 0.02 * S && first[0] > 0 && last[1] < S - 1,
      `stencil "${text}": chevrons separate from the lettering (gaps ${second[0] - first[1] - 1} / ${last[0] - prev[1] - 1} texels of ${S})`);
  }
}

console.log(fails ? `\n${fails} FAILED` : '\nall matlayer tests passed');
process.exit(fails ? 1 : 0);
