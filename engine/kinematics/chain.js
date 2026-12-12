// Kinematic chain: a tree of links, each attached to its parent by at most one joint.
// Forward kinematics gives one world <- link 4x4 per link (column-major Float64Array(16)).
//
//   world(link) = world(parent) * origin * T(pivot) * motion(value) * T(-pivot)
//     origin: fixed parent -> joint frame (URDF <origin>), identity when absent
//     pivot:  rotation centre in the joint frame (JSON mirror convention: joints given in the model
//             frame with an absolute pivot; URDF joints use pivot 0)
//     motion: linear -> translate(axis * value), rotary -> rotate(axis, value)
//   world(root) = root * (root link's own joint, if any)
//
// Values are in the chain's units (mm / deg for the JSON mirror; URDF is converted on load).
// Limits: non-continuous joints clamp to [min, max]; continuous joints wrap into [min, max).
// Matrices are recomputed only when a joint or the root changes (`version` increments then), so
// callers upload per-link data (uniforms / texture / UBO) only when `version` moved.
import * as M4 from './mat4.js';

const normType = (t) => {
  t = String(t || '').toLowerCase();
  return /prismatic|linear/.test(t) ? 'linear' : /revolute|continuous|rotary/.test(t) ? 'rotary' : 'fixed';
};

export class KinematicChain {
  /**
   * @param {{name:string, parent:number, joint?:object|null}[]} links  parent = link index or -1
   *   joint: {name, type:'fixed'|'linear'|'rotary', axis:[3], pivot?:[3], origin?:Float64Array(16),
   *           min, max, home, continuous, label, unit}
   * @param {{root?:ArrayLike<number>, angleUnit?:'deg'|'rad'}} opts
   */
  constructor(links, opts = {}) {
    this.links = links.map((l) => ({ ...l, joint: l.joint ? { ...l.joint } : null }));
    this.angleScale = opts.angleUnit === 'rad' ? 1 : M4.DEG2RAD;
    this.root = M4.identity();
    if (opts.root) this.root.set(opts.root);
    const n = this.links.length;
    this.values = new Float64Array(n);
    this._world = Array.from({ length: n }, () => M4.identity());
    this._tmp = [new Float64Array(16), new Float64Array(16), new Float64Array(16)];
    this.byName = new Map();
    this.links.forEach((l, i) => {
      const j = l.joint;
      if (j) {
        j.type = normType(j.type);
        if (j.type !== 'fixed') {
          if (j.min == null || j.max == null) [j.min, j.max] = j.type === 'rotary' ? [-180, 180] : [-100, 100];
          j.home = j.home ?? 0;
          j.continuous = !!j.continuous;
          this.values[i] = j.home;
        }
      }
      this.byName.set(l.name, i);
    });
    this.version = 0;
    this._dirty = true;
    this.update();
  }

  /** movable joints in link order: {index, name, link, label, type, min, max, home, continuous, unit, axis, pivot} */
  get joints() {
    const out = [];
    this.links.forEach((l, i) => {
      const j = l.joint;
      if (!j || j.type === 'fixed') return;
      out.push({ index: i, name: j.name || l.name, link: l.name, label: j.label || j.name || l.name, type: j.type,
        min: j.min, max: j.max, home: j.home, continuous: j.continuous, unit: j.unit || (j.type === 'rotary' ? 'deg' : 'mm'),
        axis: j.axis, pivot: j.pivot, value: this.values[i] });
    });
    return out;
  }

  /** link index for a joint name, link name, joint label or link index; -1 if unknown or not movable */
  jointIndex(key) {
    if (typeof key === 'number') { const j = this.links[key]?.joint; return j && j.type !== 'fixed' ? key : -1; }
    let lab = -1;
    for (let i = 0; i < this.links.length; i++) {
      const l = this.links[i], j = l.joint;
      if (!j || j.type === 'fixed') continue;
      if ((j.name || l.name) === key) return i;
      if (lab < 0 && (l.name === key || j.label === key)) lab = i;
    }
    return lab;
  }

  /** limit-enforced value for link index i */
  limit(i, v) {
    const j = this.links[i].joint;
    if (j.continuous) { const span = j.max - j.min; return j.min + ((((v - j.min) % span) + span) % span); }
    return Math.min(j.max, Math.max(j.min, v));
  }

  /** set a joint (mm | deg); returns the applied value (NaN if unknown) */
  set(key, value) {
    const i = this.jointIndex(key);
    if (i < 0 || !Number.isFinite(+value)) return NaN;
    const v = this.limit(i, +value);
    if (v !== this.values[i]) { this.values[i] = v; this._dirty = true; }
    return v;
  }
  setMany(values) { for (const [k, v] of Object.entries(values || {})) this.set(k, v); }
  get(key) { const i = this.jointIndex(key); return i < 0 ? NaN : this.values[i]; }
  home() { this.links.forEach((l, i) => { if (l.joint && l.joint.type !== 'fixed') this.set(i, l.joint.home); }); }

  setRoot(m) { this.root.set(m); this._dirty = true; }
  get dirty() { return this._dirty; }
  markDirty() { this._dirty = true; }

  /** joint motion matrix of link i at its current value (identity for fixed / no joint) */
  motion(i, out = new Float64Array(16)) {
    const j = this.links[i].joint;
    const v = this.values[i];
    if (!j || j.type === 'fixed') return M4.identity(out);
    if (j.type === 'linear') {
      const d = M4.normalize3(j.axis || [1, 0, 0]);
      return M4.translation(d[0] * v, d[1] * v, d[2] * v, out);
    }
    const d = M4.normalize3(j.axis || [0, 0, 1]);
    const o = j.pivot || [0, 0, 0];
    const [a, b] = this._tmp;
    M4.translation(o[0], o[1], o[2], out);
    M4.multiply(out, M4.rotationAxis(d[0], d[1], d[2], v * this.angleScale, a), out);
    return M4.multiply(out, M4.translation(-o[0], -o[1], -o[2], b), out);
  }

  /** recompute world matrices if anything changed; returns true when they changed */
  update() {
    if (!this._dirty) return false;
    const n = this.links.length;
    const done = new Uint8Array(n);
    const m = this._tmp[2];
    const resolve = (i, depth) => {
      if (done[i]) return this._world[i];
      const l = this.links[i];
      const p = l.parent;
      const parent = p != null && p >= 0 && p !== i && depth < 64 ? resolve(p, depth + 1) : this.root;
      const w = this._world[i];
      w.set(parent);
      if (l.joint && l.joint.origin) M4.multiply(w, l.joint.origin, w);
      M4.multiply(w, this.motion(i, m), w);
      done[i] = 1;
      return w;
    };
    for (let i = 0; i < n; i++) resolve(i, 0);
    this._dirty = false;
    this.version++;
    return true;
  }

  /** world <- link (Float64Array(16), column-major; do not mutate) */
  world(i) { this.update(); return this._world[typeof i === 'number' ? i : this.byName.get(i)]; }

  /**
   * Pack link <- world (inverse) 3x4 rows for every link: 12 floats per link (3 vec4 / 3 RGBA texels),
   * the layout the SDF shaders use to map a world point into a link frame.
   */
  packInverse3x4(out = new Float32Array(this.links.length * 12)) {
    this.update();
    const inv = new Float64Array(16);
    for (let i = 0; i < this.links.length; i++) M4.rows34(M4.invert(this._world[i], inv), out, i * 12);
    return out;
  }
}

/**
 * Chain from the stepsdf kinematics JSON mirror ("stepsdf-kinematics/1": mm, deg, joint origin =
 * pivot in the model frame, axis in the model frame). Link order = `links` order.
 */
export function chainFromJSON(k, opts = {}) {
  const links = (k.links || []).map((l) => ({ name: l.name, parent: -1, joint: null, instances: l.instances || [] }));
  const idx = new Map(links.map((l, i) => [l.name, i]));
  for (const l of k.links || []) if (l.parent != null && idx.has(l.parent)) links[idx.get(l.name)].parent = idx.get(l.parent);
  for (const j of k.joints || []) {
    const ci = idx.get(j.child);
    if (ci == null) continue;
    const t = String(j.type || '').toLowerCase();
    const type = normType(t);
    const lim = j.limit || {};
    const range = lim.lower != null && lim.upper != null ? [lim.lower, lim.upper] : type === 'rotary' ? [-180, 180] : [-100, 100];
    links[ci].joint = { name: j.name, type, axis: j.axis, pivot: j.origin || [0, 0, 0], min: range[0], max: range[1],
      home: j.home ?? 0, label: j.label || j.name, continuous: t === 'continuous' || (type === 'rotary' && range[1] - range[0] >= 720 - 1e-6) };
    if (idx.has(j.parent) && idx.get(j.parent) !== ci) links[ci].parent = idx.get(j.parent);
  }
  return new KinematicChain(links, opts);
}
