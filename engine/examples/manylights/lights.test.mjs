// Many-lights light list tests (plain node, no deps):  node engine/examples/manylights/lights.test.mjs   (exit code 1 on failure)
import model, { lights, lightCount, bulbAt, lattice, wispAt, wispSlotDist, WISPS } from './manylights.model.js';
import { VIEWS } from './views.js';

let fails = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} - ${msg}`); if (!cond) fails++; };
const [bmin, bmax] = model.bounds;
const GRIDS = [[16, 8, 256], [32, 8, 512], [32, 16, 1024]];
const EXTRA = 16;   // 4 tubes + 6 spots + 6 wisps
const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const key = (c) => c.join(',');

// solids of the hall, as conservative shapes: clearance of a sphere (centre p, radius r) from floor, walls, pilasters
// (0.56 x 0.24 boxes on the side walls every 4 m), pedestals (cylinder r 0.42, top 0.8) and specimens (sphere r 0.5 at y 1.25)
function clearance(p, r) {
  let d = Math.min(p[1], 7 - p[1], 6 - Math.abs(p[2]), 16 - Math.abs(p[0]));
  const xr = p[0] - 4 * Math.min(Math.max(Math.floor(p[0] * 0.25 + 0.5), -4), 4);
  const qx = Math.abs(xr) - 0.28, qz = Math.abs(Math.abs(p[2]) - 6) - 0.24;
  d = Math.min(d, Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qz), 0));
  const px = p[0] - (-14 + 4 * Math.min(Math.max(Math.floor((p[0] + 16) * 0.25), 0), 7)), pz = Math.abs(p[2]) - 2.6;
  const rad = Math.hypot(px, pz);
  d = Math.min(d, Math.max(rad - 0.42, p[1] - 0.8), Math.hypot(px, p[1] - 1.25, pz) - 0.5);
  return d - r;
}
// distance to the nearest lit surface (floor, side wall, pedestal / specimen)
const nearSurface = (p) => Math.min(p[1], 6 - Math.abs(p[2]), clearance(p, 0));

function viewPos(name, t) {   // preview.js viewCamera()
  const v = VIEWS[name];
  if (!v.orbit) return v.pos;
  const a = (v.orbit * t * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), dx = v.pos[0] - v.target[0], dz = v.pos[2] - v.target[2];
  return [v.target[0] + dx * c + dz * s, v.pos[1], v.target[2] - dx * s + dz * c];
}

ok(model.lights === lights && model.lightCount === lightCount && model.scene.restir.maxLights >= 1024 + EXTRA, 'model.lights / lightCount attached, scene.restir.maxLights covers 1024 + 16');
ok(lights(0, {}).length === 528 && lightCount({}) === 528, 'default lattice 32 x 2 x 8: 512 bulbs + 4 tubes + 6 spots + 6 wisps');
ok(['hall', 'aisle', 'close', 'orbit'].every((k) => VIEWS[k]) && VIEWS.orbit.orbit > 0, 'views hall, aisle, close, orbit exist');

for (const [gridX, gridZ, count] of GRIDS) {
  const P = { gridX, gridZ, speed: 1, moveFrac: 0.35 };
  const tag = `${gridX}x2x${gridZ}`;
  const L = lights(0, P);
  const by = (t) => L.filter((l) => l.type === t);
  const bulbs = L.slice(0, count), wisps = L.slice(count + 10);
  const { size, mg, lo } = lattice(P);
  ok(L.length === count + EXTRA && lightCount(P) === L.length, `${tag}: ${L.length} lights, lightCount agrees`);
  ok(bulbs.every((l) => l.type === 'sphere' || l.type === 'point') && by('tube').length === 4 && by('spot').length === 6 && wisps.length === 6 && wisps.every((l) => l.type === 'sphere')
    && L.slice(count, count + 4).every((l) => l.type === 'tube') && L.slice(count + 4, count + 10).every((l) => l.type === 'spot'), `${tag}: bulbs first, then 4 tubes, 6 spots, 6 wisps`);
  const sph = bulbs.filter((l) => l.type === 'sphere').length / count;
  ok(sph > 0.62 && sph < 0.78, `${tag}: sphere share ${(sph * 100).toFixed(1)} % (about 70 %)`);

  // inside the hall bounds, finite, sane fields
  const inside = (p) => p.every((v, i) => Number.isFinite(v) && v > bmin[i] && v < bmax[i]);
  ok(L.every((l) => inside(l.pos) && (!l.end || inside(l.end))), `${tag}: all positions inside the model bounds`);
  ok(L.every((l) => l.color.length === 3 && l.color.every((c) => c >= 0 && c <= 1) && Math.abs(Math.max(...l.color) - 1) < 1e-9), `${tag}: colours linear, max component 1`);
  ok(bulbs.every((l) => l.radius >= 0.02 && l.radius <= 0.03) && wisps.every((l) => l.radius === 0.05), `${tag}: bulb radius 2..3 cm, wisps 5 cm`);
  const unit = 0.08 * 1024 / count;
  ok(bulbs.every((l) => Math.abs(l.intensity - unit) < 1e-12 || Math.abs(l.intensity - 0.35 * unit) < 1e-12), `${tag}: bulb intensity ${unit.toFixed(3)} (aisle floor markers x 0.35)`);
  const total = bulbs.reduce((s, l) => s + l.intensity, 0);
  ok(Math.abs(total - lights(0, { gridX: 32, gridZ: 16 }).slice(0, 1024).reduce((s, l) => s + l.intensity, 0)) / total < 0.12, `${tag}: total bulb intensity ${total.toFixed(1)} about the same at every count`);
  ok(by('tube').every((l) => l.intensity === 0.8 && l.radius === 0.04 && Math.abs(dist(l.end, l.pos) - 3) < 1e-9 && l.pos[1] === l.end[1]), `${tag}: tubes 3 m, horizontal, radius 0.04, intensity 0.8`);
  ok(by('spot').every((l) => { const s = (1.25 - l.pos[1]) / l.dir[1], hit = l.pos.map((v, k) => v + s * l.dir[k]);
    return l.intensity === 110 && l.inner === 13 && l.outer === 21 && Math.abs(Math.hypot(...l.dir) - 1) < 1e-12 && l.pos[1] > 6.5 && Math.abs(l.pos[2]) < 1 && dist(hit, [l.pos[0], 1.25, Math.sign(l.pos[2]) * 2.6]) < 1e-9 && (l.pos[0] + 14) % 4 === 0; }), `${tag}: spots hang over the aisle side and aim at the specimens, cone 13 / 21 deg, intensity 110`);
  ok(wisps.every((l) => l.intensity === 1 && l.intensity > 5 * unit * (count / 1024)) && by('spot').every((l) => l.intensity > 20 * wisps[0].intensity), `${tag}: wisps brighter than bulbs, spots are the key lights`);
  ok(L.every((l) => l.intensity * lum(l.color) > 0), `${tag}: every light has power`);

  // deterministic
  ok(JSON.stringify(lights(2.5, P)) === JSON.stringify(lights(2.5, P)) && JSON.stringify(L) === JSON.stringify(lights(0, { ...P })), `${tag}: deterministic`);

  // per-bulb walk: list order, cell margin (the map() bound), solids, movers, layout statistics
  let movers = 0, moved = 0, still = 0, margin = 1e9, maxOrbit = 0, clear = 1e9, near = 0, crowns = 0, orderBad = 0;
  const roles = { wall: 0, aisle: 0, ped: 0 }, zoneColors = [new Set(), new Set(), new Set(), new Set()], zoneX = [[1e9, -1e9], [1e9, -1e9], [1e9, -1e9], [1e9, -1e9]];
  let markers = 0, markerBad = 0, wallMovers = 0;
  for (let ix = 0; ix < gridX; ix++) for (let iy = 0; iy < 2; iy++) for (let iz = 0; iz < gridZ; iz++) {
    const c = [ix, iy, iz], b0 = bulbAt(ix, iy, iz, 0, P);
    const i = (ix * 2 + iy) * gridZ + iz;
    if (L[i].pos.some((v, k) => v !== b0.pos[k]) || key(L[i].color) !== key(b0.color)) orderBad++;
    roles[b0.role]++;
    if (b0.mover) movers++;
    if (b0.mover && b0.role === 'wall') wallMovers++;
    if (b0.crown) crowns++;
    if (b0.role === 'aisle' && !b0.up) { markers++; if (b0.pos[1] > 0.1 || b0.gain !== 0.35) markerBad++; }
    else { zoneColors[b0.zone].add(key(b0.color)); zoneX[b0.zone][0] = Math.min(zoneX[b0.zone][0], b0.pos[0]); zoneX[b0.zone][1] = Math.max(zoneX[b0.zone][1], b0.pos[0]); }
    if (nearSurface(b0.pos) < 0.6) near++;
    let far = 0;
    for (let s = 0; s <= 40; s++) {
      const b = bulbAt(ix, iy, iz, s * 0.37, P);
      far = Math.max(far, dist(b.pos, b0.pos));
      for (let k = 0; k < 3; k++) {
        const l = lo[k] + c[k] * size[k], h = l + size[k];
        if (k !== 1) margin = Math.min(margin, b.pos[k] - b.radius - l - mg[k], h - b.pos[k] - b.radius - mg[k]);
        else margin = Math.min(margin, iy === 0 ? h - b.pos[1] - b.radius - mg[1] : b.pos[1] - b.radius - l - mg[1], b.pos[1] - b.radius, 3.46 - b.pos[1] - b.radius);   // y: the mid plane, the floor, BULB_TOP
      }
      clear = Math.min(clear, clearance(b.pos, b.radius));
    }
    if (b0.mover) { if (far > 0.02) moved++; maxOrbit = Math.max(maxOrbit, far); } else if (far === 0) still++;
  }
  ok(orderBad === 0, `${tag}: list order is x-major, then y, then z; colours match bulbAt`);
  ok(mg.every((v) => v >= 0.05) && margin > -1e-9, `${tag}: bulbs stay in their cell shrunk by the map() margin (${mg.map((v) => v.toFixed(3)).join(', ')}), slack ${margin.toFixed(4)} m`);
  ok(clear > 0.005, `${tag}: no bulb touches the floor, walls, pilasters, pedestals or specimen bounds (min clearance ${clear.toFixed(3)} m)`);
  ok(near / count > 0.5, `${tag}: ${(100 * near / count).toFixed(0)} % of the bulbs within 0.6 m of a surface`);
  ok(roles.wall > 0 && roles.aisle > 0 && roles.ped > 0 && crowns >= 4, `${tag}: roles wall ${roles.wall}, aisle ${roles.aisle}, pedestal rows ${roles.ped} (${crowns} crown lights)`);
  ok(markers > 0 && markerBad === 0, `${tag}: ${markers} aisle floor markers, low and dim`);
  ok(zoneColors.every((s) => s.size === 2) && new Set(zoneColors.flatMap((s) => [...s])).size === 8, `${tag}: 4 colour zones, 2 colours each, no colour shared between zones`);
  ok(zoneX.every((r, z) => r[0] > -16 + 8 * z - 0.6 && r[1] < -8 + 8 * z + 0.6), `${tag}: zones are quarters of the hall along x`);
  const sat = bulbs.filter((l) => l.color[1] !== 0.8).reduce((s, l) => s + (1 - Math.min(...l.color)), 0) / (count - markers);
  ok(sat > 0.9, `${tag}: zone bulbs saturated (mean 1 - min = ${sat.toFixed(3)})`);
  const frac = movers / (count - roles.wall);
  ok(Math.abs(frac - 0.35) < 0.07 && wallMovers === 0, `${tag}: mover share of the non-wall bulbs ${(frac * 100).toFixed(1)} % (moveFrac 0.35), wall bulbs static`);
  ok(moved === movers && still === count - movers, `${tag}: ${moved} movers move with t (up to ${maxOrbit.toFixed(3)} m), ${still} bulbs static`);
  const sp = lights(1, { ...P, speed: 2 }), ref = lights(2, P);
  ok(sp.every((l, k) => l.pos.every((v, j) => Math.abs(v - ref[k].pos[j]) < 1e-12)), `${tag}: speed scales time (bulbs and wisps)`);
  ok(lights(3, { ...P, moveFrac: 0 }).slice(0, count).every((l, k) => l.pos.every((v, j) => v === L[k].pos[j] || lights(0, { ...P, moveFrac: 0 })[k].pos[j] === v)), `${tag}: moveFrac 0 freezes every bulb`);

  // camera corridor: no bulb or wisp within 1.5 m of any camera (stills: any time; orbit: camera and lights at the same t)
  let minCam = 1e9, who = '';
  for (let t = 0; t <= 60; t += 0.25) {
    const Lt = lights(t, P);
    for (const name of ['hall', 'aisle', 'close', 'orbit', 'default']) {
      const cp = viewPos(name, t);
      for (const l of Lt) {
        if (l.type !== 'sphere' && l.type !== 'point') continue;
        const d = dist(l.pos, cp) - l.radius;
        if (d < minCam) { minCam = d; who = `${name} t=${t}`; }
      }
    }
  }
  ok(minCam > 1.5, `${tag}: nearest bulb / wisp to a camera over 60 s: ${minCam.toFixed(3)} m (${who}), corridor is 1.5 m`);
}

// wisps: racetrack, slab bound and the O(1) slot lookup of map()
{
  let slab = true, pedClear = 1e9, travel = 0, minSep = 1e9;
  for (let t = 0; t <= 60; t += 0.05) {
    const W = [0, 1, 2, 3, 4, 5].map((k) => wispAt(k, t));
    for (const w of W) {
      if (!(w[1] - WISPS.radius > 0.15 && w[1] + WISPS.radius <= WISPS.top + 1e-9 && Math.abs(w[2]) + WISPS.radius <= WISPS.zmax + 1e-9 && Math.abs(w[0]) < 13.7)) slab = false;
      pedClear = Math.min(pedClear, clearance(w, WISPS.radius));
    }
    for (let a = 0; a < 6; a++) for (let b = a + 1; b < 6; b++) minSep = Math.min(minSep, dist(W[a], W[b]));
  }
  travel = dist(wispAt(0, 0), wispAt(0, 10));
  ok(slab, `wisps stay in the slab y < ${WISPS.top.toFixed(2)}, |z| < ${WISPS.zmax.toFixed(2)} that map() bounds them with`);
  ok(pedClear > 0.1, `wisps clear the pedestals and the floor (min ${pedClear.toFixed(3)} m)`);
  ok(travel > 5 && minSep > 1, `wisps travel (${travel.toFixed(1)} m in 10 s) and stay apart (min ${minSep.toFixed(2)} m)`);
  ok(dist(wispAt(0, 3), wispAt(6, 3)) < 1e-6 && dist(wispAt(-1, 3), wispAt(5, 3)) < 1e-6, 'wisp index is periodic (k and k + 6)');
  // slot lookup vs brute force, wherever map() evaluates wisps (within 0.2 m of the slab) and a wisp is nearer than the
  // floor can be (0.75 m): the bracketing pair must contain the nearest wisp
  let seed = 12345, bad = 0, tested = 0, worst = 0;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < 400000; i++) {
    const t = rnd() * 60, p = [(rnd() * 2 - 1) * 14.5, rnd() * (WISPS.top + 0.2), (rnd() * 2 - 1) * (WISPS.zmax + 0.2)];
    let brute = 1e9;
    for (let k = 0; k < 6; k++) brute = Math.min(brute, dist(p, wispAt(k, t)) - WISPS.radius);
    if (brute > Math.max(p[1], 0.3)) continue;   // the floor (distance p.y) limits the step there anyway
    tested++;
    const e = Math.abs(wispSlotDist(p, t) - brute);
    if (e > 1e-5) { bad++; worst = Math.max(worst, brute); }
  }
  ok(tested > 2000 && bad === 0, `wisp slot lookup = brute force at ${tested} points near a wisp (${bad} mismatches${bad ? `, nearest at ${worst.toFixed(2)} m` : ''})`);
}

console.log(fails ? `${fails} FAILED` : 'all passed');
if (fails) process.exitCode = 1;
