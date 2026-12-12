// Deterministic timeline for simulated scenes (chase engine system 7). Reusable by any raylab asset whose state comes
// from a fixed-timestep simulation: live play, scrubbing and offline video frames all call cache.at(t), so the frame at
// time t is identical everywhere (frame k of a video == the live frame at t = k / fps).
//
//   const cache = createSimCache({ create: (seed, params) => createSim(seed, params), dt: 1 / 120, keyEvery: 0.5,
//                                  trackers: { follow: followTracker({ of: (sim) => ({ pos: sim.state.target.pos, dir: sim.state.target.dir }) }) } });
//   // in the model's onFrame(ctx):  const f = cache.at(ctx.t, ctx.params.seed, { speed: ctx.params.targetSpeed }); ...; return f;
//   // views: { follow: { rig: true, camera: followCam('follow') }, wide: { rig: true, camera: wideCam({ ... }) } }
//
// Sim contract (src/sim.js): createSim(seed, params) -> { step(dt), snapshot(), restore(snap), state }; snapshot() returns a deep
// copy (plain data); restore() replaces the state with it. Same seed + params + number of steps => same state.
// Trackers are tiny deterministic integrators stepped with the sim (camera springs etc.): { init(sim) -> s, step(s, sim, dt) -> s },
// their state is plain data stored in the same keyframes, so a scrubbed follow camera is as smooth as a played one.

const clone = (x) => (typeof structuredClone === 'function' ? structuredClone(x) : JSON.parse(JSON.stringify(x)));

export function createSimCache({ create, dt = 1 / 120, keyEvery = 0.5, maxKeys = 4000, trackers = {} } = {}) {
  if (typeof create !== 'function') throw new Error('createSimCache: create(seed, params) is required');
  const keyN = Math.max(1, Math.round(keyEvery / dt));   // fixed steps between keyframes
  let sig = null, sim = null, n = 0, keys = [], track = {};
  const names = Object.keys(trackers);

  function stepOnce() {
    sim.step(dt);
    n++;
    for (const k of names) track[k] = trackers[k].step(track[k], sim, dt);
    if (n % keyN === 0) { const i = n / keyN; if (i < maxKeys && !keys[i]) keys[i] = { n, sim: sim.snapshot(), track: clone(track) }; }
  }
  function reset(seed, params) {
    sim = create(seed, params);
    n = 0;
    track = {};
    for (const k of names) track[k] = trackers[k].init(sim);
    keys = [{ n: 0, sim: sim.snapshot(), track: clone(track) }];
  }
  // Advance (or rewind) to time t >= 0. seed / params changes restart from t = 0 (pass only the params the sim reads).
  function at(t, seed = 0, params = {}) {
    const s = JSON.stringify([seed, params]);
    if (s !== sig) { sig = s; reset(seed, params); }
    const target = Math.max(0, Math.round((Number(t) || 0) / dt));
    if (target < n || (target - n) > keyN) {
      // nearest keyframe at or before the target (only jump when it is ahead of where we are, or we must rewind)
      let i = Math.min(Math.floor(target / keyN), keys.length - 1);
      while (i > 0 && !keys[i]) i--;
      const k = keys[i];
      if (target < n || k.n > n) { sim.restore(clone(k.sim)); track = clone(k.track); n = k.n; }
    }
    while (n < target) stepOnce();
    return { t: n * dt, step: n, sim, state: sim.state, track };
  }
  return { at, get dt() { return dt; }, get keyframes() { return keys.filter(Boolean).length; }, clear() { sig = null; } };
}

// ---------------------------------------------------------------- camera trackers + rigs
const v3 = {
  add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  mul: (a, k) => [a[0] * k, a[1] * k, a[2] * k],
  len: (a) => Math.hypot(a[0], a[1], a[2]),
  norm: (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; },
};
export { v3 };

// Critically damped spring toward goal (Kirill's / Game Programming Gems form), per component; returns [x, v].
function spring(x, v, goal, omega, dt) {
  const k = omega * dt, e = 1 / (1 + k + 0.48 * k * k + 0.235 * k * k * k);
  const out = [], vel = [];
  for (let i = 0; i < 3; i++) {
    const c = x[i] - goal[i], tmp = (v[i] + omega * c) * dt;
    vel.push((v[i] - omega * tmp) * e);
    out.push(goal[i] + (c + tmp) * e);
  }
  return [out, vel];
}

// Follow camera: behind the subject along its (horizontal) heading, raised, looking a little ahead of it.
// of(sim) -> { pos: [x,y,z], dir: [x,y,z] }; back / up / side in metres, lead = look-ahead (m), smooth = spring time constant (s).
export function followTracker({ of, back = 5, up = 1.8, side = 0, lead = 1.5, lookUp = 0.4, smooth = 0.6, ground = null } = {}) {
  const omega = 2 / Math.max(1e-3, smooth);
  const goal = (sim) => {
    const s = of(sim);
    const d = v3.norm([s.dir[0], 0, s.dir[2]]);
    const right = [-d[2], 0, d[0]];
    let pos = v3.add(v3.add(v3.sub(s.pos, v3.mul(d, back)), [0, up, 0]), v3.mul(right, side));
    if (ground) pos[1] = Math.max(pos[1], ground(pos[0], pos[2]) + 0.3);   // keep the camera above the terrain
    const target = v3.add(v3.add(s.pos, v3.mul(d, lead)), [0, lookUp, 0]);
    return { pos, target };
  };
  return {
    init(sim) { const g = goal(sim); return { pos: g.pos, vp: [0, 0, 0], target: g.target, vt: [0, 0, 0] }; },
    step(st, sim, dt) {
      const g = goal(sim);
      const [pos, vp] = spring(st.pos, st.vp, g.pos, omega, dt);
      const [target, vt] = spring(st.target, st.vt, g.target, omega * 1.6, dt);
      return { pos, vp, target, vt };
    },
  };
}

// view.camera for a tracker: reads the tracked pose from the onFrame result (ctx.frame = what the model's onFrame returned).
export function followCam(name = 'follow', { fov = 40 } = {}) {
  return (t, ctx) => {
    const tr = ctx?.frame?.track?.[name];
    return tr ? { pos: tr.pos, target: tr.target, fov } : null;
  };
}

// Wide camera: fixed offset from a (slowly drifting) centre, optionally orbiting at degPerSec.
// center(frame) -> [x,y,z] (e.g. midpoint of chaser and target); offset [x,y,z] metres.
export function wideCam({ center = () => [0, 0, 0], offset = [12, 7, 12], fov = 45, degPerSec = 0 } = {}) {
  return (t, ctx) => {
    const c = center(ctx?.frame) || [0, 0, 0];
    const a = (degPerSec * t * Math.PI) / 180, ca = Math.cos(a), sa = Math.sin(a);
    const o = [offset[0] * ca + offset[2] * sa, offset[1], -offset[0] * sa + offset[2] * ca];
    return { pos: v3.add(c, o), target: c, fov };
  };
}
