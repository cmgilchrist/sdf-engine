// Many-lights light list tests (plain node, no deps):  node engine/examples/manylights/lights.test.mjs   (exit code 1 on failure)
import model, { lights, lightCount, bulbAt } from './manylights.model.js';

let fails = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} - ${msg}`); if (!cond) fails++; };
const LO = [-15.5, 1.1, -5.5], HI = [15.5, 6.2, 5.5];
const [bmin, bmax] = model.bounds;
const GRIDS = [[16, 8, 256], [32, 8, 512], [32, 16, 1024]];
const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

ok(model.lights === lights && model.lightCount === lightCount && model.scene.restir.maxLights >= 1034, 'model.lights / lightCount attached, scene.restir.maxLights covers 1024 + 10');
ok(lights(0, {}).length === 522 && lightCount({}) === 522, 'default lattice 32 x 2 x 8: 512 bulbs + 4 tubes + 6 spots');

for (const [gridX, gridZ, count] of GRIDS) {
  const P = { gridX, gridZ, speed: 1, moveFrac: 0.35 };
  const tag = `${gridX}x2x${gridZ}`;
  const L = lights(0, P);
  const by = (t) => L.filter((l) => l.type === t);
  const bulbs = L.slice(0, count);
  ok(L.length === count + 10 && lightCount(P) === L.length, `${tag}: ${L.length} lights, lightCount agrees`);
  ok(bulbs.every((l) => l.type === 'sphere' || l.type === 'point') && by('tube').length === 4 && by('spot').length === 6, `${tag}: bulbs first, then 4 tubes, 6 spots`);
  const sph = bulbs.filter((l) => l.type === 'sphere').length / count;
  ok(sph > 0.62 && sph < 0.78, `${tag}: sphere share ${(sph * 100).toFixed(1)} % (about 70 %)`);

  // inside the hall bounds, finite, sane fields
  const inside = (p) => p.every((v, i) => Number.isFinite(v) && v > bmin[i] && v < bmax[i]);
  ok(L.every((l) => inside(l.pos) && (!l.end || inside(l.end))), `${tag}: all positions inside the model bounds`);
  ok(L.every((l) => l.color.length === 3 && l.color.every((c) => c >= 0 && c <= 1) && Math.abs(Math.max(...l.color) - 1) < 1e-9), `${tag}: colours linear, max component 1`);
  ok(bulbs.every((l) => l.radius >= 0.035 && l.radius <= 0.06), `${tag}: bulb radius in 0.035..0.06`);
  ok(bulbs.every((l) => Math.abs(l.intensity - 0.11 * 1024 / count) < 1e-12), `${tag}: bulb intensity ${(0.11 * 1024 / count).toFixed(3)} (total ${(0.11 * 1024).toFixed(1)})`);
  ok(by('tube').every((l) => l.intensity === 3 && l.radius === 0.04 && Math.abs(Math.hypot(...l.end.map((v, i) => v - l.pos[i])) - 3) < 1e-9 && l.pos[1] === l.end[1]), `${tag}: tubes 3 m, horizontal, radius 0.04, intensity 3`);
  ok(by('spot').every((l) => l.intensity === 10 && l.inner === 18 && l.outer === 28 && Math.abs(Math.hypot(...l.dir) - 1) < 1e-12 && l.dir[1] === -1 && Math.abs(Math.abs(l.pos[2]) - 2.6) < 1e-9 && (l.pos[0] + 14) % 4 === 0), `${tag}: spots aim down at pedestals, cone 18 / 28 deg, intensity 10`);
  const white = bulbs.filter((l) => l.color[1] === 0.85).length / count;
  ok(white > 0.05 && white < 0.16, `${tag}: warm white share ${(white * 100).toFixed(1)} % (about 10 %)`);
  const sat = bulbs.filter((l) => l.color[1] !== 0.85).reduce((s, l) => s + (1 - Math.min(...l.color)), 0) / (count * (1 - white));
  ok(sat > 0.9, `${tag}: coloured bulbs saturated (mean 1 - min = ${sat.toFixed(3)})`);
  ok(L.every((l) => l.intensity * lum(l.color) > 0), `${tag}: every light has power`);

  // deterministic
  ok(JSON.stringify(lights(2.5, P)) === JSON.stringify(lights(2.5, P)) && JSON.stringify(L) === JSON.stringify(lights(0, { ...P })), `${tag}: deterministic`);

  // movers: move with t, stay inside their cell with margin (bulb surface included), static ones stay put
  const size = [(HI[0] - LO[0]) / gridX, (HI[1] - LO[1]) / 2, (HI[2] - LO[2]) / gridZ];
  let movers = 0, moved = 0, still = 0, margin = 1e9, maxOrbit = 0, minLow = 1e9;
  for (let ix = 0; ix < gridX; ix++) for (let iy = 0; iy < 2; iy++) for (let iz = 0; iz < gridZ; iz++) {
    const c = [ix, iy, iz], b0 = bulbAt(ix, iy, iz, 0, P);
    const i = (ix * 2 + iy) * gridZ + iz;
    if (L[i].pos.some((v, k) => v !== b0.pos[k])) fails++, console.log(`FAIL - ${tag}: list order (cell ${c})`);
    if (b0.mover) movers++;
    let far = 0;
    for (let s = 0; s <= 40; s++) {
      const b = bulbAt(ix, iy, iz, s * 0.37, P);
      far = Math.max(far, Math.hypot(...b.pos.map((v, k) => v - b0.pos[k])));
      for (let k = 0; k < 3; k++) {
        const lo = LO[k] + c[k] * size[k], hi = lo + size[k];
        margin = Math.min(margin, b.pos[k] - b.radius - lo, hi - b.pos[k] - b.radius);
      }
      minLow = Math.min(minLow, b.pos[1] - b.radius);
    }
    if (b0.mover) { if (far > 0.02) moved++; maxOrbit = Math.max(maxOrbit, far); } else if (far === 0) still++;
  }
  const frac = movers / count;
  ok(Math.abs(frac - 0.35) < 0.06, `${tag}: mover share ${(frac * 100).toFixed(1)} % (moveFrac 0.35)`);
  ok(moved === movers && still === count - movers, `${tag}: ${moved} movers move with t (up to ${maxOrbit.toFixed(3)} m), ${still} bulbs static`);
  ok(margin > 0.004, `${tag}: bulbs stay in their cell, min margin ${margin.toFixed(4)} m`);
  ok(minLow > 1.75, `${tag}: lowest bulb ${minLow.toFixed(3)} m clears the specimens (top 1.67 m)`);
  const sp = lights(1, { ...P, speed: 2 }), ref = lights(2, P);
  ok(sp.every((l, k) => l.pos.every((v, j) => Math.abs(v - ref[k].pos[j]) < 1e-12)), `${tag}: speed scales time`);
  ok(lights(3, { ...P, moveFrac: 0 }).every((l, k) => l.pos.every((v, j) => v === lights(0, { ...P, moveFrac: 0 })[k].pos[j])), `${tag}: moveFrac 0 freezes every bulb`);
}

console.log(fails ? `${fails} FAILED` : 'all passed');
if (fails) process.exitCode = 1;
