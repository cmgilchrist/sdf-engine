// Copyright (c) 2026 Colin M. Gilchrist, MIT (see /LICENSE).
// Baked distance fields, browser side: the GLSL that samples an R16F 3D distance texture conservatively, its
// scene.textures3d entry, and a JS mirror of the sampler (CPU tests / CPU collision queries). Browser-safe (no node).
//
// meta (written by bake.node.mjs as <name>.meta.js): { origin, voxel, size: [nx,ny,nz], format: 'r16f', band, refine,
//   margin, err [, topAxis] }. Voxel (i,j,k) centre = origin + voxel*(i,j,k); index = i + nx*(j + ny*k); stored values
//   are signed distances clamped to +-band. err = the largest measured overestimate of the baked value off the surface.

import { fromHalf } from './half.js';

const f = (x) => { const s = (+x).toPrecision(9); return s.includes('.') || s.includes('e') ? s : s + '.0'; };
const AX = { x: 0, y: 1, z: 2 };
const RULE = '// ----------------------------------------------------------------';

// default header comment (title: string, or (meta) => string; the comment line(s), no leading / trailing newline)
const defaultTitle = (fn, C) => (m) => m
  ? `${RULE} baked field ${fn} (engine/scene/bake)\n// voxel (i,j,k) centre = ${C}_LO + ${C}_VOX * (i,j,k)`
  : `${RULE} baked field ${fn} (engine/scene/bake): no bake on disk`;

// GLSL for a given grid (meta == null: stub, 1e5 everywhere and exact = true).
//   float <fn>Pure(vec3 p): pure texture (shadow / AO / any lower-precision use). Outside the grid: distance to the grid
//     + margin (a lower bound: the surface is >= margin inside every grid face), and with topAxis ('z' default) >= band
//     past the top face (the bake holds every point where the field is below band there), so blends stay identical.
//   float <fn>(vec3 p, out bool exact): the same value; exact = true when |d| < <C>_REFINE: the caller should evaluate
//     the exact field there (near-surface refinement).
// Both subtract <C>_ERR, so they stay conservative wherever they stand in for the exact field.
// Needs `uniform sampler3D <tex>; uniform float <ready>;` declared with #define ENGINE_TEX3D (the scene shader does that
// for scene.textures3d); without ENGINE_TEX3D it compiles to the 1e5 stub and declares <ready> = 0.
export function bakedFieldGLSL({ meta: m = null, fn = 'bakedField', tex = 'bakedFieldTex', ready, consts = 'BAKED_FIELD', title, topAxis } = {}) {
  const C = consts; ready = ready ?? tex + 'Ready';
  const head = typeof title === 'function' ? title(m) : title != null ? title : defaultTitle(fn, C)(m);
  if (!m) return /* glsl */ `
${head}
#ifndef ENGINE_TEX3D
const float ${ready} = 0.0;
#endif
float ${fn}Pure(vec3 p) { return 1e5; }
float ${fn}(vec3 p, out bool exact) { exact = true; return 1e5; }
`;
  const [nx, ny, nz] = m.size;
  const top = topAxis !== undefined ? topAxis : m.topAxis !== undefined ? m.topAxis : 'z';
  if (top !== null && !(top in AX)) throw new Error(`bakedFieldGLSL: topAxis must be 'x', 'y', 'z' or null, got ${top}`);
  const outsideRule = top
    ? `  // outside the grid: past the sides / bottom the crop box is >= margin away (the cropped piece lies inside it);
  // above the top the field is >= band (the grid holds every point where it is below band), so blends stay identical
  float d = outside > 0.0 ? max(outside + ${C}_MARGIN, g.${top} > ${C}_N.${top} - 1.0 ? ${C}_BAND : 0.0)
                          : texture(${tex}, (gc + 0.5) / ${C}_N).r;`
    : `  // outside the grid: the surface is >= margin inside every grid face
  float d = outside > 0.0 ? outside + ${C}_MARGIN
                          : texture(${tex}, (gc + 0.5) / ${C}_N).r;`;
  return /* glsl */ `
${head}
const vec3  ${C}_LO = vec3(${f(m.origin[0])}, ${f(m.origin[1])}, ${f(m.origin[2])});
const vec3  ${C}_N = vec3(${f(nx)}, ${f(ny)}, ${f(nz)});
const float ${C}_VOX = ${f(m.voxel)};
const float ${C}_BAND = ${f(m.band)};      // stored distances are clamped to +-band
const float ${C}_REFINE = ${f(m.refine)};  // |d| below this: evaluate the exact base
const float ${C}_ERR = ${f(m.err ?? 0)};   // max measured (baked - exact) for |baked| >= refine
const float ${C}_MARGIN = ${f(m.margin ?? 0)}; // the grid reaches this far past the crop box (sides, bottom)
#ifndef ENGINE_TEX3D
// stand-alone compile (verify harness, no sampler3D): the bake is never used
const float ${ready} = 0.0;
float ${fn}Pure(vec3 p) { return 1e5; }
#else
float ${fn}Pure(vec3 p) {
  vec3 g = (p - ${C}_LO) / ${C}_VOX;            // voxel coordinates
  vec3 gc = clamp(g, vec3(0.0), ${C}_N - 1.0);
  float outside = length(g - gc) * ${C}_VOX;      // distance to the grid box
${outsideRule}
  return d - ${C}_ERR;
}
#endif
float ${fn}(vec3 p, out bool exact) {
  float d = ${fn}Pure(p);
  exact = abs(d + ${C}_ERR) < ${C}_REFINE;
  return d;
}
`;
}

// scene.textures3d entry (file relative to the module that hands the scene to the renderer); {} without a bake
export function bakedTextureEntry({ meta, tex = 'bakedFieldTex', file }) {
  return meta ? { [tex]: { file, size: meta.size, format: 'r16f', filter: 'linear', wrap: 'clamp' } } : {};
}

// JS mirror of <fn>Pure: (x, y, z) => d, same trilinear (texel centres, clamp to edge) and outside rule.
// halfData: Uint16Array of halves (or a Float32Array of decoded values). opts.err (default meta.err ?? 0) is subtracted
// like the GLSL does; pass { err: 0 } for the raw field. opts.topAxis overrides meta.topAxis ?? 'z'.
export function sampleBakedJS(meta, halfData, opts = {}) {
  const { origin, voxel: V, size, band } = meta, [nx, ny, nz] = size;
  const margin = meta.margin ?? 0, err = opts.err ?? meta.err ?? 0;
  const top = opts.topAxis !== undefined ? opts.topAxis : meta.topAxis !== undefined ? meta.topAxis : 'z';
  const ta = top === null ? -1 : AX[top];
  if (halfData.length !== nx * ny * nz) throw new Error(`sampleBakedJS: ${halfData.length} values for a ${size.join('x')} grid`);
  let dec = halfData;
  if (halfData instanceof Uint16Array) { dec = new Float32Array(halfData.length); for (let i = 0; i < dec.length; i++) dec[i] = fromHalf(halfData[i]); }
  const at = (i, j, k) => dec[(k * ny + j) * nx + i];
  const g = [0, 0, 0], gc = [0, 0, 0], i0 = [0, 0, 0], fr = [0, 0, 0];
  return (x, y, z) => {
    g[0] = (x - origin[0]) / V; g[1] = (y - origin[1]) / V; g[2] = (z - origin[2]) / V;
    for (let a = 0; a < 3; a++) gc[a] = Math.min(Math.max(g[a], 0), size[a] - 1);
    const o = Math.hypot(g[0] - gc[0], g[1] - gc[1], g[2] - gc[2]) * V;
    if (o > 0) return Math.max(o + margin, ta >= 0 && g[ta] > size[ta] - 1 ? band : 0) - err;
    for (let a = 0; a < 3; a++) { i0[a] = Math.max(0, Math.min(Math.floor(gc[a]), size[a] - 2)); fr[a] = gc[a] - i0[a]; }
    let s = 0;
    for (let c = 0; c < 8; c++) { const u = c & 1, v = (c >> 1) & 1, w = c >> 2;
      s += (u ? fr[0] : 1 - fr[0]) * (v ? fr[1] : 1 - fr[1]) * (w ? fr[2] : 1 - fr[2]) * at(i0[0] + u, i0[1] + v, i0[2] + w); }
    return s - err;
  };
}
