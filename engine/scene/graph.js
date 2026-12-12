// engine/scene graph: nodes with rigid transforms + uniform scale (keeps every SDF exact), per-node local bounds, world
// bounds, a bounds tree over the bounded nodes (scene/bvh.js) and packed per-object arrays for the GPU (scene/layout.js).
//
// API
//   import { createSceneGraph } from '../scene/graph.js';
//   const g = createSceneGraph();
//   g.add({ id: 'arm', parent?: 'base', pos, quat, scale, bound?: { center, radius } | { min, max }, static?, visible? })
//   g.set(id, { pos?, quat?, scale?, bound?, visible? })   marks the node and its subtree dirty
//   g.update() -> { moved: [ids], tree: { lo, hi } }       world transforms + world bounds of dirty nodes, BVH refit
//       (rebuilt instead when refits degraded it; an add/remove also rebuilds). Static nodes never move after add.
//   g.get(id) -> node: { id, parent, pos, quat, scale, bound, visible, world: { pos, quat, scale }, worldBox: { min, max },
//       worldSphere: { center, radius }, index }
//   g.items -> bounded nodes in tree item order (index = item id in the BVH and in the packed arrays)
//   g.tree -> createBvh result (data, nodeCount, raycast, pointDistance)
//   g.pack(layout?) -> per item: posScale (pos, scale), quat, sphere (center, radius) as Float32Arrays of vec4 (the
//       createWorld layout), only rewritten for moved items; returns { arrays, dirty: { name: { lo, hi } } }
// World transform: p_world = parent.pos + rotate(parent.quat, parent.scale * p_parentLocal); local -> world composes.
// A hidden node (visible false) or one with a hidden ancestor gets an empty worldBox (min > max), radius 0, and a
// zero-size box at its origin in the tree.
import { normalize, multiply, rotate, identity } from './quat.js';
import { createBvh } from './bvh.js';

const v3 = (v, d) => (v && v.length >= 3 ? [+v[0], +v[1], +v[2]] : d.slice());
const EMPTY = () => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] });

function localBox(bound) {
  if (!bound) return null;
  if (bound.min || bound.lo) return { min: v3(bound.min || bound.lo, [0, 0, 0]), max: v3(bound.max || bound.hi, [0, 0, 0]) };
  const c = v3(bound.center, [0, 0, 0]), r = +bound.radius || 0;
  return { min: c.map((x) => x - r), max: c.map((x) => x + r), sphere: { center: c, radius: r } };
}

export function createSceneGraph() {
  const nodes = new Map();
  let order = [];            // topological order (parents first)
  let items = [];            // bounded nodes (BVH items)
  let tree = null, structure = true;
  const dirtySet = new Set();

  function markSubtree(n) { dirtySet.add(n); for (const c of n.children) markSubtree(c); }
  function relink() {
    order = []; const visit = (n) => { order.push(n); n.children.forEach(visit); };
    for (const n of nodes.values()) if (!n.parentNode) visit(n);
    items = order.filter((n) => n.box);
    items.forEach((n, i) => { n.index = i; });
  }
  function add({ id, parent = null, pos, quat, scale = 1, bound = null, static: isStatic = false, visible = true }) {
    if (!id || nodes.has(id)) throw new Error(`scene graph: missing or duplicate id "${id}"`);
    const parentNode = parent == null ? null : nodes.get(parent);
    if (parent != null && !parentNode) throw new Error(`scene graph: unknown parent "${parent}"`);
    if (!(+scale > 0)) throw new Error(`scene graph: ${id}: scale must be > 0`);
    const n = { id, parent, parentNode, children: [], pos: v3(pos, [0, 0, 0]), quat: quat ? normalize(quat) : identity(), scale: +scale,
      box: localBox(bound), static: !!isStatic, visible: !!visible, world: null, worldBox: EMPTY(), worldSphere: { center: [0, 0, 0], radius: 0 }, index: -1 };
    if (parentNode) parentNode.children.push(n);
    nodes.set(id, n); markSubtree(n); structure = true;
    return g;
  }
  function remove(id) {
    const n = nodes.get(id); if (!n) return g;
    for (const c of [...n.children]) remove(c.id);
    if (n.parentNode) n.parentNode.children = n.parentNode.children.filter((c) => c !== n);
    nodes.delete(id); dirtySet.delete(n); structure = true;
    return g;
  }
  function node(id) { const n = nodes.get(id); if (!n) throw new Error(`scene graph: unknown node "${id}"`); return n; }
  function set(id, { pos, quat, scale, bound, visible } = {}) {
    const n = node(id);
    if (n.static && n.world) throw new Error(`scene graph: ${id} is static`);
    if (pos) n.pos = v3(pos, n.pos);
    if (quat) n.quat = normalize(quat);
    if (scale != null) { if (!(+scale > 0)) throw new Error(`scene graph: ${id}: scale must be > 0`); n.scale = +scale; }
    if (bound !== undefined) { const had = !!n.box; n.box = localBox(bound); if (had !== !!n.box) structure = true; }
    if (visible != null) n.visible = !!visible;
    markSubtree(n);
    return g;
  }
  function computeWorld(n) {
    const p = n.parentNode?.world;
    n.shown = n.visible && (n.parentNode ? n.parentNode.shown : true);
    n.world = p ? { pos: rotate(p.quat, n.pos.map((x) => x * p.scale)).map((x, k) => x + p.pos[k]),
      quat: normalize(multiply(p.quat, n.quat)), scale: p.scale * n.scale } : { pos: n.pos.slice(), quat: n.quat.slice(), scale: n.scale };
    if (!n.box) return;
    if (!n.shown) { n.worldBox = EMPTY(); n.worldSphere = { center: n.world.pos.slice(), radius: 0 }; return; }
    // world AABB of the rotated, scaled local box: centre transformed, half extents through |R|
    const { pos, quat, scale } = n.world;
    const c = n.box.min.map((a, k) => 0.5 * (a + n.box.max[k])), e = n.box.min.map((a, k) => 0.5 * (n.box.max[k] - a) * scale);
    const wc = rotate(quat, c.map((x) => x * scale)).map((x, k) => x + pos[k]);
    const ax = rotate(quat, [1, 0, 0]), ay = rotate(quat, [0, 1, 0]), az = rotate(quat, [0, 0, 1]);
    const we = [0, 1, 2].map((k) => Math.abs(ax[k]) * e[0] + Math.abs(ay[k]) * e[1] + Math.abs(az[k]) * e[2]);
    n.worldBox = { min: wc.map((x, k) => x - we[k]), max: wc.map((x, k) => x + we[k]) };
    n.worldSphere = n.box.sphere
      ? { center: rotate(quat, n.box.sphere.center.map((x) => x * scale)).map((x, k) => x + pos[k]), radius: n.box.sphere.radius * scale }
      : { center: wc, radius: Math.hypot(...e) };
  }
  let movedSinceUpload = new Set();
  let packed = null;
  function update() {
    if (structure) relink();
    const moved = [];
    for (const n of order) if (dirtySet.has(n)) { computeWorld(n); if (n.box) { moved.push(n.id); movedSinceUpload.add(n); } }
    dirtySet.clear();
    let range = { lo: 0, hi: 0 };
    // hidden items: a zero-size box at their origin (keeps the tree tight; a still-valid lower bound for point queries;
    // the packed sphere radius 0 tells the shader the item is off)
    const boxes = items.map((n) => (n.shown ? n.worldBox : { min: n.world.pos.slice(), max: n.world.pos.slice() }));
    if (structure || !tree) { tree = createBvh(boxes); range = { lo: 0, hi: tree.nodeCount }; structure = false; packed = null; }
    else if (moved.length) {
      range = tree.refit(boxes);
      if (tree.needsRebuild()) range = tree.rebuild(boxes);
    }
    return { moved, tree: range };
  }
  // packed per-item arrays (createWorld layout); dirty ranges in vec4 units per array
  function pack() {
    const N = items.length, dirty = {};
    if (!packed || packed.n !== N) {
      packed = { n: N, posScale: new Float32Array(N * 4), quat: new Float32Array(N * 4), sphere: new Float32Array(N * 4) };
      movedSinceUpload = new Set(items);
    }
    let lo = N, hi = 0;
    for (const n of movedSinceUpload) {
      if (n.index < 0 || items[n.index] !== n) continue;
      const i = n.index;
      packed.posScale.set([...n.world.pos, n.world.scale], i * 4); packed.quat.set(n.world.quat, i * 4);
      packed.sphere.set([...n.worldSphere.center, n.shown ? n.worldSphere.radius : 0], i * 4);
      lo = Math.min(lo, i); hi = Math.max(hi, i + 1);
    }
    movedSinceUpload.clear();
    for (const k of ['posScale', 'quat', 'sphere']) dirty[k] = hi > lo ? { lo, hi } : { lo: 0, hi: 0 };
    return { arrays: { posScale: packed.posScale, quat: packed.quat, sphere: packed.sphere }, dirty };
  }
  const g = {
    add, remove, set, update, pack,
    get: (id) => node(id),
    has: (id) => nodes.has(id),
    get items() { if (structure) relink(); return items; },
    get tree() { return tree; },
    get nodes() { return [...nodes.values()]; },
  };
  return g;
}
