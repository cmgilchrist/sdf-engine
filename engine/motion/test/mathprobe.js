// Diagnostic shared by node and the page: per-step state hashes of the wander sim and per-function Math fingerprints.
import { createSimCache } from '../timeline.js';
import { hashValue } from '../hash.js';
import defineSim from './wander.sim.js';
import { createRng } from '../prng.js';
export function probe() {
  const def = defineSim();
  const c = createSimCache({ create: def.create, dt: def.dt, keyEvery: def.keyEvery });
  const steps = [];
  for (let n = 0; n <= 1200; n++) steps.push(hashValue(c.at(n * def.dt, 7, { speed: 3 }).state));
  const r = createRng(1), xs = [];
  for (let i = 0; i < 20000; i++) xs.push((r() - 0.5) * 40);
  const fns = {};
  for (const f of ['sin', 'cos', 'tan', 'atan', 'exp', 'log', 'sqrt', 'cbrt', 'expm1', 'log1p', 'sinh', 'cosh', 'tanh', 'asin', 'acos']) fns[f] = hashValue(xs.map((x) => Math[f](f === 'asin' || f === 'acos' ? x / 40 : x)));
  fns.atan2 = hashValue(xs.map((x, i) => Math.atan2(x, xs[(i + 1) % xs.length])));
  fns.hypot2 = hashValue(xs.map((x, i) => Math.hypot(x, xs[(i + 1) % xs.length])));
  fns.hypot3 = hashValue(xs.map((x, i) => Math.hypot(x, xs[(i + 1) % xs.length], xs[(i + 2) % xs.length])));
  fns.pow = hashValue(xs.map((x, i) => Math.pow(Math.abs(x), xs[(i + 1) % xs.length] / 10)));
  return { steps, fns };
}
