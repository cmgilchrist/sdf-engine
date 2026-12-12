// StepSdfScene — data-driven multi-instance SDF raymarcher for STEP-derived library entries
// (primitive lists + brick-grid SDF atlas, instanced, per-link BVH, kinematic links). See
// stepsdf/viewer/docs/API.md. No triangles are rendered except the single fullscreen triangle that
// runs the raymarching fragment shader. `three` is a bare specifier: the host page maps it.
import * as THREE from 'three';
import { buildBVH } from './bvh.js';
import { makeDemo } from './demo.js';
import { TEX_W, fullscreenVertex, marchFragment, presentFragment } from './shader.js';
import { urlSource } from './source.js';
import { KinematicChain } from '../kinematics/chain.js';

const QUALITY = {
  draft: { MAX_STEPS: 110, SHADOW_STEPS: 64, AO_TAPS: 2, REFLECT: 0, MAX_NODES_VISIT: 160, maxSamples: 12 },
  balanced: { MAX_STEPS: 200, SHADOW_STEPS: 128, AO_TAPS: 3, REFLECT: 0, MAX_NODES_VISIT: 320, maxSamples: 24 },
  high: { MAX_STEPS: 320, SHADOW_STEPS: 192, AO_TAPS: 5, REFLECT: 1, MAX_NODES_VISIT: 512, maxSamples: 32 },
};

const DEFAULT_MATERIAL = { name: 'default', baseColor: '#9a9c9e', metalness: 0, roughness: 0.5, clearcoat: 0, noise: 0, transmission: 0 };

function srgbToLinear(c) { return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
function hexToLinear(hex) {
  let h = String(hex || '#888888').replace('#', '');
  if (h.length === 3) h = h.split('').map((x) => x + x).join('');
  const n = parseInt(h, 16);
  return [srgbToLinear(((n >> 16) & 255) / 255), srgbToLinear(((n >> 8) & 255) / 255), srgbToLinear((n & 255) / 255)];
}
function halton(i, b) { let f = 1, r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; }

function dataTex(texels, comps = 4) {
  const n = Math.max(1, texels);
  const rows = Math.max(1, Math.ceil(n / TEX_W));
  const arr = new Float32Array(TEX_W * rows * comps);
  const tex = new THREE.DataTexture(arr, TEX_W, rows, comps === 4 ? THREE.RGBAFormat : THREE.RGFormat, THREE.FloatType);
  tex.minFilter = tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  return { tex, arr };
}

// 3x4 row-major -> Matrix4
function mat4From34(a, o = 0) {
  return new THREE.Matrix4().set(a[o], a[o + 1], a[o + 2], a[o + 3], a[o + 4], a[o + 5], a[o + 6], a[o + 7], a[o + 8], a[o + 9], a[o + 10], a[o + 11], 0, 0, 0, 1);
}
function rows34(m) { const e = m.elements; return [e[0], e[4], e[8], e[12], e[1], e[5], e[9], e[13], e[2], e[6], e[10], e[14]]; }
function xfBox(m, mn, mx) {
  const box = new THREE.Box3();
  const v = new THREE.Vector3();
  for (let i = 0; i < 8; i++) box.expandByPoint(v.set(i & 1 ? mx[0] : mn[0], i & 2 ? mx[1] : mn[1], i & 4 ? mx[2] : mn[2]).applyMatrix4(m));
  return box;
}

// depth of a flattened BVH (node indices are global, starting at nodeBase)
function bvhDepth(nodes, nodeBase) {
  let max = 0;
  const st = [[0, 1]];
  while (st.length) {
    const [i, d] = st.pop();
    max = Math.max(max, d);
    const n = nodes[i];
    if (n[7] === 0) st.push([n[3] - nodeBase, d + 1], [n[3] - nodeBase + 1, d + 1]);
  }
  return max;
}

async function fetchWithProgress(get, name, onProgress, base, span) {
  const res = await get(name);
  if (!res.ok) throw new Error(`${get.label || ''}${name}: HTTP ${res.status}`);
  const total = +res.headers.get('x-decoded-length') || +res.headers.get('content-length') || 0;
  if (!res.body || !total || !onProgress) return res.arrayBuffer();
  const reader = res.body.getReader();
  let buf = new Uint8Array(total);
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (got + value.length > buf.length) { // content-length lied (compression): fall back
      const bigger = new Uint8Array(Math.max(buf.length * 2, got + value.length));
      bigger.set(buf.subarray(0, got)); buf = bigger;
    }
    buf.set(value, got); got += value.length;
    onProgress(base + span * Math.min(1, got / total));
  }
  return buf.buffer.slice(0, got);
}

export class StepSdfScene {
  /**
   * @param {string|Function} source  entry folder URL, or a source `get(name) -> Promise<Response>`
   *   (see source.js: urlSource, filesLibrary(...).entry(id))
   */
  static async load(source, opts = {}) {
    const get = typeof source === 'function' ? source : urlSource(source);
    const base = get.base || '';
    const onProgress = opts.onProgress || (() => {});
    onProgress(0);
    const mres = await get('manifest.json');
    if (!mres.ok) throw new Error(`${get.label || ''}manifest.json: HTTP ${mres.status}`);
    const manifest = await mres.json();
    onProgress(0.05);
    let bin = new ArrayBuffer(0);
    const needsBin = Object.values(manifest.sections || {}).some((s) => (s.count || s.bytes || 0) > 0);
    // sdf.bin and kinematics.json are independent: fetch them concurrently
    const kinP = get('kinematics.json').then((kr) => (kr.ok ? kr.json() : null)).catch(() => null);
    if (needsBin) bin = await fetchWithProgress(get, 'sdf.bin', onProgress, 0.05, 0.85);
    onProgress(0.92);
    // optional: <entry>/kinematics.json (links/joints mirror of kinematics.urdf)
    const kinematics = await kinP;
    const scene = new StepSdfScene(manifest, bin, base, kinematics, opts);
    onProgress(1);
    return scene;
  }

  constructor(manifest, bin, baseUrl = '', kinematics = null, opts = {}) {
    this.manifest = manifest;
    // cutaway: manifest.cutaway lists instance ids (enclosure panels, doors) hidden so the axes are visible.
    // On by default; opts.cutaway === false shows the full enclosure. Hidden instances are left out of the BVH.
    this.cutaway = opts.cutaway !== false && Array.isArray(manifest.cutaway) && manifest.cutaway.length > 0;
    // manifest.hidden: solids that are not part of the as-installed machine (always left out)
    this._hidden = new Set([...(this.cutaway ? manifest.cutaway : []), ...(manifest.hidden || [])]);
    this.kinematics = kinematics;
    this.baseUrl = baseUrl;
    this._quality = 'balanced';
    this._maxSamples = QUALITY.balanced.maxSamples;
    this._maxSamplesUser = null;
    this._adaptive = true;
    this._scale = 0.75;
    this._samples = 0;
    this._frameMs = 16;
    this._lastT = 0;
    this._dirty = true;
    this._lastCam = new Float32Array(32);
    this._lastSize = [0, 0];
    this.exposure = 1.0;
    this.grain = 0.012;
    this._build(bin);
  }

  // ------------------------------------------------------------------ data
  _build(bin) {
    const m = this.manifest;
    const sec = m.sections || {};
    const f32 = (s) => (s && s.count ? new Float32Array(bin, s.offset, (s.count * s.stride) / 4) : new Float32Array(0));
    const prims = f32(sec.prims), segs = f32(sec.segs), bmap = f32(sec.bmap);
    const nPrims = prims.length / 20, nSegs = segs.length / 8, nCells = bmap.length / 2;

    // up axis: model -> viewer (Y up)
    this.up = new THREE.Matrix4();
    if ((m.upAxis || 'Z').toUpperCase() === 'Z') this.up.set(1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1);

    // segments -> expanded records (arcs pre-expanded: endpoints, mid direction, half aperture); packed per
    // prim below: all lines first (1 texel: x0,y0,x1,y1), then arcs (3 texels)
    const segX = new Float32Array(nSegs * 12);
    const sb = (i) => segX.subarray(i * 12, i * 12 + 12);
    const segBox = new Float32Array(nSegs * 4); // 2D bbox per seg
    for (let i = 0; i < nSegs; i++) {
      const s = segs.subarray(i * 8, i * 8 + 8), o = sb(i);
      if (s[0] < 0.5) {
        o.set([0, s[1], s[2], 0, s[3], s[4], 0, 0, 0, 0, 0, 0]);
        segBox.set([Math.min(s[1], s[3]), Math.min(s[2], s[4]), Math.max(s[1], s[3]), Math.max(s[2], s[4])], i * 4);
      } else {
        const [cx, cy, r, a0, da] = [s[1], s[2], s[3], s[4], s[5]];
        const full = Math.abs(da) >= 2 * Math.PI - 1e-6;
        const a1 = a0 + da, am = a0 + da / 2, half = Math.min(Math.abs(da) / 2, Math.PI);
        o.set([full ? 2 : 1, cx, cy, r,
          cx + r * Math.cos(a0), cy + r * Math.sin(a0), cx + r * Math.cos(a1), cy + r * Math.sin(a1),
          Math.cos(am), Math.sin(am), Math.sin(half), Math.cos(half)]);
        // the IQ sdArc frame has the mid direction on +y: store m as given, shader uses (cross, dot)
        let x0 = Math.min(o[4], o[6]), y0 = Math.min(o[5], o[7]), x1 = Math.max(o[4], o[6]), y1 = Math.max(o[5], o[7]);
        // cardinal extremes inside the sweep (k range covers the sweep for any start angle; full circles: -8..8)
        const kLo = full ? -8 : Math.floor(Math.min(a0, a1) / (Math.PI / 2)), kHi = full ? 8 : Math.ceil(Math.max(a0, a1) / (Math.PI / 2));
        for (let k = kLo; k <= kHi; k++) {
          const ang = (k * Math.PI) / 2;
          if (full || (ang >= Math.min(a0, a1) && ang <= Math.max(a0, a1))) {
            const px = cx + r * Math.cos(ang), py = cy + r * Math.sin(ang);
            x0 = Math.min(x0, px); y0 = Math.min(y0, py); x1 = Math.max(x1, px); y1 = Math.max(y1, py);
          }
        }
        segBox.set([x0, y0, x1, y1], i * 4);
      }
    }

    const segPack = [];
    const packProfile = (s0, n) => { // -> [texel start, line count, arc count]
      const start = segPack.length / 4;
      let nl = 0;
      for (let i = s0; i < s0 + n; i++) if (segX[i * 12] < 0.5) { segPack.push(segX[i * 12 + 1], segX[i * 12 + 2], segX[i * 12 + 4], segX[i * 12 + 5]); nl++; }
      for (let i = s0; i < s0 + n; i++) if (segX[i * 12] >= 0.5) for (let k = 0; k < 12; k++) segPack.push(segX[i * 12 + k]);
      return [start, nl, n - nl];
    };

    const profBox = (s0, n) => {
      const b = [Infinity, Infinity, -Infinity, -Infinity];
      for (let i = s0; i < s0 + n; i++) {
        b[0] = Math.min(b[0], segBox[i * 4]); b[1] = Math.min(b[1], segBox[i * 4 + 1]);
        b[2] = Math.max(b[2], segBox[i * 4 + 2]); b[3] = Math.max(b[3], segBox[i * 4 + 3]);
      }
      return b;
    };

    // shapes + prims (prims reordered per shape: unions first, then subtracts)
    const shapes = m.shapes || [];
    const primT = dataTex(Math.max(1, nPrims) * 7);
    const shapeT = dataTex(Math.max(1, shapes.length) * 5);
    let pw = 0;
    let nBricks = 0;
    this._shapeComplexity = [];
    shapes.forEach((sh, si) => {
      const o = shapeT.arr.subarray(si * 20, si * 20 + 20);
      const [mn, mx] = sh.aabb;
      let kind = sh.kind === 'grid' ? 1 : 0;
      let p0 = pw, nu = 0, ns = 0, boff = 0, h = 1, band = 4, org = [0, 0, 0], nb = [1, 1, 1];
      let complexity = 0;
      if (kind === 0) {
        const [ps, pc] = sh.prims || [0, 0];
        const order = [];
        for (let k = ps; k < ps + pc; k++) if (prims[k * 20 + 19] < 0.5) order.push(k);
        nu = order.length;
        for (let k = ps; k < ps + pc; k++) if (prims[k * 20 + 19] >= 0.5) order.push(k);
        ns = order.length - nu;
        for (const k of order) {
          const P = prims.subarray(k * 20, k * 20 + 20);
          const o2 = primT.arr.subarray(pw * 28, pw * 28 + 28);
          o2.set(P.subarray(0, 12), 0);
          o2.set([P[12], P[13], P[14], P[15], P[16], P[17], P[18], P[19]], 12);
          const type = Math.round(P[12]);
          let c = [0, 0, 0], hb = [1, 1, 1], nLines = 0;
          if (type === 1 || type === 2) {
            const b = profBox(P[13], P[14]);
            const [st, nl, na] = packProfile(P[13], P[14]);
            o2[13] = st; o2[14] = na; nLines = nl;
            complexity += P[14];
            if (type === 1) { c = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2, 0]; hb = [(b[2] - b[0]) / 2, (b[3] - b[1]) / 2, P[15]]; }
            else { const r = Math.max(Math.abs(b[0]), Math.abs(b[2])); c = [0, 0, (b[1] + b[3]) / 2]; hb = [r, r, (b[3] - b[1]) / 2]; }
          } else if (type === 3) hb = [P[15], P[16], P[17]];
          else hb = [P[15], P[15], P[16]];
          complexity += 1;
          const pad = 1e-3;
          o2.set([c[0], c[1], c[2], nLines, hb[0] + pad, hb[1] + pad, hb[2] + pad, 0], 20);
          pw++;
        }
      } else {
        const g = sh.grid;
        boff = g.bmapOffset; h = g.h; band = g.band ?? 4 * g.h; org = g.origin; nb = g.bricks;
        const cells = nb[0] * nb[1] * nb[2];
        for (let c = 0; c < cells; c++) if (bmap[(boff + c) * 2] >= 0) complexity += 2;
      }
      this._shapeComplexity[si] = complexity;
      o.set([mn[0], mn[1], mn[2], kind, mx[0], mx[1], mx[2], p0, nu, ns, boff, h, org[0], org[1], org[2], band, nb[0], nb[1], nb[2], 0]);
    });
    primT.tex.needsUpdate = true;
    shapeT.tex.needsUpdate = true;
    const segT = dataTex(segPack.length / 4);
    segT.arr.set(segPack);
    segT.tex.needsUpdate = true;

    // brick map
    const bmapT = dataTex(Math.max(1, nCells), 2);
    bmapT.arr.set(bmap);
    bmapT.tex.needsUpdate = true;
    for (let c = 0; c < nCells; c++) if (bmap[c * 2] >= 0) nBricks++;

    // atlas
    let atlasTex;
    const at = sec.atlas;
    if (at && at.bytes > 0) {
      const [W, H, D] = at.dims;
      const data = new Uint8Array(bin, at.offset, W * H * D);
      atlasTex = new THREE.Data3DTexture(data, W, H, D);
      this._atlasDims = new THREE.Vector3(W, H, D);
    } else {
      atlasTex = new THREE.Data3DTexture(new Uint8Array([128]), 1, 1, 1);
      this._atlasDims = new THREE.Vector3(1, 1, 1);
    }
    atlasTex.format = THREE.RedFormat;
    atlasTex.type = THREE.UnsignedByteType;
    atlasTex.minFilter = atlasTex.magFilter = THREE.LinearFilter;
    atlasTex.wrapS = atlasTex.wrapT = atlasTex.wrapR = THREE.ClampToEdgeWrapping;
    atlasTex.unpackAlignment = 1;
    atlasTex.generateMipmaps = false;
    atlasTex.needsUpdate = true;

    // materials
    const mats = (m.materials && m.materials.length ? m.materials : [DEFAULT_MATERIAL]);
    this.materials = mats;
    this._matIndex = new Map(mats.map((x, i) => [x.id ?? i, i]));
    const MAXM = Math.max(1, mats.length);
    this._matA = []; this._matB = []; this._matC = [];
    mats.forEach((mt) => {
      const c = hexToLinear(mt.baseColor);
      this._matA.push(new THREE.Vector4(c[0], c[1], c[2], mt.metalness ?? 0));
      this._matB.push(new THREE.Vector4(Math.max(0.03, mt.roughness ?? 0.5), mt.clearcoat ?? 0, mt.noise ?? 0, mt.transmission ?? 0));
      const nm = (mt.name || '').toLowerCase();
      const proc = /cast/.test(nm) ? 1 : /paint|trim/.test(nm) ? 2 : /machin|steel|brushed|zinc|alum/.test(nm) ? 3 : 0;
      this._matC.push(new THREE.Vector4(proc, 0, 0, 0));
    });

    // groups == links. kinematics.json (when present) overrides joints: parent link, axis origin/dir,
    // limits, home, label; and link instance membership.
    const groups = (m.groups && m.groups.length ? m.groups : [{ id: 0, name: 'frame', parent: -1, axis: { type: 'fixed' } }])
      .map((g) => ({ ...g, axis: { ...(g.axis || { type: 'fixed' }) } }));
    this.groups = groups;
    this._groupIndex = new Map(groups.map((g, i) => [g.id ?? i, i]));
    const byName = new Map(groups.map((g, i) => [g.name, i]));
    this._instGroupOverride = new Map();
    const K = this.kinematics;
    if (K && Array.isArray(K.joints)) {
      for (const j of K.joints) {
        const ci = byName.get(j.child);
        if (ci == null) continue;
        const g = groups[ci];
        const t = String(j.type || '').toLowerCase();
        const type = /prismatic|linear/.test(t) ? 'linear' : /revolute|continuous|rotary/.test(t) ? 'rotary' : 'fixed';
        const lim = j.limit || {};
        const range = lim.lower != null && lim.upper != null ? [lim.lower, lim.upper]
          : (g.axis.range || (type === 'rotary' ? [-180, 180] : [-100, 100]));
        g.axis = {
          ...g.axis, type, origin: j.origin || g.axis.origin || [0, 0, 0], dir: j.axis || g.axis.dir,
          range, home: j.home ?? g.axis.home ?? 0, label: j.label || g.axis.label || j.name,
          continuous: t === 'continuous' || (type === 'rotary' && range[1] - range[0] >= 720 - 1e-6),
        };
        g.joint = j.name;
        const pi = byName.get(j.parent);
        if (pi != null && pi !== ci) g.parent = groups[pi].id ?? pi;
      }
      for (const l of K.links || []) {
        const gi = byName.get(l.name);
        if (gi == null || !Array.isArray(l.instances)) continue;
        for (const iid of l.instances) this._instGroupOverride.set(iid, gi);
      }
    }
    // joint chain (engine/kinematics): one link per group, joint = the group's axis in the model frame
    this.chain = new KinematicChain(groups.map((g, gi) => {
      const a = g.axis;
      const pi = g.parent == null || g.parent < 0 ? -1 : this._groupIndex.get(g.parent);
      const rng = a.range || (a.type === 'rotary' ? [-180, 180] : [-100, 100]);
      return {
        name: g.name, parent: pi ?? -1,
        joint: a.type === 'fixed' ? null : { name: g.joint || g.name, type: a.type, axis: a.dir, pivot: a.origin || [0, 0, 0],
          min: rng[0], max: rng[1], home: a.home ?? 0, continuous: !!a.continuous, label: a.label || g.name },
      };
    }), { root: this.up.elements });
    this._axisValue = this.chain.values;
    this._groupXfArr = new Float32Array(groups.length * 12);
    this.axes = [];
    groups.forEach((g, gi) => {
      if (g.axis.type === 'fixed') return;
      const rng = g.axis.range || (g.axis.type === 'rotary' ? [-180, 180] : [-100, 100]);
      this.axes.push({
        name: g.joint || g.name, link: g.name, label: g.axis.label || g.name, groupId: g.id ?? gi, type: g.axis.type,
        min: rng[0], max: rng[1], home: g.axis.home ?? 0, value: g.axis.home ?? 0, unit: g.axis.type === 'rotary' ? 'deg' : 'mm',
        continuous: !!g.axis.continuous, origin: g.axis.origin, dir: g.axis.dir,
      });
    });

    // instances grouped, BVH per group over group-local boxes of the shape AABB
    const insts = m.instances || [];
    const perGroup = groups.map(() => []);
    insts.forEach((inst, ii) => {
      if (this._hidden.has(inst.id ?? ii)) return;
      const gi = this._instGroupOverride.get(inst.id ?? ii) ?? this._groupIndex.get(inst.group) ?? 0;
      const xf = mat4From34(inst.xf);
      const sh = shapes[inst.shape];
      if (!sh) return;
      const pad = sh.kind === 'grid' ? sh.grid.h : 1e-3;
      const box = xfBox(xf, sh.aabb[0].map((v) => v - pad), sh.aabb[1].map((v) => v + pad));
      perGroup[gi].push({ ii, xf, box: { min: box.min.toArray(), max: box.max.toArray() } });
    });
    const allNodes = [];
    const instOrder = [];
    this._groupRoot = groups.map(() => -1);
    perGroup.forEach((list, gi) => {
      if (!list.length) return;
      const { nodes, order } = buildBVH(list.map((x) => x.box), allNodes.length, instOrder.length);
      const depth = bvhDepth(nodes, allNodes.length);
      // the shader's traversal stack holds 24 entries: deeper trees could drop subtrees (missing parts)
      if (depth > 22) console.warn(`stepsdf: link ${groups[gi].name} BVH depth ${depth} > 22; traversal may skip parts`);
      this._groupRoot[gi] = allNodes.length;
      for (const nd of nodes) allNodes.push(nd);
      for (const k of order) instOrder.push({ ...list[k], gi });
    });
    const nodeT = dataTex(Math.max(1, allNodes.length) * 2);
    allNodes.forEach((nd, i) => nodeT.arr.set(nd, i * 8));
    nodeT.tex.needsUpdate = true;
    const instT = dataTex(Math.max(1, instOrder.length) * 4);
    instOrder.forEach((it, k) => {
      const inst = insts[it.ii];
      const inv = it.xf.clone().invert();
      const mi = this._matIndex.get(inst.material) ?? 0;
      const glass = (mats[mi].transmission ?? 0) > 0.05 ? 1 : 0;
      instT.arr.set([...rows34(inv), inst.shape, mi, it.ii, glass], k * 16);
    });
    instT.tex.needsUpdate = true;
    this._instOrder = instOrder;
    this._perGroup = perGroup;

    this.textures = { inst: instT.tex, shape: shapeT.tex, prim: primT.tex, seg: segT.tex, bmap: bmapT.tex, node: nodeT.tex, atlas: atlasTex };
    this._counts = { MAXG: Math.max(1, groups.length), MAXM };
    this.stats = {
      frameMs: 0, scale: 1, samples: 0, instances: insts.length, shapes: shapes.length, prims: nPrims, segs: nSegs,
      bricks: nBricks, groups: groups.length, nodes: allNodes.length,
    };

    this._updateGroups();
    this.bounds = this._computeBounds();
  }

  // forward kinematics (engine/kinematics): world <- link per group, packed link <- world 3x4 rows into
  // one Float32Array that is the uGroupXf uniform (uploaded by three only when its contents change).
  _updateGroups() {
    const c = this.chain;
    c.update();
    this._groupWorld = this.groups.map((_, i) => new THREE.Matrix4().fromArray(c.world(i)));
    c.packInverse3x4(this._groupXfArr);
    this._groupXf = this._groupXfArr;
    if (this._march) this._march.uniforms.uGroupXf.value = this._groupXf;
  }

  _instanceWorldBox(it) {
    const sh = this.manifest.shapes[this.manifest.instances[it.ii].shape];
    const W = this._groupWorld[it.gi].clone().multiply(it.xf);
    return xfBox(W, sh.aabb[0], sh.aabb[1]);
  }

  _computeBounds() {
    const box = new THREE.Box3();
    for (const it of this._instOrder) box.union(this._instanceWorldBox(it));
    if (box.isEmpty()) box.set(new THREE.Vector3(-100, -100, -100), new THREE.Vector3(100, 100, 100));
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    return { min: box.min.clone(), max: box.max.clone(), center, size, radius: size.length() / 2 };
  }

  // ------------------------------------------------------------------ GPU
  attach(renderer, camera) {
    this.renderer = renderer;
    this.camera = camera;
    this._quad = new THREE.Mesh(new THREE.BufferGeometry(), null);
    this._quad.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this._quad.frustumCulled = false;
    this._orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this._passScene = new THREE.Scene();
    this._passScene.add(this._quad);
    this._present = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: fullscreenVertex, fragmentShader: presentFragment,
      uniforms: { uAccum: { value: null }, uScaleUv: { value: new THREE.Vector2(1, 1) }, uExposure: { value: this.exposure }, uGrain: { value: this.grain } },
      depthTest: false, depthWrite: false,
    });
    this._pickRT = new THREE.WebGLRenderTarget(1, 1, { type: THREE.FloatType, format: THREE.RGBAFormat, depthBuffer: false });
    this._compile();
  }

  _compile() {
    const q = QUALITY[this._quality];
    const t = this.textures;
    const b = this.bounds;
    if (this._march) this._march.dispose();
    this._march = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: fullscreenVertex,
      fragmentShader: marchFragment({ ...this._counts, ...q, ...(this.defineOverrides || {}) }),
      uniforms: {
        uInst: { value: t.inst }, uShape: { value: t.shape }, uPrim: { value: t.prim }, uSeg: { value: t.seg },
        uBmap: { value: t.bmap }, uNode: { value: t.node }, uAtlas: { value: t.atlas }, uAtlasDims: { value: this._atlasDims },
        uPrev: { value: null },
        uGroupXf: { value: this._groupXf }, uGroupRoot: { value: this._groupRoot }, uGroupCount: { value: this.groups.length },
        uMatA: { value: this._matA }, uMatB: { value: this._matB }, uMatC: { value: this._matC },
        uRes: { value: new THREE.Vector2(1, 1) }, uJitter: { value: new THREE.Vector2() }, uFrame: { value: 0 }, uBlend: { value: 1 },
        uCamPos: { value: new THREE.Vector3() }, uCamWorld: { value: new THREE.Matrix4() }, uProjInv: { value: new THREE.Matrix4() },
        uPixAng: { value: 0.001 }, uGroundY: { value: (typeof this.manifest.floorZ === 'number' ? this.manifest.floorZ : b.min.y) - 0.01 }, uCenter: { value: b.center }, uRadius: { value: b.radius },
        uSunDir: { value: new THREE.Vector3(-0.62, 0.78, -0.38).normalize() }, uSunCol: { value: new THREE.Vector3(3.1, 2.95, 2.75) },
        uAoScale: { value: Math.max(2, b.radius * 0.08) }, uShadowK: { value: 24 },
        uMode: { value: 0 }, uPickNdc: { value: new THREE.Vector2() }, uDebug: { value: this.debugView | 0 },
      },
      depthTest: false, depthWrite: false,
    });
    this._dirty = true;
  }

  _ensureTargets(W, H) {
    if (this._rt && this._rt[0].width === W && this._rt[0].height === H) return;
    if (this._rt) this._rt.forEach((r) => r.dispose());
    const mk = () => new THREE.WebGLRenderTarget(W, H, {
      type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false,
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    });
    this._rt = [mk(), mk()];
    this._ping = 0;
    this._samples = 0; // restart accumulation (no forced low-res 'moving' frame)
  }

  _cameraChanged() {
    const c = this.camera;
    c.updateMatrixWorld();
    const a = c.matrixWorld.elements, p = c.projectionMatrix.elements;
    let changed = false;
    for (let i = 0; i < 16; i++) {
      if (Math.abs(this._lastCam[i] - a[i]) > 1e-6 * (1 + Math.abs(a[i]))) changed = true;
      if (Math.abs(this._lastCam[16 + i] - p[i]) > 1e-7 * (1 + Math.abs(p[i]))) changed = true;
      this._lastCam[i] = a[i]; this._lastCam[16 + i] = p[i];
    }
    return changed;
  }

  _setCamUniforms(u, w, h) {
    const c = this.camera;
    u.uCamPos.value.setFromMatrixPosition(c.matrixWorld);
    u.uCamWorld.value.copy(c.matrixWorld);
    u.uProjInv.value.copy(c.projectionMatrixInverse);
    const fov = THREE.MathUtils.degToRad(c.fov ?? 30) / (c.zoom || 1);
    u.uRes.value.set(w, h);
    u.uPixAng.value = (2 * Math.tan(fov / 2)) / h;
  }

  render() {
    if (!this.renderer || !this._march) return null;
    const r = this.renderer;
    const now = performance.now();
    const dt = this._lastT ? now - this._lastT : 16;
    this._lastT = now;
    const size = r.getDrawingBufferSize(new THREE.Vector2());
    const W = Math.max(1, Math.floor(size.x)), H = Math.max(1, Math.floor(size.y));
    this._ensureTargets(W, H);
    const camMoved = this._cameraChanged();
    const moving = camMoved || this._dirty;
    this._dirty = false;
    if (moving) {
      this._frameMs = this._frameMs * 0.7 + Math.min(dt, 500) * 0.3;
      if (this._adaptive && this._wasMoving) {
        const target = 33;
        const f = Math.sqrt(target / Math.max(this._frameMs, 1));
        this._scale = THREE.MathUtils.clamp(this._scale * THREE.MathUtils.clamp(f, 0.85, 1.12), 0.25, 1);
      }
      this._samples = 0;
      this._movingFrame = true;
    } else if (this._movingFrame) {
      // came to rest: restart accumulation at full resolution
      this._samples = 0;
      this._movingFrame = false;
    }
    this._wasMoving = moving;
    const scale = moving && this._adaptive ? this._scale : 1;
    const w = Math.max(1, Math.round(W * scale)), h = Math.max(1, Math.round(H * scale));
    const u = this._march.uniforms;
    const maxS = this._maxSamplesUser ?? this._maxSamples;
    if (moving || this._samples < maxS) {
      this._setCamUniforms(u, w, h);
      const n = moving ? 0 : this._samples;
      if (n === 0 && !moving) u.uJitter.value.set(0, 0);
      else if (n > 0) u.uJitter.value.set(halton(n + 1, 2) - 0.5, halton(n + 1, 3) - 0.5);
      else u.uJitter.value.set(0, 0);
      u.uFrame.value = n;
      u.uBlend.value = 1 / (n + 1);
      u.uMode.value = 0;
      u.uDebug.value = this.debugView | 0;
      const src = this._rt[this._ping], dst = this._rt[1 - this._ping];
      u.uPrev.value = src.texture;
      dst.viewport.set(0, 0, w, h);
      dst.scissorTest = true;
      this._quad.material = this._march;
      // tiled draws keep every GPU submission short (no watchdog resets on slow GPUs / SwiftShader)
      const tile = this.tilePx || (moving ? 4096 : 512);
      const gl = r.getContext();
      for (let ty = 0; ty < h; ty += tile) {
        for (let tx = 0; tx < w; tx += tile) {
          dst.scissor.set(tx, ty, Math.min(tile, w - tx), Math.min(tile, h - ty));
          r.setRenderTarget(dst);
          r.render(this._passScene, this._orthoCam);
          if (tile < w || tile < h) gl.flush();
        }
      }
      this._ping = 1 - this._ping;
      this._samples = moving ? 1 : n + 1;
      this._curScale = [w / W, h / H];
    }
    // present
    const pu = this._present.uniforms;
    pu.uAccum.value = this._rt[this._ping].texture;
    pu.uScaleUv.value.set(this._curScale[0], this._curScale[1]);
    pu.uExposure.value = this.exposure;
    pu.uGrain.value = this.grain;
    this._quad.material = this._present;
    r.setRenderTarget(null);
    r.render(this._passScene, this._orthoCam);
    const out = { samples: this._samples, maxSamples: maxS, scale: this._curScale[0], converged: this._samples >= maxS, frameMs: this._frameMs };
    Object.assign(this.stats, { frameMs: this._frameMs, scale: out.scale, samples: this._samples });
    return out;
  }

  pick(ndcX, ndcY) {
    if (!this.renderer) return null;
    const r = this.renderer;
    const size = r.getDrawingBufferSize(new THREE.Vector2());
    const u = this._march.uniforms;
    this._setCamUniforms(u, size.x, size.y);
    u.uMode.value = 1;
    u.uPickNdc.value.set(ndcX, ndcY);
    u.uJitter.value.set(0, 0);
    this._quad.material = this._march;
    const prevTarget = r.getRenderTarget();
    r.setRenderTarget(this._pickRT);
    r.render(this._passScene, this._orthoCam);
    const px = new Float32Array(4);
    r.readRenderTargetPixels(this._pickRT, 0, 0, 1, 1, px);
    r.setRenderTarget(prevTarget);
    u.uMode.value = 0;
    const id = Math.round(px[0]) - 1;
    if (id < 0) return null;
    const inst = this.manifest.instances[id];
    const sh = this.manifest.shapes[inst.shape];
    const mi = this._matIndex.get(inst.material) ?? 0;
    const lb = inst.aabbLocal || null;
    const box = lb ? { min: lb[0], max: lb[1] } : { min: sh.aabb[0], max: sh.aabb[1] };
    const dims = [0, 1, 2].map((k) => +(box.max[k] - box.min[k]).toFixed(2));
    // world point
    const cam = this.camera;
    const ro = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
    const rd = new THREE.Vector3(ndcX, ndcY, 0.5).unproject(cam).sub(ro).normalize();
    const g = this.groups[this._instGroupOverride.get(inst.id ?? id) ?? this._groupIndex.get(inst.group) ?? 0]; // kinematics.json link wins (as in _build)
    return {
      instanceId: id, name: inst.name, path: inst.path, groupName: g?.name, shapeId: inst.shape,
      shapeKind: sh.kind === 'grid' ? 'grid' : 'exact', material: { ...this.materials[mi] }, dims,
      point: ro.addScaledVector(rd, px[1]), distance: px[1],
    };
  }

  /**
   * Validation helper: evaluate the GPU shape SDF at shape-local points.
   * @param {Float32Array|number[]} pts  xyz triples (shape-local, mm)
   * @param {Int32Array|number[]} shapeIds one shape id per point
   * @returns {Float32Array} signed distances
   */
  probe(pts, shapeIds) {
    const r = this.renderer;
    const n = shapeIds.length;
    const W = 256, H = Math.max(1, Math.ceil(n / W));
    const data = new Float32Array(W * H * 4);
    for (let i = 0; i < n; i++) data.set([pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2], shapeIds[i]], i * 4);
    const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat, THREE.FloatType);
    tex.needsUpdate = true;
    const rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType, format: THREE.RGBAFormat, depthBuffer: false });
    if (!this._probeMat) {
      const q = QUALITY[this._quality];
      this._probeMat = this._march.clone();
      this._probeMat.fragmentShader = marchFragment({ ...this._counts, ...q, PROBE: 1 });
      this._probeMat.uniforms = this._march.uniforms;
    }
    const u = this._march.uniforms;
    const prev = u.uPrev.value;
    u.uPrev.value = tex;
    this._quad.material = this._probeMat;
    r.setRenderTarget(rt);
    r.render(this._passScene, this._orthoCam);
    const out = new Float32Array(W * H * 4);
    r.readRenderTargetPixels(rt, 0, 0, W, H, out);
    r.setRenderTarget(null);
    u.uPrev.value = prev;
    tex.dispose(); rt.dispose();
    const d = new Float32Array(n);
    for (let i = 0; i < n; i++) d[i] = out[i * 4];
    return d;
  }

  // ------------------------------------------------------------------ API
  _gi(nameOrId) {
    if (typeof nameOrId === 'number') return this._groupIndex.get(nameOrId) ?? -1;
    return this.groups.findIndex((g) => g.name === nameOrId);
  }
  _axisFor(nameOrId) {
    if (typeof nameOrId === 'number') return this.axes.find((a) => a.groupId === nameOrId);
    return this.axes.find((a) => a.name === nameOrId) || this.axes.find((a) => a.link === nameOrId || a.label === nameOrId);
  }
  /** Joint value (mm | deg). Limits enforced: clamped, continuous joints wrap into [min, max). */
  setAxis(nameOrId, value) {
    const ax = this._axisFor(nameOrId);
    if (!ax || !Number.isFinite(+value)) return;
    const gi = this._groupIndex.get(ax.groupId);
    const prev = this._axisValue[gi];
    const v = this.chain.set(gi, +value); // limits: engine/kinematics KinematicChain.limit
    if (v === prev) return;
    ax.value = v;
    this._updateGroups();
    this._dirty = true;
  }
  setAxes(values) { for (const [k, v] of Object.entries(values || {})) this.setAxis(k, v); }
  getAxis(nameOrId) { const ax = this._axisFor(nameOrId); return ax ? this._axisValue[this._groupIndex.get(ax.groupId)] : NaN; }
  /** Auto demo for this model (see demo.js): {name, duration, at(t) -> {joint: value}} */
  demo() { return makeDemo(this.manifest.model || '', this.axes); }
  // ---- engine integration (world/timeline): per-link transforms ---------------------------
  // Each link (= kinematics.json link / URDF link) is one rigid SDF body. The shader takes one
  // transform per link (uGroupXf: link <- world, 3x4 rows); every instance of that link is evaluated
  // with the query point mapped into the link frame. World <- link = root * joint chain.
  /** world <- link 4x4 (viewer world, Y-up, mm) for every link, keyed by link name. */
  linkTransforms() { return Object.fromEntries(this.groups.map((g, i) => [g.name, this._groupWorld[i].clone()])); }
  /** Place the whole machine in a host scene (locomotion / world layout): world <- model-root matrix (Y-up, mm). */
  setRootTransform(m) { this._upBase = this._upBase || this.up.clone(); this.up = m.clone().multiply(this._upBase); this.chain.setRoot(this.up.elements); this._updateGroups(); this.bounds = this._computeBounds(); this._dirty = true; }
  /** per-part world AABBs (current pose) for a host scene bounds tree / culling: [{instance, link, min, max}] */
  partBounds() {
    return this._instOrder.map((it) => {
      const b = this._instanceWorldBox(it);
      return { instance: it.ii, link: this.groups[it.gi].name, min: b.min.toArray(), max: b.max.toArray() };
    });
  }
  /** Deterministic timeline: joint values at time t (s) from the model's demo or a supplied clip {at(t)}. */
  poseAt(t, clip = null) { return (clip || this.demo()).at(t); }
  /** Apply poseAt(t) — same t always gives the same frame (no wall-clock state). */
  setTime(t, clip = null) { this.setAxes(this.poseAt(t, clip)); }
  setQuality(q) {
    if (!QUALITY[q] || q === this._quality) return;
    this._quality = q;
    this._maxSamples = QUALITY[q].maxSamples;
    if (this._march) this._compile();
  }
  get quality() { return this._quality; }
  setAdaptive(on) { this._adaptive = !!on; this._dirty = true; }
  setMaxSamples(n) { this._maxSamplesUser = Math.max(1, n | 0); }
  resetAccumulation() {
    this._samples = 0;
    if (this.camera) this._cameraChanged(); // snapshot camera: next render() is a clean full-res sample
    this._dirty = false;
    this._movingFrame = false;
  }

  viewPreset(name, aspect = 1.6, fovDeg = 30) {
    const b = this.bounds;
    let target = b.center.clone();
    let radius = b.radius;
    let dir;
    const up = new THREE.Vector3(0, 1, 0);
    switch (name) {
      case 'iso-rear-right': dir = new THREE.Vector3(1, 0.72, -1.1); break;
      case 'front': dir = new THREE.Vector3(0, 0.1, 1); break;
      case 'side': dir = new THREE.Vector3(1, 0.1, 0); break;
      case 'top': dir = new THREE.Vector3(0, 1, 0.02); break;
      case 'detail': {
        let best = -1, bi = null;
        for (const it of this._instOrder) {
          const inst = this.manifest.instances[it.ii];
          const c = this._shapeComplexity[inst.shape] || 0;
          if (c > best) { best = c; bi = it; }
        }
        if (bi) {
          const box = this._instanceWorldBox(bi);
          target = box.getCenter(new THREE.Vector3());
          radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, b.radius * 0.1) * 1.15;
        }
        dir = new THREE.Vector3(-1, 0.8, 1.2);
        break;
      }
      default: dir = new THREE.Vector3(-1, 0.72, 1.1);
    }
    dir.normalize();
    const vf = THREE.MathUtils.degToRad(fovDeg);
    const hf = 2 * Math.atan(Math.tan(vf / 2) * aspect);
    const dist = (radius / Math.sin(Math.min(vf, hf) / 2)) * 0.92;
    return { position: target.clone().addScaledVector(dir, dist), target, up, fov: fovDeg };
  }

  dispose() {
    Object.values(this.textures || {}).forEach((t) => t.dispose());
    if (this._rt) this._rt.forEach((r) => r.dispose());
    this._pickRT?.dispose();
    this._march?.dispose();
    this._present?.dispose();
    this._quad?.geometry.dispose();
  }
}

export default StepSdfScene;
