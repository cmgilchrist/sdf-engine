// engine/matlayer: node-style material description that compiles to GLSL.
//
// A material is a small expression graph built from plain function calls:
//
//   import * as M from 'engine/matlayer/index.js';
//   const rust  = M.surface({ albedo: M.mix('#5a2a12', '#8a4a20', M.fbm({ scale: 90 })), roughness: 0.85 });
//   const paint = M.surface({ albedo: '#c8a21a', roughness: 0.35, bump: { height: M.fbm({ scale: 600 }), amount: 2e-5 } });
//   const worn  = M.blend(paint, M.pbr('cast_iron', { tile: 0.5 }), M.edgeWear({ amount: 0.55 }));
//
// Node types: 'float', 'vec3', 'vec4' (worley result) and 'mat' (a layered surface sample, GLSL struct MlS). Numbers,
// [r, g, b] arrays (linear) and '#rrggbb' strings (sRGB, converted to linear) are accepted wherever a node is.
// The compiler (compileMaterial) walks the graph once, emits one GLSL statement per distinct node (shared subgraphs are
// evaluated once) and records what the graph needs (curvature taps, texture sets, the wrapped material), so unused
// features cost nothing. Everything is evaluated at the 3D hit point: no UVs, no seams.

export const fl = (x) => { const s = String(+x); return /[.e]|Infinity|NaN/.test(s) ? s : s + '.0'; };
export const v3 = (a) => `vec3(${fl(a[0])}, ${fl(a[1])}, ${fl(a[2])})`;
const srgb2lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
export function hex(s) {
  const m = /^#?([0-9a-f]{6})$/i.exec(s);
  if (!m) throw new Error(`matlayer: bad colour "${s}" (use '#rrggbb')`);
  return [0, 2, 4].map((i) => srgb2lin(parseInt(m[1].slice(i, i + 2), 16) / 255));
}

let nodeSerial = 0;
export class Node {
  constructor(type, kind, props = {}, deps = []) { this.type = type; this.kind = kind; this.props = props; this.deps = deps; this.serial = nodeSerial++; }
}
export const isNode = (x) => x instanceof Node;
// coerce a JS value to a node
export function N(x) {
  if (x instanceof Node) return x;
  if (typeof x === 'number') return new Node('float', 'const', { glsl: fl(x) });
  if (typeof x === 'string') return new Node('vec3', 'const', { glsl: v3(hex(x)) });
  if (Array.isArray(x) && x.length === 3 && x.every((v) => typeof v === 'number')) return new Node('vec3', 'const', { glsl: v3(x) });
  throw new Error(`matlayer: cannot use ${JSON.stringify(x)} as a node`);
}
const widest = (ns) => (ns.some((n) => n.type === 'vec3') ? 'vec3' : 'float');
// generic op: template with $0, $1 ... placeholders
const op = (tpl, args, type = null) => { const d = args.map(N); return new Node(type || widest(d), 'op', { tpl }, d); };

// ---------------------------------------------------------------- inputs
const input = (type, glsl, uses = null) => new Node(type, 'input', { glsl, uses });
export const P = input('vec3', 'P');                         // hit point (world space, or the assignment's frame)
export const Nrm = input('vec3', 'c.N');                     // geometric normal
export const upVec = input('vec3', 'c.up');                  // world up in the evaluation frame
export const up = input('float', 'dot(c.N, c.up)');          // 1 facing up, -1 facing down
export const curvature = input('float', 'c.curv', 'curv');   // signed, dimensionless (+ convex, - concave); see ml_curvature
export const ao = input('float', 'c.ao', 'ao');              // the engine's ambient occlusion at the hit (1 = open)
export const dist = input('float', 'c.t');                   // camera distance of the hit (metres)
export const footprint = input('float', 'c.fw');             // pixel footprint at the hit (metres)
export const baseId = input('float', 'c.id');                // material id returned by the wrapped map()
export const time = input('float', 'iTime');
// the wrapped scene's own material at this point (for re-skins that layer over the original look)
export const base = () => new Node('mat', 'base', {}, []);

// ---------------------------------------------------------------- math
export const add = (a, b) => op('($0 + $1)', [a, b]);
export const sub = (a, b) => op('($0 - $1)', [a, b]);
export const mul = (a, b) => op('($0 * $1)', [a, b]);
export const div = (a, b) => op('($0 / $1)', [a, b]);
export const mix = (a, b, k) => { const d = [a, b, k].map(N); return new Node(widest([d[0], d[1]]), 'op', { tpl: d[0].type === d[1].type ? 'mix($0, $1, $2)' : 'mix(vec3($0), vec3($1), $2)' }, d); };
export const min = (a, b) => op('min($0, $1)', [a, b]);
export const max = (a, b) => op('max($0, $1)', [a, b]);
export const clamp = (x, lo = 0, hi = 1) => op('clamp($0, $1, $2)', [x, lo, hi], N(x).type);
export const saturate = (x) => clamp(x, 0, 1);
export const smoothstep = (e0, e1, x) => op('smoothstep($0, $1, $2)', [e0, e1, x], N(x).type);
export const step = (e, x) => op('step($0, $1)', [e, x], N(x).type);
export const pow = (x, y) => { const d = [N(x), N(y)]; return new Node(d[0].type, 'op', { tpl: d[0].type === 'vec3' && d[1].type === 'float' ? 'pow(max($0, 0.0), vec3($1))' : 'pow(max($0, 0.0), $1)' }, d); };
export const abs = (x) => op('abs($0)', [x]);
export const sqrt = (x) => op('sqrt(max($0, 0.0))', [x]);
export const sin = (x) => op('sin($0)', [x]);
export const cos = (x) => op('cos($0)', [x]);
export const fract = (x) => op('fract($0)', [x]);
export const floor = (x) => op('floor($0)', [x]);
export const oneMinus = (x) => op('(1.0 - $0)', [x]);
export const dot = (a, b) => op('dot($0, $1)', [a, b], 'float');
export const length = (a) => op('length($0)', [a], 'float');
export const normalize = (a) => op('normalize($0)', [a], 'vec3');
export const vec3 = (x, y, z) => op('vec3($0, $1, $2)', [x, y, z], 'vec3');
export const x = (v) => op('$0.x', [v], 'float');
export const y = (v) => op('$0.y', [v], 'float');
export const z = (v) => op('$0.z', [v], 'float');
export const luminance = (c) => op('dot($0, vec3(0.2126, 0.7152, 0.0722))', [c], 'float');
// remap x from [a, b] to [c, d], clamped
export const remap = (v, a, b, c = 0, d = 1) => op('mix($3, $4, clamp(($0 - $1) / ($2 - $1), 0.0, 1.0))', [v, a, b, c, d], 'float');
// escape hatch: a GLSL expression with $0, $1 ... placeholders (may use c.* of MlCtx and P)
export const glsl = (type, tpl, ...args) => op(tpl, args, type);

// ---------------------------------------------------------------- noise (band-limited by the pixel footprint)
// Common options: scale (features per metre), p (position node, default P), octaves, lacunarity, gain.
const noiseP = (o) => N(o.p ?? P);
const basisFn = { value: 'ml_value', gradient: 'ml_gradient', simplex: 'ml_simplex' };
const fbmFn = { value: 'ml_fbmValue', gradient: 'ml_fbmGradient', simplex: 'ml_fbmSimplex' };
function pick(table, name, what) { if (!table[name]) throw new Error(`matlayer: unknown ${what} "${name}" (${Object.keys(table).join(', ')})`); return table[name]; }
// single-octave noise in ~[-1, 1]; basis: 'value' | 'gradient' | 'simplex'
export const noise = (o = {}) => new Node('float', 'op', { tpl: `(${pick(basisFn, o.basis ?? 'gradient', 'noise basis')}($0 * ${fl(o.scale ?? 10)}) * ml_bandK(c.fw * ${fl(o.scale ?? 10)}))` }, [noiseP(o)]);
// fractal Brownian motion in ~[-1, 1]; `unit: true` remaps to [0, 1]
export function fbm(o = {}) {
  const s = fl(o.scale ?? 10), oct = Math.max(1, Math.round(o.octaves ?? 4));
  const call = `${pick(fbmFn, o.basis ?? 'gradient', 'noise basis')}($0 * ${s}, max(${oct} - ML_OCT_DROP, 1), ${fl(o.lacunarity ?? 2)}, ${fl(o.gain ?? 0.5)}, c.fw * ${s})`;
  return new Node('float', 'op', { tpl: o.unit ? `(0.5 + 0.5 * ${call})` : call }, [noiseP(o)]);
}
// ridged multifractal in [0, 1] (1 on the ridges)
export function ridged(o = {}) {
  const s = fl(o.scale ?? 10), oct = Math.max(1, Math.round(o.octaves ?? 4));
  return new Node('float', 'op', { tpl: `ml_ridged($0 * ${s}, max(${oct} - ML_OCT_DROP, 1), ${fl(o.lacunarity ?? 2)}, ${fl(o.gain ?? 0.5)}, c.fw * ${s})` }, [noiseP(o)]);
}
// Worley / Voronoi cells: returns { f1, f2, f2f1, edge, cell } float nodes (distances in cell units, cell id in [0, 1)).
// f2f1 = F2 - F1 (0 on borders); edge = distance to the border between the two nearest cells (crack / plate patterns).
// Each output fades to its mean under the band limit (cells smaller than ~2 pixels).
export function worley(o = {}) {
  const s = fl(o.scale ?? 10);
  const w = new Node('vec4', 'op', { tpl: `ml_worley($0 * ${s}, ${fl(o.jitter ?? 1)})` }, [noiseP(o)]);
  const k = `ml_bandK(c.fw * ${s})`;
  const out = (tpl) => new Node('float', 'op', { tpl }, [w]);
  return { f1: out(`mix(0.55, $0.x, ${k})`), f2: out(`mix(1.0, $0.y, ${k})`), f2f1: out(`mix(0.45, $0.y - $0.x, ${k})`), edge: out(`mix(0.25, $0.w, ${k})`), cell: out('$0.z') };
}
export const voronoi = worley;
// domain warp helper: p + amount * (three decorrelated fbm channels)
export function warp(o = {}) {
  const p = noiseP(o), s = o.scale ?? 10, a = o.amount ?? 0.01, oct = o.octaves ?? 2;
  const ch = (off) => fbm({ p: add(p, off), scale: s, octaves: oct, basis: o.basis ?? 'gradient' });
  return add(p, mul(vec3(ch([0, 0, 0]), ch([31.7, 11.3, 5.9]), ch([7.1, 23.9, 41.3])), a));
}

// ---------------------------------------------------------------- wear masks driven by the SDF (floats in [0, 1])
// Edge wear: scuffs / paint chips on convex edges. amount 0..1 widens the worn band, breakup = noise contribution,
// scale = chip size (features per metre), sharpness = chip edge hardness.
export function edgeWear({ amount = 0.5, scale = 120, breakup = 1.0, sharpness = 6, gain = 1.0, p = P } = {}) {
  const nz = fbm({ p, scale, octaves: 4, basis: 'gradient' });
  const v = add(gain === 0 ? mul(nz, breakup) : add(mul(curvature, gain), mul(nz, breakup)), sub(amount, 1));
  return saturate(add(mul(v, sharpness), 0.5));
}
// Cavity grime: dirt / oil gathering in concave areas and occluded corners. Combines negative curvature with the
// engine's AO (aoWeight), broken up by noise. gain: 0 gives an AO-only mask (no curvature taps).
export function cavity({ amount = 0.5, scale = 60, breakup = 0.5, sharpness = 3, aoWeight = 1.5, gain = 1.2, p = P } = {}) {
  const nz = fbm({ p, scale, octaves: 3, basis: 'gradient' });
  const occl = mul(oneMinus(ao), aoWeight);
  const v = add(add(gain === 0 ? occl : add(mul(curvature, -gain), occl), mul(nz, breakup)), sub(amount, 1));
  return saturate(add(mul(v, sharpness), 0.5));
}
// Gravity streaks (coolant, rust, rain): noise stretched along world up, on walls only (fades on floors / ceilings).
// scale = streak count per metre across, stretch = streak length / width, amount 0..1 = coverage.
export function streaks({ amount = 0.4, scale = 60, stretch = 14, sharpness = 4, octaves = 3, p = P } = {}) {
  const pp = N(p);
  const q = add(pp, mul(upVec, mul(dot(pp, upVec), 1 / stretch - 1)));      // compress along up
  const nz = fbm({ p: q, scale, octaves, basis: 'gradient' });
  const lenVar = fbm({ p: pp, scale: scale * 0.11, octaves: 2, basis: 'value' });   // streak length varies slowly
  const wall = oneMinus(smoothstep(0.45, 0.9, abs(up)));
  return mul(saturate(add(mul(add(add(nz, mul(lenVar, 0.6)), sub(amount, 0.6)), sharpness), 0.5)), wall);
}
// Things settle on up-facing surfaces (dust, sand, snow): 0..1 by how much the normal faces up, broken up by noise.
export function settle({ amount = 0.5, scale = 40, breakup = 0.35, sharpness = 4, p = P } = {}) {
  const nz = fbm({ p, scale, octaves: 3, basis: 'gradient' });
  return saturate(add(mul(add(add(up, mul(nz, breakup)), sub(mul(amount, 2), 1.6)), sharpness), 0.5));
}

// ---------------------------------------------------------------- materials
const MAT_FIELDS = { albedo: 'vec3', roughness: 'float', metal: 'float', spec: 'float', emissive: 'vec3', occ: 'float', height: 'float', sss: 'float', bump: 'float', bumpFreq: 'float' };
// A procedural surface. Fields (all optional, nodes or constants): albedo (linear rgb), roughness, metal, spec (F0 of
// dielectrics, default 0.04), emissive, occ (cavity multiplier on the engine AO), height (0..1, for height blends), sss.
//   from:  start from another material instead of the defaults (override a few fields of a pbr() set or of base())
//   bump:  { height: <float node>, amount: <metres>, eps?: <metres> } perturbs the shading normal by the gradient of a
//          procedural height (4 extra evaluations of that subgraph; skipped in draft)
//   engineBump / engineBumpFreq: the engine's own fbm bump (Mat.bump / Mat.bumpFreq)
export function surface(o = {}) {
  const fields = {}, deps = [];
  for (const [k, v] of Object.entries(o)) {
    if (k === 'from' || k === 'bump' || v == null) continue;
    const f = k === 'engineBump' ? 'bump' : k === 'engineBumpFreq' ? 'bumpFreq' : k;
    if (!MAT_FIELDS[f]) throw new Error(`matlayer.surface: unknown field "${k}"`);
    let n = N(v);
    if (MAT_FIELDS[f] === 'vec3' && n.type === 'float') n = op('vec3($0)', [n], 'vec3');
    if (MAT_FIELDS[f] !== n.type) throw new Error(`matlayer.surface: field "${k}" must be ${MAT_FIELDS[f]}`);
    fields[f] = deps.length; deps.push(n);
  }
  const from = o.from ? deps.push(asMat(o.from)) - 1 : -1;
  const bump = o.bump ? { height: N(o.bump.height), amount: o.bump.amount ?? 1e-4, eps: o.bump.eps ?? 2e-4 } : null;
  return new Node('mat', 'surface', { fields, from, bump }, deps);
}
function asMat(m) { if (!(m instanceof Node) || m.type !== 'mat') throw new Error('matlayer: expected a material node (surface / pbr / blend / base)'); return m; }
// A triplanar PBR texture set (engine/matlayer/assets/<set>). Options:
//   tile       metres per texture repeat (default: the set's physical size)
//   blend      triplanar blend exponent (1 soft .. 16 hard seams; default 6)
//   sharpness  mip bias in octaves (+ sharper, - blurrier; default 0)
//   normal     normal-map strength (default 1)
//   metal      metalness (default per set)   tint: colour multiplier   roughness: multiplier
//   p          sample position (default P; pass a transformed position for per-part offsets)
export function pbr(set, o = {}) {
  const deps = [N(o.p ?? P)];
  if (o.tint != null) deps.push(N(o.tint));
  return new Node('mat', 'pbr', { set: String(set), tile: o.tile ?? null, blend: o.blend ?? 6, sharpness: o.sharpness ?? 0, normal: o.normal ?? 1,
    metal: o.metal ?? null, roughness: o.roughness ?? 1, tint: o.tint != null }, deps);
}
// Layer `top` over `bottom` by a 0..1 mask. heightBlend (0..1): let the bottom layer's height decide where the top
// layer appears first (top fills the pits), with that contrast.
export function blend(bottom, top, mask, { heightBlend = 0 } = {}) {
  return new Node('mat', 'blend', { heightBlend }, [asMat(bottom), asMat(top), N(mask)]);
}
// read one field of a material as a node (albedo, roughness, metal, height, occ ...)
export function get(mat, field) {
  if (field !== 'normal' && !MAT_FIELDS[field]) throw new Error(`matlayer.get: unknown field "${field}"`);
  return new Node(field === 'normal' ? 'vec3' : MAT_FIELDS[field], 'op', { tpl: `$0.${field === 'normal' ? 'n' : field}` }, [asMat(mat)]);
}

// ---------------------------------------------------------------- compiler
const GLSL_TYPE = { float: 'float', vec3: 'vec3', vec4: 'vec4', mat: 'MlS' };
class Emitter {
  constructor(shared, prefix) { this.shared = shared; this.prefix = prefix; this.lines = []; this.memo = new Map(); this.k = 0; }
  tmp(type, expr) { const v = `${this.prefix}${this.k++}`; this.lines.push(`  ${GLSL_TYPE[type]} ${v} = ${expr};`); return v; }
  emit(node) {
    if (this.memo.has(node)) return this.memo.get(node);
    let r;
    if (node.kind === 'const') r = node.props.glsl;
    else if (node.kind === 'input') { if (node.props.uses) this.shared.uses[node.props.uses] = true; r = node.props.glsl; }
    else if (node.kind === 'op') {
      const a = node.deps.map((d) => this.emit(d));
      r = this.tmp(node.type, node.props.tpl.replace(/\$(\d+)/g, (_, i) => a[+i]));
    } else if (node.kind === 'base') { this.shared.uses.base = true; r = 'sBase'; }
    else if (node.kind === 'pbr') {
      const p = node.props, sh = this.shared;
      const info = sh.setInfo(p.set);
      const a = node.deps.map((d) => this.emit(d));
      r = this.tmp('mat', `ml_triplanar(c, ${a[0]}, ${info.layer}, ${fl(1 / (p.tile ?? info.sizeMeters ?? 1))}, ${fl(p.blend)}, ${fl(2 ** -p.sharpness)}, ${fl(p.normal)}, ${fl(p.metal ?? info.metal ?? 0)})`);
      if (p.tint) this.lines.push(`  ${r}.albedo *= ${a[1]};`);
      if (p.roughness !== 1) this.lines.push(`  ${r}.roughness = clamp(${r}.roughness * ${fl(p.roughness)}, 0.0, 1.0);`);
    } else if (node.kind === 'blend') {
      const [a, b, m] = node.deps.map((d) => this.emit(d));
      const k = node.props.heightBlend > 0 ? `ml_heightMask(clamp(${m}, 0.0, 1.0), ${a}.height, ${fl(node.props.heightBlend)})` : `clamp(${m}, 0.0, 1.0)`;
      r = this.tmp('mat', `ml_mix(${a}, ${b}, ${k})`);
    } else if (node.kind === 'surface') {
      const p = node.props, a = node.deps.map((d) => this.emit(d));
      r = this.tmp('mat', p.from >= 0 ? a[p.from] : 'ml_surface(c)');
      for (const [f, i] of Object.entries(p.fields)) this.lines.push(`  ${r}.${f} = ${a[i]};`);
      if (p.bump) {
        const fn = this.shared.heightFn(p.bump.height);
        this.lines.push('#if ML_BUMP', '  {',
          `    float he = max(${fl(p.bump.eps)}, c.fw); vec3 hg = vec3(0.0);`,
          `    for (int i = ENGINE_ZERO; i < 4; i++) { vec3 e = ml_tetra(i); hg += e * ${fn}(P + e * he, c, sBase); }`,
          `    hg *= 0.75 / he; hg -= dot(hg, ${r}.n) * ${r}.n;`,
          `    ${r}.n = normalize(${r}.n - ${fl(p.bump.amount)} * hg);`,
          '  }', '#endif');
      }
    } else throw new Error(`matlayer: unknown node kind "${node.kind}"`);
    this.memo.set(node, r);
    return r;
  }
}

// Shared compile state of one layer: feature usage, texture-set table, generated helper functions.
export function createCompileState(setTable = {}) {
  const st = {
    uses: {}, sets: [], functions: [], fnMemo: new Map(), fnUses: new Map(),
    setInfo(slug) {
      let layer = st.sets.indexOf(slug);
      if (layer < 0) { layer = st.sets.length; st.sets.push(slug); }
      st.uses.tex = true;
      return { layer, ...(setTable[slug] || {}) };
    },
    // a float subgraph as a GLSL function of P (for finite-difference bump): float name(vec3 P, MlCtx c, MlS sBase)
    heightFn(node) {
      if (st.fnMemo.has(node)) { Object.assign(st.uses, st.fnUses.get(node)); return st.fnMemo.get(node); }
      const name = `mlH${st.fnMemo.size}`;
      const em = new Emitter(st, 'h');
      const outer = st.uses; st.uses = {};          // what this function needs, so a second user inherits it (curvature taps ...)
      const r = em.emit(node);
      st.fnUses.set(node, st.uses); st.uses = { ...outer, ...st.uses };
      st.functions.push(`float ${name}(vec3 P, MlCtx c, MlS sBase) {\n${em.lines.join('\n')}\n  return ${r};\n}`);
      st.fnMemo.set(node, name);
      return name;
    },
  };
  return st;
}
// Compile one material graph to `void <name>(MlCtx c, MlS sBase, out MlS s)`; helper functions go to state.functions.
export function compileMaterial(mat, name, state) {
  const em = new Emitter(state, 'v');
  const r = em.emit(asMat(mat));
  return `void ${name}(MlCtx c, MlS sBase, out MlS s) {\n  vec3 P = c.P;\n${em.lines.join('\n')}\n  s = ${r};\n}`;
}

// a model parameter (uniform float declared by the wrapped model's `params`) as a node: live-tunable materials
export const param = (name) => { if (!/^[A-Za-z_]\w*$/.test(name)) throw new Error(`matlayer.param: bad name "${name}"`); return input('float', name); };
