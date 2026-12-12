// Chase behaviour (system 5, on top of engine/motion/sim.js). Fixed 1/120 s, seedable, deterministic.
// The worm pursues; the target flees. Phases, in order: tunnel (mound + furrow) -> emerge
// (crater + spray) -> chase -> strike / catch -> swallow while still moving (bulge down the
// spine) -> dive (splash, furrow decays). Exertion rises through the chase, peaks at the
// strike, stays up through the swallow and eases back to idle after the devour. The breath
// layer (engine/motion/deform.js) reads that exertion as rate and depth.
//
// Terrain stamps are a log inside the state. Playing forward applies each op once; a scrub
// restores a keyframe and replays the log, so the heightfield matches t. createSimCache
// (engine/motion/timeline.js) drives step / snapshot / restore — the same code path as an offline frame.
import { createSim, mulberry32, vec, steerSeek, steerFlee, integrateHeading, approach } from '../../motion/index.js';
import { createTrail, spineHeight, headingDir } from '../../motion/index.js';
import { createBulgeChain, breathShape } from '../../motion/index.js';
import { mound } from '../../terrain/index.js';

export const CHASE_DURATION = 24;
export const BODY_LENGTH = 12.5;
export const SPINE_N = 18;

const ARENA = 19;          // keep the animals inside the dunes
const MOUND_R = 4.6;       // wide enough that the heave stays under the dune slope bound
const SMOOTH = (t) => { t = Math.min(1, Math.max(0, t)); return t * t * (3 - 2 * t); };

// Furrow and crater are digs: they only lower the ground, and the weight is 0 (with a flat
// derivative) on the stamp rim. The stock furrow berm lifts whatever is already there, so a
// furrow across the breach crater stood one cell up and the march cut the dune into discs.
function digFurrow(terrain, op) {
  const width = op.w, depth = op.depth;
  const L = Math.hypot(op.dx, op.dz) || 1;
  const dx = op.dx / L, dz = op.dz / L;
  const nx = -dz, nz = dx;
  // flat floor for most of the length so overlapping stamps do not leave ribs
  terrain.stamp(op.x, op.z, width * 3.2, (ox, oz, r01, hOld, hBase) => {
    const lat = Math.abs(ox * nx + oz * nz) / width;
    const along = Math.abs(ox * dx + oz * dz) / width;
    if (lat >= 1 || along >= 2.6) return hOld;
    const side = SMOOTH(1 - lat);
    const alongW = along <= 1.15 ? 1 : SMOOTH(1 - (along - 1.15) / 1.45);
    const dug = Math.min(hOld, hBase - depth);
    return hOld + (dug - hOld) * (side * alongW);
  });
}

function digCrater(terrain, op) {
  const depth = op.depth, rim = op.rim || 0;
  terrain.stamp(op.x, op.z, op.r, (ox, oz, r01, hOld, hBase) => {
    const u = Math.min(1, Math.max(0, r01));
    if (u >= 1) return hOld;
    const fade = SMOOTH(Math.min(1, (1 - u) / 0.24));
    const bowl = depth * (1 - u * u);
    const dug = Math.min(hOld, hBase - bowl);
    const v = hOld + (dug - hOld) * fade;
    const ru = (u - 0.7) / 0.16;
    const ring = rim * Math.exp(-(ru * ru)) * fade * (1 - u);
    return v + ring;
  });
}

function applyStamp(terrain, op) {
  if (op.k === 'mound') {
    const m = mound(op.r, op.h);
    const s = op.sign;
    terrain.add(op.x, op.z, m.radius, (dx, dz, r) => s * m.dh(dx, dz, r));
  } else if (op.k === 'furrow') digFurrow(terrain, op);
  else if (op.k === 'crater') digCrater(terrain, op);
  else if (op.k === 'decay') terrain.decay(op.rate, op.dt);
}

function push(state, op) { state.stamps.push(op); }

/**
 * @param {number} seed
 * @param {object} params  { targetSpeed, wormSpeed, aggression } — plain numbers, the cache key
 * @param {object} terrain createTerrain() result. Stamps land here; snapshot/restore keep it in step.
 */
export function createChaseSim(seed, params = {}, terrain) {
  if (!terrain) throw new Error('createChaseSim: a terrain is required');
  const trail = createTrail({ spacing: 0.18, keep: BODY_LENGTH + 6 });
  const bulge = createBulgeChain(14);
  let moundRef = null;
  let cursor = 0;
  let syncedGen = 0;

  function replay() {
    const log = sim.state.stamps;
    if (cursor > log.length) { terrain.reset(); cursor = 0; }
    while (cursor < log.length) applyStamp(terrain, log[cursor++]);
  }

  const spec = {
    init(ctx) {
      terrain.reset();
      moundRef = null;
      cursor = 0;
      bulge.reset();
      const rng = ctx.rng;
      const j = (a) => (rng() * 2 - 1) * a;
      const wx = -16.5 + j(0.4), wz = -3.2 + j(0.4);
      const heading = 0.22 + j(0.05);
      trail.prefill({ x: wx, z: wz, heading, depth: 1, length: BODY_LENGTH });
      const state = {
        stamps: [],
        phase: 'tunnel',
        exertion: 0.18,
        breaths: 0,
        breathRate: 10,
        breathDepth: 0.045,
        breathWeight: 1,
        wormSpeed: 7.6,
        gape: 0.34,
        strikeLift: 0,
        bulgeNodes: new Array(14).fill(0),
        bulgeCenter: 0.95,
        bulgeAmp: 0,
        bulgeWidth: 0.13,
        caught: false,
        snapped: false,
        targetHide: false,
        craterDone: false,
        splashDone: false,
        strikeT0: 0,
        swallowT0: 0,
        diveT0: 0,
        events: { tunnel: 0, emerge: 4.6, chase: 7.15, strike: 13.5, swallow: 15.3, dive: 20.3 },
        particles: [],
        furrowAcc: 0,
        stampAcc: 0,
        head: { x: wx, y: 0, z: wz, ground: 0, depth: 1, heading, speed: 0, dir: headingDir(heading) },
        target: { x: 7.5 + j(0.5), y: 0, z: 5.5 + j(0.4), heading: 0.15, speed: 0.6, dir: [1, 0, 0], caught: false },
        worm: { pos: [wx, 0, wz], heading, speed: 0 },
        tgt: { pos: [0, 0, 0], heading: 0.15, speed: 0.6 },
      };
      state.tgt.pos = [state.target.x, 0, state.target.z];
      state.tgt.heading = state.target.heading;
      // a furrow already behind the buried body, so the first frame is mid-tunnel
      const dx = Math.cos(heading), dz = Math.sin(heading);
      for (let i = 1; i <= 10; i++) {
        push(state, { k: 'furrow', x: wx - dx * i * 1.6, z: wz - dz * i * 1.6, dx, dz, w: 2.2, depth: 0.26 });
      }
      for (const op of state.stamps) applyStamp(terrain, op);
      cursor = state.stamps.length;
      place(state, terrain, 1);
      return state;
    },
    step(state, dt, ctx) {
      const p = ctx.params;
      const wormSpeed = Math.min(12, Math.max(2, +p.wormSpeed || 7.6));
      const targetSpeed = Math.min(8, Math.max(1, +p.targetSpeed || 3.5));
      const ag = +p.aggression;   // a missing / non-numeric param falls back to 0.8 (the page's default), never NaN
      const aggression = Math.min(1, Math.max(0, Number.isFinite(ag) ? ag : 0.8));
      state.wormSpeed = wormSpeed;
      const t = state.t + dt;
      const worm = state.worm, tgt = state.tgt;

      // ---- phase
      const dist = Math.hypot(worm.pos[0] - tgt.pos[0], worm.pos[2] - tgt.pos[2]);
      let phase = state.phase;
      if (phase === 'tunnel' && t >= 4.6) { phase = 'emerge'; state.events.emerge = t; }
      if (phase === 'emerge' && t >= 7.15) { phase = 'chase'; state.events.chase = t; }
      if (phase === 'chase' && ((dist < 2.5 + aggression && t > 9.4) || t >= 13.6)) {
        phase = 'strike'; state.strikeT0 = t; state.events.strike = t;
      }
      if (phase === 'strike' && t >= state.strikeT0 + 1.65) {
        phase = 'swallow'; state.swallowT0 = t; state.events.swallow = t;
      }
      if (phase === 'swallow' && (t >= state.swallowT0 + 4.7 || t >= 20.15)) {
        phase = 'dive'; state.diveT0 = t; state.events.dive = t;
      }
      state.phase = phase;

      // ---- depth of the head
      let depth = 0;
      if (phase === 'tunnel') depth = 1;
      else if (phase === 'emerge') depth = 1 - SMOOTH((t - state.events.emerge) / 2.55);
      else if (phase === 'dive') depth = SMOOTH(Math.min(1, (t - state.diveT0) / 2.3));
      else depth = 0;

      // ---- target
      if (!state.caught) {
        let desired;
        if (phase === 'tunnel' || phase === 'emerge') {
          // graze, drifting away from the worm's half of the arena
          tgt.heading += Math.sin(t * 0.7 + tgt.pos[0]) * 0.4 * dt;
          desired = [Math.cos(tgt.heading) * 0.9, 0, Math.sin(tgt.heading) * 0.9];
        } else {
          desired = steerFlee(tgt.pos, worm.pos, targetSpeed);
          // a little weave so the chase is not a straight line
          const weave = Math.sin(t * 1.3) * targetSpeed * 0.35;
          desired[0] += -Math.sin(tgt.heading) * weave;
          desired[2] += Math.cos(tgt.heading) * weave;
        }
        if (Math.abs(tgt.pos[0]) > ARENA) desired[0] += -Math.sign(tgt.pos[0]) * targetSpeed * 1.4;
        if (Math.abs(tgt.pos[2]) > ARENA) desired[2] += -Math.sign(tgt.pos[2]) * targetSpeed * 1.4;
        integrateHeading(tgt, desired, dt, { maxSpeed: phase === 'chase' || phase === 'strike' ? targetSpeed : 1.1, maxAccel: 6, maxTurn: 1.6 });
      } else {
        // sit just ahead of the head, in the mouth
        const pull = 1 - Math.exp(-dt / 0.05);
        const mx = worm.pos[0] + Math.cos(worm.heading) * 0.36;
        const mz = worm.pos[2] + Math.sin(worm.heading) * 0.36;
        tgt.pos[0] += (mx - tgt.pos[0]) * pull;
        tgt.pos[2] += (mz - tgt.pos[2]) * pull;
        tgt.speed = 0;
        tgt.heading = worm.heading;
      }

      // ---- worm steering
      let aim, maxSpeed, maxTurn, accel;
      if (phase === 'tunnel' || phase === 'emerge') {
        // surface short of the prey, not on top of it
        const d = [tgt.pos[0] - worm.pos[0], tgt.pos[2] - worm.pos[2]];
        const L = Math.hypot(d[0], d[1]) || 1;
        aim = [tgt.pos[0] - d[0] / L * 7.5, tgt.pos[2] - d[1] / L * 7.5];
        maxSpeed = wormSpeed * (phase === 'tunnel' ? 0.62 : 0.5);
        maxTurn = 0.7; accel = 3;
      } else if (phase === 'chase') {
        const lead = Math.min(2.2, dist / Math.max(wormSpeed, 1)) * (0.35 + aggression);
        aim = [
          tgt.pos[0] + Math.cos(tgt.heading) * tgt.speed * lead,
          tgt.pos[2] + Math.sin(tgt.heading) * tgt.speed * lead,
        ];
        maxSpeed = wormSpeed * (0.9 + 0.2 * aggression);
        maxTurn = 1.15; accel = 5;
      } else if (phase === 'strike') {
        aim = [tgt.pos[0], tgt.pos[2]];
        maxSpeed = wormSpeed * 1.45;
        maxTurn = 2.6; accel = 12;
      } else if (phase === 'swallow') {
        // keep the devour moving across open sand; only bend in once a coordinate passes 13 m
        let ax = worm.pos[0] + Math.cos(worm.heading) * 8;
        let az = worm.pos[2] + Math.sin(worm.heading) * 8;
        if (Math.abs(worm.pos[0]) > 13) ax = worm.pos[0] * 0.25;
        if (Math.abs(worm.pos[2]) > 13) az = worm.pos[2] * 0.25;
        aim = [ax, az];
        maxSpeed = wormSpeed * 0.55;
        maxTurn = 0.85;
        accel = 3;
      } else {
        // dive: wheel back toward open sand so the exit furrow stays in the dunes, not on the clamp
        aim = [worm.pos[0] * 0.15, worm.pos[2] * 0.15];
        maxSpeed = wormSpeed * 0.72;
        maxTurn = 1.7;
        accel = 4;
      }
      if (Math.abs(worm.pos[0]) > ARENA + 1) aim[0] = -Math.sign(worm.pos[0]) * 4;
      if (Math.abs(worm.pos[2]) > ARENA + 1) aim[1] = -Math.sign(worm.pos[2]) * 4;
      const desired = steerSeek(worm.pos, [aim[0], 0, aim[1]], maxSpeed);
      integrateHeading(worm, desired, dt, { maxSpeed, maxAccel: accel, maxTurn });
      // stay inside the heightfield
      worm.pos[0] = vec.clamp(worm.pos[0], -22, 22);
      worm.pos[2] = vec.clamp(worm.pos[2], -22, 22);
      tgt.pos[0] = vec.clamp(tgt.pos[0], -22, 22);
      tgt.pos[2] = vec.clamp(tgt.pos[2], -22, 22);

      trail.move(worm.pos[0], worm.pos[2], depth, worm.heading);

      // catch
      const distNow = Math.hypot(worm.pos[0] - tgt.pos[0], worm.pos[2] - tgt.pos[2]);
      if (phase === 'strike' && distNow < 1.65) state.caught = true;
      if (phase === 'swallow' && !state.caught) { state.caught = true; state.snapped = true; }
      state.targetHide = state.caught && phase !== 'strike';
      state.target.caught = state.caught;

      // ---- exertion -> breath (continuous phase, so a rate change does not pop)
      const goal = phase === 'tunnel' ? 0.16
        : phase === 'emerge' ? 0.48
        : phase === 'chase' ? 0.72 + 0.1 * aggression
        : phase === 'strike' ? 1
        : phase === 'swallow' ? 0.86
        : 0.15;
      const tau = phase === 'strike' ? 0.2 : phase === 'dive' ? 1.55 : phase === 'swallow' ? 0.7 : 0.42;
      state.exertion = approach(state.exertion, goal, tau, dt);
      state.breathWeight = 1;
      state.breathRate = 9 + 9 * state.exertion;
      state.breathDepth = 0.042 + 0.058 * state.exertion;
      state.breaths += (state.breathRate / 60) * dt;

      // strike pose
      if (phase === 'strike') {
        const u = (t - state.strikeT0) / 1.65;
        state.strikeLift = Math.sin(Math.min(1, u) * Math.PI) * 2.35;
        state.gape = 0.34 + 0.66 * SMOOTH(Math.min(1, u * 1.35));
      } else if (phase === 'swallow') {
        state.strikeLift = approach(state.strikeLift, 0.15, 0.45, dt);
        state.gape = approach(state.gape, 0.5, 0.4, dt);
      } else {
        state.strikeLift = approach(state.strikeLift, 0, 0.35, dt);
        state.gape = approach(state.gape, 0.34, 0.5, dt);
      }

      // swallow bulge: spring chain chasing a lump that travels head -> tail
      let center = 0.96, amp = 0;
      if (phase === 'swallow') {
        const u = Math.min(1, (t - state.swallowT0) / 4.7);
        center = 0.97 + (0.14 - 0.97) * SMOOTH(u);
        amp = 0.62;
      } else if (phase === 'dive') {
        const u = Math.min(1, (t - state.diveT0) / 1.4);
        center = 0.14;
        amp = 0.62 * (1 - SMOOTH(u));
      }
      bulge.step(center, 0.16, amp, dt);
      state.bulgeCenter = center;
      state.bulgeAmp = amp;
      state.bulgeWidth = 0.16;
      const nodes = bulge.snapshot().amp;
      state.bulgeNodes = nodes;

      // ---- stamps (recorded; the wrapper applies them)
      state.stampAcc += dt;
      state.furrowAcc += worm.speed * dt;
      const hx = worm.pos[0], hz = worm.pos[2];
      const dirx = Math.cos(worm.heading), dirz = Math.sin(worm.heading);
      if (depth > 0.62) {
        const inhale = breathShape(state.breaths - 0.30);
        // a mound that stays readable on the exhale, and heaves with the breath
        const h = (0.78 + 0.16 * state.exertion) + (0.30 + 0.10 * state.exertion) * inhale;
        if (state.stampAcc > 0.05 || !moundRef) {
          if (moundRef) push(state, { k: 'mound', x: moundRef.x, z: moundRef.z, h: moundRef.h, r: MOUND_R, sign: -1 });
          push(state, { k: 'mound', x: hx, z: hz, h, r: MOUND_R, sign: 1 });
          moundRef = { x: hx, z: hz, h };
          state.stampAcc = 0;
        }
      } else if (moundRef) {
        push(state, { k: 'mound', x: moundRef.x, z: moundRef.z, h: moundRef.h, r: MOUND_R, sign: -1 });
        moundRef = null;
      }
      if (state.furrowAcc > 0.55) {
        state.furrowAcc = 0;
        const back = depth > 0.5 ? 2.2 : 1.4;
        const buried = depth > 0.4;
        push(state, {
          k: 'furrow',
          x: hx - dirx * back, z: hz - dirz * back, dx: dirx, dz: dirz,
          w: buried ? 2.2 : 1.5,
          depth: buried ? 0.26 : 0.12,
        });
      }
      if (!state.craterDone && phase !== 'tunnel' && depth < 0.55) {
        state.craterDone = true;
        push(state, { k: 'crater', x: hx, z: hz, r: 6.8, depth: 0.5, rim: 0.07 });
        spray(state, hx, hz, terrain.heightAt(hx, hz), 9, ctx.rng, 6.5);
      }
      if (!state.splashDone && phase === 'dive' && depth > 0.25) {
        state.splashDone = true;
        push(state, { k: 'crater', x: hx, z: hz, r: 5.2, depth: 0.26, rim: 0.05 });
        spray(state, hx, hz, terrain.heightAt(hx, hz), 8, ctx.rng, 5);
      }
      if (phase === 'dive') {
        state.stampAcc += 0; // decay on its own clock, stored in furrowAcc's neighbour
        state._decay = (state._decay || 0) + dt;
        if (state._decay > 0.1) {
          push(state, { k: 'decay', rate: 0.55, dt: state._decay });
          state._decay = 0;
        }
      }

      // particles
      for (const q of state.particles) {
        q.vy -= 9 * dt;
        q.x += q.vx * dt; q.y += q.vy * dt; q.z += q.vz * dt;
        q.life -= dt;
        const g = terrain.heightAt(q.x, q.z);
        if (q.y < g + q.r) { q.y = g + q.r; q.vy *= -0.28; q.vx *= 0.55; q.vz *= 0.55; }
      }
      if (state.particles.length) state.particles = state.particles.filter((q) => q.life > 0 && q.r > 0);

      state.now = t;
      place(state, terrain, depth);
    },
  };

  const sim = createSim((Number(seed) || 0) >>> 0, params, spec);
  // init already applied its stamps
  cursor = sim.state.stamps.length;

  function snapshotExtras() {
    return { trail: trail.snapshot(), bulge: bulge.snapshot(), moundRef: moundRef ? { ...moundRef } : null, cursor };
  }
  return {
    step(dt) {
      sim.step(dt);
      replay();
    },
    snapshot() { return { ...sim.snapshot(), ...snapshotExtras() }; },
    restore(s) {
      sim.restore(s);
      trail.restore(s.trail);
      bulge.restore(s.bulge);
      moundRef = s.moundRef ? { ...s.moundRef } : null;
      // the terrain holds log[0, cursor); a later snapshot's log extends it, so replay the rest (an earlier one: rebuild)
      if (s.cursor == null || s.cursor < cursor) { terrain.reset(); cursor = 0; }
      replay();
      cursor = sim.state.stamps.length;
    },
    get state() { return sim.state; },
    get t() { return sim.t; },
    /** Spine samples in world metres, tail -> head, layers not yet applied. */
    spine() {
      const pts = trail.polyline(SPINE_N, BODY_LENGTH);
      for (const p of pts) {
        const g = terrain.heightAt(p.x, p.z);
        p.y = spineHeight(g, p.depth, 1.15, 1.85);
        p.ground = g;
      }
      return pts;
    },
  };
}

function place(state, terrain, depth) {
  const w = state.worm, tg = state.tgt;
  const gx = terrain.heightAt(w.pos[0], w.pos[2]);
  const gy = terrain.heightAt(tg.pos[0], tg.pos[2]);
  state.head = {
    x: w.pos[0], y: spineHeight(gx, depth, 1.15, 1.85), z: w.pos[2],
    ground: gx, depth, heading: w.heading, speed: w.speed,
    dir: headingDir(w.heading),
  };
  const lift = state.phase === 'strike' ? (state.strikeLift || 0) : 0;
  state.target = {
    x: tg.pos[0], y: state.caught ? state.head.y + lift * 0.9 : gy, z: tg.pos[2],
    heading: tg.heading, speed: tg.speed,
    dir: headingDir(tg.heading),
    caught: state.caught,
    hide: state.targetHide,
  };
}

function spray(state, x, z, ground, n, rng, up) {
  for (let i = 0; i < n; i++) {
    const a = rng() * Math.PI * 2;
    const sp = 1.2 + rng() * 3.2;
    state.particles.push({
      x: x + Math.cos(a) * 0.25, y: ground + 0.2, z: z + Math.sin(a) * 0.25,
      vx: Math.cos(a) * sp, vy: up * (0.55 + rng() * 0.5), vz: Math.sin(a) * sp,
      life: 1.3 + rng() * 0.7, r: 0.07 + rng() * 0.09,
    });
  }
  if (state.particles.length > 16) state.particles.splice(0, state.particles.length - 16);
}

/** One forward run, for tuning. Not used by the page. */
export function traceChase(terrain, seconds = CHASE_DURATION, params = {}, seed = 1, dt = 1 / 120) {
  const sim = createChaseSim(seed, params, terrain);
  const rows = [];
  const n = Math.round(seconds / dt);
  let prev = sim.state.phase;
  for (let i = 0; i <= n; i++) {
    const s = sim.state;
    if (i === 0 || s.phase !== prev || i % Math.round(0.5 / dt) === 0) {
      const tg = s.target;
      rows.push({
        t: +s.t.toFixed(2), phase: s.phase,
        dist: +Math.hypot(s.head.x - tg.x, s.head.z - tg.z).toFixed(2),
        worm: [+s.head.x.toFixed(1), +s.head.z.toFixed(1)],
        target: [+tg.x.toFixed(1), +tg.z.toFixed(1)],
        ex: +s.exertion.toFixed(2), depth: +s.head.depth.toFixed(2),
        caught: s.caught, snap: s.snapped, stamps: s.stamps.length,
      });
      prev = s.phase;
    }
    if (i < n) sim.step(dt);
  }
  return rows;
}
