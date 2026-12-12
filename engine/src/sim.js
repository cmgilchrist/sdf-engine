// Deterministic behaviour / physics (chase-engine system 5). Fixed timestep, seedable, no clocks.
// The same createSim() runs live and in offline renders: snapshot() / restore() are what src/timeline.js
// createSimCache uses to scrub. A scene passes its own spec; without one, a single body wanders on a plane.
//
//   const sim = createSim(seed, params, {
//     init(ctx) { return { body: { pos: [0, 0, 0], vel: [0, 0, 0], heading: 0 } }; },   // ctx = { rng, params, vec }
//     step(state, dt, ctx) { /* mutate state */ },
//   });
//   sim.step(1 / 120); sim.snapshot(); sim.restore(s); sim.state; sim.t
//
// State must be structuredClone-able (plain data, typed arrays). Do not put functions or the terrain in it.

const clone = (x) => (typeof structuredClone === 'function' ? structuredClone(x) : JSON.parse(JSON.stringify(x)));

/** Mulberry32. Same seed => same sequence. */
export function mulberry32(seed) {
  let a = (seed >>> 0) || 1;
  return function rng() {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const vec = {
  add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  mul: (a, k) => [a[0] * k, a[1] * k, a[2] * k],
  dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  len: (a) => Math.hypot(a[0], a[1], a[2]),
  norm(a) { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; },
  cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  lerp: (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t],
  clamp: (x, a, b) => Math.min(b, Math.max(a, x)),
  wrap(a) {
    const t = Math.PI * 2;
    a = ((a + Math.PI) % t + t) % t;
    return a - Math.PI;
  },
};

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
  const rng = mulberry32((Number(seed) || 0) ^ 0x9e3779b9);
  const ctx = { rng, params, vec };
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
    snapshot() { return { t, state: clone(state) }; },
    restore(s) {
      t = s.t;
      state = clone(s.state);
      state.t = t;
    },
    get state() { return state; },
    get t() { return t; },
  };
}

// ---------------------------------------------------------------- steering (horizontal, y ignored)
/** Desired velocity toward a point, limited to maxSpeed. */
export function steerSeek(pos, target, maxSpeed) {
  const d = [target[0] - pos[0], 0, target[2] - pos[2]];
  const l = Math.hypot(d[0], d[2]) || 1;
  return [d[0] / l * maxSpeed, 0, d[2] / l * maxSpeed];
}
/** Desired velocity away from a point. */
export function steerFlee(pos, from, maxSpeed) {
  return steerSeek(from, pos, maxSpeed);
}
/**
 * Arrive: full speed outside `slow`, linearly down to 0 at the point.
 * Returns the desired velocity.
 */
export function steerArrive(pos, target, maxSpeed, slow = 2) {
  const d = [target[0] - pos[0], 0, target[2] - pos[2]];
  const l = Math.hypot(d[0], d[2]);
  if (l < 1e-4) return [0, 0, 0];
  const sp = maxSpeed * vec.clamp(l / Math.max(slow, 1e-3), 0, 1);
  return [d[0] / l * sp, 0, d[2] / l * sp];
}

/**
 * Integrate a heading-locked body. `desired` is a world velocity; speed and yaw are rate-limited.
 * body: { pos:[x,y,z], heading, speed } (y is left to the caller). Returns nothing; mutates body.
 */
export function integrateHeading(body, desired, dt, { maxSpeed = 4, maxAccel = 3, maxTurn = 1 } = {}) {
  const want = Math.hypot(desired[0], desired[2]);
  const targetSpeed = Math.min(maxSpeed, want);
  const accel = vec.clamp(targetSpeed - body.speed, -maxAccel * dt, maxAccel * dt);
  body.speed = Math.max(0, body.speed + accel);
  if (want > 1e-3) {
    const aim = Math.atan2(desired[2], desired[0]);
    const turn = vec.clamp(vec.wrap(aim - body.heading), -maxTurn * dt, maxTurn * dt);
    body.heading += turn;
  }
  body.pos[0] += Math.cos(body.heading) * body.speed * dt;
  body.pos[2] += Math.sin(body.heading) * body.speed * dt;
}

/** Exponential smoothing: x += (goal - x) (1 - exp(-dt / tau)). */
export function approach(x, goal, tau, dt) {
  if (!(tau > 1e-4)) return goal;
  return x + (goal - x) * (1 - Math.exp(-dt / tau));
}
