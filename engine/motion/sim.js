// Deterministic fixed-step sim (engine/motion). Fixed timestep, seedable, no clocks.
// The same createSim() runs live, in a Web Worker (simhost.js), in node and in offline renders: snapshot() / restore()
// are what timeline.js createSimCache uses to scrub. The PRNG state is part of the snapshot, so a restored sim draws the
// same random numbers a fresh run does (scrub == fresh run, bit for bit).
// A scene passes its own spec; without one, a single body wanders on a plane.
//
//   const sim = createSim(seed, params, {
//     init(ctx) { return { body: { pos: [0, 0, 0], vel: [0, 0, 0], heading: 0 } }; },   // ctx = { rng, params, vec, math }
//     step(state, dt, ctx) { /* mutate state */ },
//   });
//   sim.step(1 / 120); sim.snapshot(); sim.restore(s); sim.state; sim.t
//
// ctx.math is dmath.js (portable sin / cos / exp / atan2 ...): use it instead of Math where the same bits are needed in node
// AND a browser (their V8 libms differ). Math is fine when every consumer runs in the same engine (page + its worker).
// State must be structuredClone-able (plain data, typed arrays). Do not put functions or the terrain in it.

import { createRng, mulberry32 } from './prng.js';
import { vec } from './vec.js';
import { dmath } from './dmath.js';
// steering lives in behavior.js; re-exported here so sim.js imports keep working
export { steerSeek, steerFlee, steerArrive, integrateHeading, approach } from './behavior.js';
export { createRng, mulberry32, vec };

const clone = (x) => (typeof structuredClone === 'function' ? structuredClone(x) : JSON.parse(JSON.stringify(x)));


const defaultSpec = {
  init() { return { pos: [0, 0, 0], vel: [0, 0, 0], heading: 0, wander: 0 }; },
  step(state, dt, ctx) {
    state.wander += (ctx.rng() - 0.5) * dt;
    const desired = state.wander;
    const turn = vec.clamp(vec.wrap(desired - state.heading), -1.2 * dt, 1.2 * dt);
    state.heading += turn;
    const speed = 1.5;
    state.vel = [Math.cos(state.heading) * speed, 0, Math.sin(state.heading) * speed];
    state.pos = vec.add(state.pos, vec.mul(state.vel, dt));
  },
};

/**
 * @param {number} seed
 * @param {object} [params] plain JSON-able numbers (part of the cache key; do not put functions here)
 * @param {{ init: Function, step: Function }} [spec]
 */
export function createSim(seed, params = {}, spec = null) {
  const use = spec || defaultSpec;
  const rng = createRng((Number(seed) || 0) ^ 0x9e3779b9);
  const ctx = { rng, params, vec, math: dmath };
  let state = use.init(ctx);
  let t = 0;
  state.t = 0;
  return {
    step(dt) {
      const h = Number(dt);
      if (!(h > 0)) return;
      use.step(state, h, ctx);
      t += h;
      state.t = t;
    },
    snapshot() { return { t, state: clone(state), rng: rng.state }; },
    restore(s) {
      t = s.t;
      state = clone(s.state);
      state.t = t;
      if (s.rng !== undefined) rng.state = s.rng;
    },
    get state() { return state; },
    get t() { return t; },
  };
}
