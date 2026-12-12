// engine/core tests (plain node, no deps):  node engine/core/test/core.test.mjs   (exit code 1 on failure)
// Numerical checks of the JS mirror: exact primitives have |grad| = 1, bounds never exceed the true distance, the noise
// Lipschitz constants used by the tracked ops hold, two-cell repetition equals brute force, shims stay identical.
import * as S from '../sdf.js';
import * as F from '../field.js';

let fails = 0, seed = 12345;
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) fails++; };
const box = [[-2, -2, -2], [2, 2, 2]];

// 1. exact primitives: |grad| ~ 1 (measured max over random points, tetrahedron stencil adds O(h x curvature), hence 0.5 %)
const exact = {
  sphere: (x, y, z) => S.sdSphere(x, y, z, 1), box: (x, y, z) => S.sdBox(x, y, z, 1, 0.5, 0.7),
  roundBox: (x, y, z) => S.sdRoundBox(x, y, z, 1, 0.5, 0.7, 0.2), torus: (x, y, z) => S.sdTorus(x, y, z, 1, 0.3),
  capsule: (x, y, z) => S.sdCapsule(x, y, z, -1, 0, 0, 1, 0.5, 0, 0.3), cylY: (x, y, z) => S.sdCylY(x, y, z, 0.6, 0.8),
  boxFrame: (x, y, z) => S.sdBoxFrame(x, y, z, 1, 0.8, 0.6, 0.1),
};
for (const [k, f] of Object.entries(exact)) { const L = F.measureLipschitz(f, ...box, 5000, 1e-4, rand); ok(L < 1.005, `exact ${k}: max |grad| ${L.toFixed(5)}`); }

// 2. bounds never overestimate: the ellipsoid bound vs the brute-force distance to sampled surface points
{
  const [rx, ry, rz] = [1, 0.5, 0.7], P = [];
  for (let i = 0; i < 40000; i++) { const u = rand() * 2 - 1, t = rand() * 2 * Math.PI, s = Math.sqrt(1 - u * u); P.push([rx * s * Math.cos(t), ry * s * Math.sin(t), rz * u]); }
  let worst = -1e9;
  for (let i = 0; i < 300; i++) {
    const x = rand() * 4 - 2, y = rand() * 4 - 2, z = rand() * 4 - 2, d = S.sdEllipsoid(x, y, z, rx, ry, rz);
    if (d <= 0.05) continue;
    let m = 1e9; for (const p of P) m = Math.min(m, Math.hypot(x - p[0], y - p[1], z - p[2]));
    worst = Math.max(worst, d - m);
  }
  ok(worst < 0.01, `ellipsoid bound <= true distance (+ sampling slack): max(bound - true) ${worst.toFixed(4)}`);
}

// 3. noise Lipschitz constants (tracked-op inputs) hold
{
  const Ln = F.measureLipschitz(F.labNoise, [-8, -8, -8], [8, 8, 8], 40000, 1e-4, rand);
  const Lf = F.measureLipschitz(F.labFbm, [-8, -8, -8], [8, 8, 8], 40000, 1e-4, rand);
  ok(Ln <= F.NOISE_LIP, `lab_noise |grad| ${Ln.toFixed(3)} <= NOISE_LIP ${F.NOISE_LIP.toFixed(3)}`);
  ok(Lf <= F.FBM_LIP, `lab_fbm |grad| ${Lf.toFixed(3)} <= FBM_LIP ${F.FBM_LIP.toFixed(3)}`);
}

// 4. Lipschitz-tracked displaced + smooth-blended field: measured |grad| <= tracked L, so f / L never oversteps
{
  const A = 0.15, t = [0, 1];
  const fld = (x, y, z) => {
    const a = F.lDisp(F.lField(S.sdSphere(x, y, z, 1), [0, 1]), F.labFbm(3 * x, 3 * y, 3 * z), A, 3 * F.FBM_LIP, [0, 0]);
    const b = F.lField(S.sdBox(x - 1, y, z, 0.5, 0.5, 0.5), [0, 1]);
    F.lSmin(a, b, 0.3, t); return t[0];
  };
  fld(0, 0, 0); const Ltracked = t[1];
  const L = F.measureLipschitz(fld, ...box, 20000, 1e-4, rand);
  ok(L <= Ltracked, `tracked field: measured ${L.toFixed(3)} <= tracked L ${Ltracked.toFixed(3)}`);
}

// 5. repetition: nearest + neighbour cell == brute force over all cells, for an element wider than half a cell
{
  const s = 1, r = 0.7; let worst = 0;
  const el = (x, y, z) => S.sdSphere(x, y, z, r);
  for (let i = 0; i < 20000; i++) {
    const x = rand() * 20 - 10, y = rand() * 0.6 - 0.3, z = rand() * 0.6 - 0.3;
    const id = [0]; const q = F.repCell(x, s, id); const nb = F.repNb(x, s, id[0]);
    const d2 = Math.min(el(q, y, z), el(x - s * nb, y, z));
    let bf = 1e9; for (let c = -12; c <= 12; c++) bf = Math.min(bf, el(x - s * c, y, z));
    worst = Math.max(worst, Math.abs(d2 - bf));
  }
  ok(worst < 1e-12, `two-cell repetition == brute force (max |diff| ${worst.toExponential(1)})`);
  ok(F.repSlab(0.5, -0.7, 0.7) <= 0 && Math.abs(F.repSlab(2, -0.7, 0.7) - 1.3) < 1e-12, 'repSlab distance');
  ok(F.repLod(1, 1) === 0 && F.repLod(4, 1) === 1, 'repLod thresholds');
}

// 6. hash mirrors in [0,1), deterministic
{
  let good = true;
  for (let i = 0; i < 1000; i++) { const h = F.kitHash13(rand() * 100, rand() * 100, rand() * 100), g = F.kitHash11(rand() * 100); if (!(h >= 0 && h < 1 && g >= 0 && g < 1)) good = false; }
  ok(good && F.kitHash12(1.5, 2.5) === F.kitHash12(1.5, 2.5), 'kit hashes in [0,1), deterministic');
}

console.log(fails ? `${fails} FAILED` : 'all core tests passed');
process.exitCode = fails ? 1 : 0;
