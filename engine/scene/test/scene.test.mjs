// engine/scene tests (plain node):  node engine/scene/test/scene.test.mjs   (exit code 1 on failure)
import { createBvh } from '../bvh.js';
import { createSceneGraph } from '../graph.js';
import { createWorld, quat } from '../world.js';

let fails = 0, seed = 777;
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) fails++; };
const randBoxes = (n, spread = 50) => Array.from({ length: n }, () => {
  const c = [0, 1, 2].map(() => (rand() * 2 - 1) * spread), e = [0, 1, 2].map(() => 0.2 + rand() * 3);
  return { min: c.map((x, k) => x - e[k]), max: c.map((x, k) => x + e[k]) };
});
const slab = (ro, rd, b) => { let t0 = -Infinity, t1 = Infinity;
  for (let k = 0; k < 3; k++) { const inv = 1 / rd[k], a = (b.min[k] - ro[k]) * inv, c = (b.max[k] - ro[k]) * inv; t0 = Math.max(t0, Math.min(a, c)); t1 = Math.min(t1, Math.max(a, c)); }
  return [t0, t1]; };
const bd = (p, b) => Math.hypot(...[0, 1, 2].map((k) => Math.max(b.min[k] - p[k], 0, p[k] - b.max[k])));

// 1. BVH raycast == brute force (sets of items), pointDistance == brute-force min box distance
for (const maxLeaf of [1, 4]) {
  const boxes = randBoxes(300), t = createBvh(boxes, { maxLeaf });
  let rayBad = 0, ptBad = 0;
  for (let r = 0; r < 300; r++) {
    const ro = [0, 1, 2].map(() => (rand() * 2 - 1) * 80), tg = [0, 1, 2].map(() => (rand() * 2 - 1) * 30);
    const rd0 = tg.map((x, k) => x - ro[k]), l = Math.hypot(...rd0), rd = rd0.map((x) => x / l);
    const got = new Set(t.raycast(ro, rd, 200).map((h) => h.item));
    const want = new Set(boxes.map((b, i) => [i, slab(ro, rd, b)]).filter(([, s]) => s[0] <= s[1] && s[1] >= 0 && s[0] < 200).map(([i]) => i));
    if (got.size !== want.size || [...want].some((i) => !got.has(i))) rayBad++;
    const p = [0, 1, 2].map(() => (rand() * 2 - 1) * 70);
    if (Math.abs(t.pointDistance(p) - Math.min(...boxes.map((b) => bd(p, b)))) > 1e-4) ptBad++;
  }
  ok(rayBad === 0, `maxLeaf ${maxLeaf}: raycast == brute force (${t.nodeCount} nodes, bad ${rayBad}/300)`);
  ok(ptBad === 0, `maxLeaf ${maxLeaf}: pointDistance == brute force (bad ${ptBad}/300)`);
}
// front-to-back: first candidate of a ray through a row of boxes is the nearest
{
  const boxes = Array.from({ length: 64 }, (_, i) => ({ min: [i * 3, -1, -1], max: [i * 3 + 1, 1, 1] }));
  const h = createBvh(boxes).raycast([-5, 0, 0], [1, 0, 0], 1e9);
  ok(h.length === 64 && h[0].item === 0, `front-to-back order: first hit item ${h[0]?.item}, ${h.length} candidates`);
}
// 2. refit: moving one item dirties only its ancestor chain; refit result == a fresh build's query results
{
  const boxes = randBoxes(256), t = createBvh(boxes);
  const none = t.refit(boxes);
  ok(none.hi === none.lo, 'refit with no change: empty dirty range');
  boxes[17] = { min: boxes[17].min.map((x) => x + 0.5), max: boxes[17].max.map((x) => x + 0.5) };
  const r = t.refit(boxes);
  const fresh = createBvh(boxes); let bad = 0;
  for (let k = 0; k < 200; k++) { const p = [0, 1, 2].map(() => (rand() * 2 - 1) * 60); if (Math.abs(t.pointDistance(p) - fresh.pointDistance(p)) > 1e-4) bad++; }
  ok(r.hi > r.lo && r.hi - r.lo <= t.nodeCount && bad === 0, `refit after one move: dirty nodes [${r.lo}, ${r.hi}) of ${t.nodeCount}, queries match a rebuild (bad ${bad})`);
  for (let i = 0; i < 256; i++) boxes[i] = randBoxes(1, 200)[0];
  t.refit(boxes);
  ok(t.needsRebuild(), `scrambled refit flags a rebuild (SAH ${(t.cost / t.cost0).toFixed(1)}x)`);
}
// 3. scene graph: world bounds == createWorld's bound spheres for the same transforms; parent chains compose
{
  const w = createWorld({ maxObjects: 2, objects: [{ id: 'a', fn: 'aSDF', bound: { center: [0, 1, 0], radius: 2 } }, { id: 'b', fn: 'bSDF', bound: { center: [1, 0, 0], radius: 0.5 } }] });
  const g = createSceneGraph();
  g.add({ id: 'a', bound: { center: [0, 1, 0], radius: 2 } }).add({ id: 'b', bound: { center: [1, 0, 0], radius: 0.5 } });
  let bad = 0;
  for (let k = 0; k < 50; k++) {
    for (const id of ['a', 'b']) {
      const s = { pos: [0, 1, 2].map(() => rand() * 10 - 5), quat: quat.fromYawPitchRoll(rand() * 6, rand() - 0.5, rand() - 0.5), scale: 0.5 + rand() * 2 };
      w.set(id, s); g.set(id, s);
    }
    g.update();
    for (const id of ['a', 'b']) {
      const wb = w.get(id).worldBound, gs = g.get(id).worldSphere;
      if (Math.hypot(...wb.center.map((c, i) => c - gs.center[i])) > 1e-4 || Math.abs(wb.radius - gs.radius) > 1e-4) bad++;
    }
  }
  ok(bad === 0, `graph world spheres == createWorld bounds (bad ${bad}/100)`);
  // chain: child at local (1,0,0) of a parent rotated 90 deg about Y and scaled 2 sits at parent + (0,0,-2)
  g.add({ id: 'p', pos: [10, 0, 0], quat: quat.fromAxisAngle([0, 1, 0], Math.PI / 2), scale: 2 });
  g.add({ id: 'c', parent: 'p', pos: [1, 0, 0], bound: { min: [-1, -1, -1], max: [1, 1, 1] } });
  g.update();
  const c = g.get('c');
  ok(Math.hypot(c.world.pos[0] - 10, c.world.pos[1], c.world.pos[2] + 2) < 1e-9 && Math.abs(c.worldBox.max[0] - 12) < 1e-9, `parent chain: child world pos ${c.world.pos.map((x) => +x.toFixed(6))}`);
  g.set('p', { visible: false }); const u = g.update();
  ok(u.moved.includes('c') && g.get('c').worldSphere.radius === 0, 'hiding a parent hides the subtree');
  const pk = g.pack();
  ok(pk.arrays.sphere.length === g.items.length * 4 && pk.arrays.sphere[g.get('c').index * 4 + 3] === 0, 'packed arrays (createWorld layout), hidden radius 0');
  const pk2 = g.pack();
  ok(pk2.dirty.sphere.hi === pk2.dirty.sphere.lo, 'pack with nothing moved: empty dirty range');
  g.set('a', { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: 1 }); g.update();
  const hits = g.tree.raycast([0, 1, -10], [0, 0, 1], 100).map((h) => g.items[h.item].id);
  ok(hits.includes('a') && !hits.includes('c'), `graph tree raycast hits a, not the hidden c (${hits.join(',')})`);
}
console.log(fails ? `${fails} FAILED` : 'all scene tests passed');
process.exitCode = fails ? 1 : 0;
