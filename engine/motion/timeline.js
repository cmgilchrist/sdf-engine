// Deterministic timeline for simulated scenes (engine/motion). Reusable by any asset whose state comes
// from a fixed-timestep simulation: live play, scrubbing and offline video frames all call cache.at(t), so the frame at
// time t is identical everywhere (frame k of a video == the live frame at t = k / fps).
//
//   const cache = createSimCache({ create: (seed, params) => createSim(seed, params), dt: 1 / 120, keyEvery: 0.5,
//                                  trackers: { follow: followTracker({ of: (sim) => ({ pos: sim.state.target.pos, dir: sim.state.target.dir }) }) } });
//   // in the model's onFrame(ctx):  const f = cache.at(ctx.t, ctx.params.seed, { speed: ctx.params.targetSpeed }); ...; return f;
//   // views: { follow: { rig: true, camera: followCam('follow') }, wide: { rig: true, camera: wideCam({ ... }) } }
//
// Sim contract (sim.js): createSim(seed, params) -> { step(dt), snapshot(), restore(snap), state }; snapshot() returns a deep
// copy (plain data); restore() replaces the state with it. Same seed + params + number of steps => same state.
// Trackers are tiny deterministic integrators stepped with the sim (camera springs etc.): { init(sim) -> s, step(s, sim, dt) -> s },
// their state is plain data stored in the same keyframes, so a scrubbed follow camera is as smooth as a played one.

const clone = (x) => (typeof structuredClone === 'function' ? structuredClone(x) : JSON.parse(JSON.stringify(x)));

// external (optional): { snapshot(sim) -> data, restore(sim, data) } for state the sim keeps OUTSIDE its snapshot (a terrain
// the sim stamps): frame(.., { ext: true }) carries it and adopt() restores it first, so another thread's frame is adopted
// without rebuilding that state.
export function createSimCache({ create, dt = 1 / 120, keyEvery = 0.5, maxKeys = 4000, trackers = {}, external = null } = {}) {
  if (typeof create !== 'function') throw new Error('createSimCache: create(seed, params) is required');
  const keyN = Math.max(1, Math.round(keyEvery / dt));   // fixed steps between keyframes
  let sig = null, sim = null, n = 0, keys = [], track = {};
  const names = Object.keys(trackers);
  const stats = { steps: 0, restores: 0, adopts: 0 };

  function keep() {
    if (n % keyN !== 0) return;
    const i = n / keyN;
    if (i < maxKeys && !keys[i]) keys[i] = { n, sim: sim.snapshot(), track: clone(track) };
  }
  function stepOnce() {
    sim.step(dt);
    n++;
    stats.steps++;
    for (const k of names) track[k] = trackers[k].step(track[k], sim, dt);
    keep();
  }
  function reset(seed, params) {
    sim = create(seed, params);
    n = 0;
    track = {};
    for (const k of names) track[k] = trackers[k].init(sim);
    keys = [{ n: 0, sim: sim.snapshot(), track: clone(track) }];
  }
  function key(seed, params) {
    const s = JSON.stringify([seed, params]);
    if (s !== sig) { sig = s; reset(seed, params); }
    return s;
  }
  const stepOf = (t) => Math.max(0, Math.round((Number(t) || 0) / dt));
  // Advance (or rewind) to time t >= 0. seed / params changes restart from t = 0 (pass only the params the sim reads).
  function at(t, seed = 0, params = {}) {
    key(seed, params);
    const target = stepOf(t);
    if (target < n || (target - n) > keyN) {
      // nearest keyframe at or before the target (only jump when it is ahead of where we are, or we must rewind)
      let i = Math.min(Math.floor(target / keyN), keys.length - 1);
      while (i > 0 && !keys[i]) i--;
      const k = keys[i];
      if (target < n || k.n > n) { sim.restore(clone(k.sim)); track = clone(k.track); n = k.n; stats.restores++; }
    }
    while (n < target) stepOnce();
    return { t: n * dt, step: n, sim, state: sim.state, track };
  }
  // Plain-data frame at step n (what a worker posts): { sig, n, sim: snapshot, track }. Steps there first.
  function frame(t, seed = 0, params = {}, { ext = false } = {}) {
    const f = at(t, seed, params);
    const out = { sig, n: f.step, sim: sim.snapshot(), track: clone(track) };
    if (ext && external) out.ext = external.snapshot(sim);
    return out;
  }
  // Jump to a frame produced elsewhere (frame() above, e.g. in a Web Worker) when it is closer to `t` than stepping from
  // here. Same sim code, complete snapshot => identical state to stepping locally. Returns true when adopted.
  function adopt(f, t, seed = 0, params = {}) {
    const s = key(seed, params);
    if (!f || f.sig !== s) return false;
    const target = t == null ? f.n : stepOf(t);
    if (f.n > target || (f.n <= n && n <= target)) return false;   // ahead of the target, or no closer than where we are
    if (f.ext && external) external.restore(sim, f.ext);
    sim.restore(f.sim);
    track = clone(f.track);
    n = f.n;
    stats.adopts++;
    keep();
    return true;
  }
  return {
    at, frame, adopt, stepOf,
    get dt() { return dt; }, get keyN() { return keyN; }, get step() { return n; }, get sig() { return sig; },
    get keyframes() { return keys.filter(Boolean).length; },
    get stats() { return { ...stats }; },
    clear() { sig = null; },
  };
}

// Play / pause / scrub clock over a sim cache (or any at(t)). tick(wallDt) advances while playing; seek(t) scrubs.
// The clock only decides WHICH t to show; the frame at that t comes from the deterministic cache (O(keyEvery) worst case).
export function createTimeline({ duration = Infinity, rate = 1, loop = false, t = 0 } = {}) {
  let playing = false;
  const clamp = (x) => {
    if (!(duration < Infinity)) return Math.max(0, x);
    if (loop) return ((x % duration) + duration) % duration;
    return Math.min(duration, Math.max(0, x));
  };
  const tl = {
    get t() { return t; }, get playing() { return playing; }, duration, rate, loop,
    play() { playing = true; return tl; },
    pause() { playing = false; return tl; },
    toggle() { playing = !playing; return tl; },
    seek(x) { t = clamp(+x || 0); return tl; },
    tick(wallDt) {
      if (playing && wallDt > 0) {
        t = clamp(t + wallDt * tl.rate);
        if (!tl.loop && duration < Infinity && t >= duration) playing = false;
      }
      return t;
    },
  };
  return tl;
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
// of(sim) -> { pos: [x,y,z], dir: [x,y,z], look?: [x,y,z] }; back / up / side in metres, lead = look-ahead (m), smooth = spring time constant (s).
export function followTracker({ of, back = 5, up = 1.8, side = 0, lead = 1.5, lookUp = 0.4, smooth = 0.6, ground = null } = {}) {
  const omega = 2 / Math.max(1e-3, smooth);
  const goal = (sim) => {
    const s = of(sim);
    const d = v3.norm([s.dir[0], 0, s.dir[2]]);
    const right = [-d[2], 0, d[0]];
    let pos = v3.add(v3.add(v3.sub(s.pos, v3.mul(d, back)), [0, up, 0]), v3.mul(right, side));
    if (ground) pos[1] = Math.max(pos[1], ground(pos[0], pos[2]) + 0.3);   // keep the camera above the terrain
    // of() may return look: a world point. Otherwise look ahead of the subject.
    const target = s.look ? s.look.slice(0, 3) : v3.add(v3.add(s.pos, v3.mul(d, lead)), [0, lookUp, 0]);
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
