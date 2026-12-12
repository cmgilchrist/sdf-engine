// CPU tests of the ReSTIR module (plain node): node engine/restir/test/restir.test.mjs
//   light table + alias sampling, presets, program assembly, and a small CPU model of the reservoir estimators
//   (RIS, combination with 1/M and with the 1/Z contribution count) that checks the bias statements in docs/RESTIR.md.
// The GPU pipeline itself is tested by gpu.test.mjs (headless Chrome).
import { buildAliasTable, aliasPick, createLightTable, lightPower, LIGHT_TYPES, LIGHT_STRIDE } from '../lights.js';
import { RESTIR_PRESETS, resolveRestirSettings, normalizeRestirQuality } from '../presets.js';
import { buildRestirSceneFragment, detectRestirFeatures, restirAtrousFragment, restirTemporalFragment, restirComposeFragment } from '../shader.js';
import { normalizeSceneModel } from '../../render/shader.js';

let fails = 0;
const ok = (c, name, detail = '') => { console.log(`${c ? 'ok' : 'not ok'} - ${name}${detail ? '  (' + detail + ')' : ''}`); if (!c) fails++; };
let seed = 1234567;
const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };

// ---- alias table
{
  const w = [5, 0, 1, 3, 0.5, 0, 10, 0.25];
  const t = buildAliasTable(w);
  const sum = w.reduce((a, b) => a + b, 0);
  ok(Math.abs(t.prob.reduce((a, b) => a + b, 0) - 1) < 1e-6, 'alias: probabilities sum to 1');
  ok(w.every((x, i) => Math.abs(t.prob[i] - x / sum) < 1e-6), 'alias: prob = weight / sum');
  const N = 400000, hist = new Float64Array(w.length);
  for (let i = 0; i < N; i++) hist[aliasPick(t, w.length, rnd(), rnd())]++;
  const err = Math.max(...w.map((x, i) => Math.abs(hist[i] / N - x / sum)));
  ok(err < 0.004, 'alias: sampled frequencies match the weights', `max error ${err.toFixed(4)}`);
  ok(hist[1] === 0 && hist[5] === 0, 'alias: zero-weight entries are never picked');
  const u = buildAliasTable([0, 0, 0, 0]);
  ok([...u.prob].every((p) => Math.abs(p - 0.25) < 1e-6), 'alias: all-zero weights fall back to uniform');
  const one = buildAliasTable([7]);
  ok(aliasPick(one, 1, 0.99, 0.99) === 0 && one.prob[0] === 1, 'alias: single entry');
}

// ---- light table
{
  const tb = createLightTable(100);
  ok(tb.capacity === 128 && tb.width === 256 && tb.rows === 2, 'table: capacity rounds up to whole rows of 64 lights');
  const lights = [
    { type: 'point', pos: [1, 2, 3], color: [1, 0.5, 0.25], intensity: 2, radius: 0.1 },
    { type: 'spot', pos: [0, 5, 0], dir: [0, -2, 0], color: [1, 1, 1], intensity: 4, inner: 20, outer: 40 },
    { type: 'sphere', pos: [4, 1, 0], color: [0, 1, 0], intensity: 1, radius: 0.05 },
    { type: 'tube', pos: [0, 3, -1], end: [0, 3, 2], color: [1, 0, 1], intensity: 3, radius: 0.04 },
    { type: 'dir', dir: [0, 3, 4], color: [1, 1, 0.9], intensity: 2.5, radius: 0.01 },
  ];
  ok(tb.set(lights) === 5 && tb.count === 5, 'table: set() packs every light');
  const d = tb.data, S = LIGHT_STRIDE;
  ok(d[0] === 1 && d[2] === 3 && d[3] === LIGHT_TYPES.point && d[4] === 2 && d[5] === 1 && d[7] === Math.fround(0.1), 'table: point light layout (pos, type, colour x intensity, radius)');
  ok(d[S + 3] === 1 && d[S + 9] === -1 && Math.abs(d[S + 11] - Math.cos(40 * Math.PI / 180)) < 1e-6 && Math.abs(d[S + 12] - Math.cos(20 * Math.PI / 180)) < 1e-6, 'table: spot direction normalised, cone cosines');
  ok(d[3 * S + 3] === 3 && d[3 * S + 8] === 0 && d[3 * S + 10] === 3, 'table: tube axis = end - pos');
  ok(d[4 * S + 3] === 4 && Math.abs(d[4 * S + 9] - 0.6) < 1e-6 && Math.abs(d[4 * S + 10] - 0.8) < 1e-6, 'table: directional light direction normalised');
  let ps = 0; for (let i = 0; i < 5; i++) ps += d[i * S + 13];
  ok(Math.abs(ps - 1) < 1e-5, 'table: selection probabilities sum to 1');
  const a0 = tb.alias;
  lights[0].pos = [9, 9, 9];
  tb.set(lights);
  ok(tb.alias === a0 && d[0] === 9, 'table: moving a light keeps the alias table');
  lights[0].intensity = 20;
  tb.set(lights);
  ok(tb.alias !== a0 && d[13] > 0.5, 'table: a power change rebuilds it');
  ok(lightPower({ type: 'spot', color: [1, 1, 1], intensity: 1, outer: 10 }) < lightPower({ type: 'point', color: [1, 1, 1], intensity: 1 }), 'table: a narrow spot ranks below a point light of the same intensity');
  let threw = false; try { tb.set(new Array(200).fill(lights[0])); } catch { threw = true; }
  ok(threw, 'table: more lights than maxLights throws');
  threw = false; try { tb.set([{ type: 'laser' }]); } catch { threw = true; }
  ok(threw, 'table: unknown light type throws');
}

// ---- presets
{
  ok(normalizeRestirQuality('low') === 'draft' && normalizeRestirQuality('nonsense') === 'high', 'presets: quality names');
  const s = resolveRestirSettings('high', { candidates: 12, unknown: 1 }, { candidates: 6, scale: 3 }, { atrous: 99, bias: 'unbiased' });
  ok(s.candidates === 6 && s.scale === 1 && s.atrous === 6 && s.bias === 'unbiased' && !('unknown' in s), 'presets: later layers win, values are clamped, unknown keys ignored');
  ok(RESTIR_PRESETS.draft.candidates < RESTIR_PRESETS.high.candidates && RESTIR_PRESETS.high.candidates < RESTIR_PRESETS.ultra.candidates && RESTIR_PRESETS.draft.scale < 1, 'presets: draft < high < ultra cost');
  ok(Object.isFrozen(RESTIR_PRESETS.high), 'presets: frozen');
  ok(RESTIR_PRESETS.high.lightScale === 0.5 && RESTIR_PRESETS.draft.lightScale === 0.5 && RESTIR_PRESETS.ultra.lightScale === 1
    && RESTIR_PRESETS.ultra.shadowMinContribution === 0 && RESTIR_PRESETS.ultra.bias === 'unbiased' && RESTIR_PRESETS.ultra.shadows === 'area',
    'presets: half-resolution lighting at draft / high, ultra stays the full-resolution unbiased reference');
  const c = (o) => resolveRestirSettings('high', o);
  ok(c({ lightScale: 0.3 }).lightScale === 0.5 && c({ lightScale: 0.75 }).lightScale === 1 && c({ lightScale: 2 }).lightScale === 1 && c({ lightScale: 'x' }).lightScale === 1,
    'presets: lightScale snaps to 0.5 | 1');
  ok(c({ shadowMinContribution: -1 }).shadowMinContribution === 0 && c({ shadowMinContribution: 0.01 }).shadowMinContribution === 0.01 && c({}).shadowMinContribution > 0,
    'presets: shadowMinContribution is clamped to >= 0');
  ok(RESTIR_PRESETS.draft.shadowSteps <= RESTIR_PRESETS.high.shadowSteps && RESTIR_PRESETS.high.shadowSteps < RESTIR_PRESETS.ultra.shadowSteps
    && RESTIR_PRESETS.draft.atrous <= RESTIR_PRESETS.high.atrous && RESTIR_PRESETS.high.aoTaps === 3, 'presets: shadow / denoiser / AO budgets ordered');
}

// ---- program assembly
{
  const model = { schema: 'implicit.js/0.1.0', name: 't', params: { k: { type: 'number', default: 1 } }, bounds: [[-1, -1, -1], [1, 1, 1]], scene: {},
    glsl: 'vec2 map(vec3 p) { return vec2(length(p) - k, 1.0); }\nvoid material(float id, vec3 p, vec3 n, inout Mat m) { m.albedo = vec3(0.5); }\nvec3 restirPrevPos(vec3 p, float id) { return p; }' };
  const sm = normalizeSceneModel(model);
  ok(detectRestirFeatures(sm.glsl).hasMotion && detectRestirFeatures(sm.glsl).hasMap, 'shader: detects map() and restirPrevPos()');
  // map() calls after the model's own code, comments stripped
  const calls = (src) => (src.split('// ================================================================ model GLSL')[1].split('void material')[1].replace(/\/\/[^\n]*/g, '').match(/\bmap\s*\(/g) || []).length;
  const g = buildRestirSceneFragment(sm, 'gbuffer'), r = buildRestirSceneFragment(sm, 'ris', { RESTIR_INIT_VIS: 1 }), sp = buildRestirSceneFragment(sm, 'spatial', { RESTIR_UNBIASED: 1, RESTIR_AREA: 1 });
  ok(g.startsWith('#version 300 es') && g.includes('#define HAS_RESTIR_MOTION 1') && g.includes('uniform float k;'), 'shader: G-buffer program has the version line, feature defines and param uniforms');
  ok(calls(g) === 1 && calls(r) === 1 && calls(sp) === 1, 'shader: one map() call site per scene program', `${calls(g)} / ${calls(r)} / ${calls(sp)}`);
  ok(sp.includes('#define RESTIR_UNBIASED 1') && sp.includes('#define RESTIR_AREA 1') && r.includes('#define RESTIR_INIT_VIS 1'), 'shader: mode defines');
  ok(restirAtrousFragment(2).includes('#define RESTIR_ATROUS_R 2') && restirTemporalFragment().includes('uClampK') && restirComposeFragment().includes('uAccBlend'), 'shader: denoiser and compose sources');
  let threw = false; try { buildRestirSceneFragment(normalizeSceneModel({ ...model, glsl: 'float f() { return 0.0; }' }), 'gbuffer'); } catch { threw = true; }
  ok(threw, 'shader: a model without map() is rejected');
}

// ---- reservoir estimators on a toy problem: two neighbouring "pixels" a and b share 8 lights; each sees a different
// subset (visibility). The estimate of pixel a merges its own reservoir with b's. Truth = sum of a's visible lights.
{
  const L = 8, pdf = 1 / L;
  const fa = [3, 0, 1, 0.5, 0, 2, 0, 0.25], fb = [0.5, 2, 0, 0.5, 1, 0, 3, 0];   // unshadowed-and-visible contributions
  const truth = fa.reduce((x, y) => x + y, 0);
  // RIS with M uniform candidates and the visibility-aware target f: reservoir { y, W, M }
  const ris = (f, M) => {
    let y = -1, wsum = 0;
    for (let i = 0; i < M; i++) { const c = Math.min(L - 1, Math.floor(rnd() * L)); const w = f[c] / pdf; wsum += w; if (rnd() * wsum < w) y = c; }
    return { y, W: y >= 0 && f[y] > 0 ? wsum / (M * f[y]) : 0, M };
  };
  const merge = (ra, rb, unbiased) => {
    const wa = ra.y >= 0 ? fa[ra.y] * ra.W * ra.M : 0, wb = rb.y >= 0 ? fa[rb.y] * rb.W * rb.M : 0;
    const ws = wa + wb;
    if (!(ws > 0)) return 0;
    const y = rnd() * ws < wb ? rb.y : ra.y;
    const Z = unbiased ? ra.M + (fb[y] > 0 ? rb.M : 0) : ra.M + rb.M;   // 1/Z: b counts only if it could have produced y
    return fa[y] * (ws / (Z * fa[y]));
  };
  const N = 300000, M = 4;
  let e1 = 0, eM = 0, eZ = 0;
  for (let i = 0; i < N; i++) {
    const ra = ris(fa, M), rb = ris(fb, M);
    e1 += ra.y >= 0 ? fa[ra.y] * ra.W : 0;
    eM += merge(ra, rb, false);
    eZ += merge(ra, rb, true);
  }
  e1 /= N; eM /= N; eZ /= N;
  ok(Math.abs(e1 / truth - 1) < 0.01, 'estimator: RIS alone is unbiased', `${(e1 / truth).toFixed(4)} x truth`);
  ok(Math.abs(eZ / truth - 1) < 0.01, 'estimator: merging with the 1/Z contribution count is unbiased', `${(eZ / truth).toFixed(4)} x truth`);
  ok(eM / truth < 0.97 && eM / truth > 0.5, 'estimator: merging with 1/M loses energy where the neighbour cannot see the light', `${(eM / truth).toFixed(4)} x truth`);
}

console.log(fails ? `${fails} test(s) failed` : 'all passed');
process.exitCode = fails ? 1 : 0;
