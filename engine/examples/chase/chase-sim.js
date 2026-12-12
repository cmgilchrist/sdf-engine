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
import { createTrail, headingDir } from '../../motion/index.js';
import { createBulgeChain, breathShape } from '../../motion/index.js';
import { mound } from '../../terrain/index.js';

export const CHASE_DURATION = 24;
export const BODY_LENGTH = 22;
export const SPINE_N = 24;
// A scaled bodyRadius ballooned toward the head and read as a short fat cone.
// The chase tube stays near 2.05 m (tail taper and a lip ease only) so plate
// rings read along the length. WORM_SCALE stays exported; the tube does not use it.
export const WORM_SCALE = 8;
const WORM_R = 2.05;
export function wormRadius(arc01) {
  const a = Math.min(1, Math.max(0, arc01));
  if (a < 0.08) {
    const u = a / 0.08;
    const s = u * u * (3 - 2 * u);
    return WORM_R * (0.86 + 0.14 * s);
  }
  if (a > 0.92) {
    const u = (a - 0.92) / 0.08;
    const s = u * u * (3 - 2 * u);
    return WORM_R * (1 - 0.04 * s);
  }
  return WORM_R;
}

// Quintic smootherstep: zero slope and curvature at the ends.
function smoother01(t) {
  t = Math.min(1, Math.max(0, t));
  return t * t * t * (t * (t * 6 - 15) + 10);
}

const ARENA = 18;          // keep the animals inside the dunes
const MOUND_R = 7.6;       // a heave the shot can read, slope stays under the terrain cap
const SMOOTH = (t) => { t = Math.min(1, Math.max(0, t)); return t * t * (3 - 2 * t); };

// Depth 0: belly in the sand. Depth 1: the section is under the dune.
// lift is the surfacing arch. It is zero at the head, so state.head.y matches the drawn head.
function centreY(ground, depth, r, lift = 0) {
  const d = Math.min(1, Math.max(0, depth));
  const u = SMOOTH(d);
  const surface = ground + 0.06 + r * 0.84;
  const buried = ground - r * 1.05;
  const arch = Math.sin(Math.PI * (1 - d)) * (0.22 + 0.05 * r);
  return surface * (1 - u) + buried * u + arch + lift;
}

// Vertical sine behind the head. A 1 m arch on a 14 m wave, added to the dune
// slope, bent tighter than 1.5 radii and the plates fold. 18 m and 0.95 m,
// on ground smoothed over 4.5 m, stays clear of that and still lifts a crest.
// Tunnel stays flat; the mound is the only tell.
const ARCH_LAM = 18;
function archAmp(phase, headD) {
  const up = 1 - smoother01(headD);
  if (phase === 'tunnel') return 0;
  if (phase === 'emerge') return 0.7 * up;
  if (phase === 'dive') return 0.35 * up;
  if (phase === 'swallow') return 0.32 * up;
  if (phase === 'chase' || phase === 'strike') return 0.95 * up;
  return 0;
}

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
    if (lat >= 1 || along >= 1.15) return hOld;
    const side = SMOOTH(1 - lat);
    const alongW = along <= 0.45 ? 1 : SMOOTH(1 - (along - 0.45) / 0.7);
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
      const wx = -6.2 + j(0.2), wz = -5.4 + j(0.2);
      const heading = 0.62 + j(0.03);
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
        gape: 0.12,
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
        events: { tunnel: 0, emerge: 3.0, chase: 5.4, strike: 12.2, swallow: 14.05, dive: 18.55 },
        particles: [],
        furrowAcc: 0,
        stampAcc: 0,
        head: { x: wx, y: 0, z: wz, ground: 0, depth: 1, heading, speed: 0, dir: headingDir(heading) },
        target: {
          x: wx + Math.cos(heading) * 9 + j(0.2), y: 0,
          z: wz + Math.sin(heading) * 9 + j(0.2),
          heading, speed: 0.6, dir: headingDir(heading), caught: false,
        },
        worm: { pos: [wx, 0, wz], heading, speed: 0 },
        tgt: { pos: [0, 0, 0], heading: 0.15, speed: 0.6 },
      };
      state.tgt.pos = [state.target.x, 0, state.target.z];
      state.tgt.heading = state.target.heading;
      // a furrow already behind the buried body, so the first frame is mid-tunnel
      const dx = Math.cos(heading), dz = Math.sin(heading);
      const h0 = 2.4;
      push(state, { k: 'mound', x: wx, z: wz, h: h0, r: MOUND_R, sign: 1 });
      moundRef = { x: wx, z: wz, h: h0 };
      for (let i = 0; i < 6; i++) {
        const back = MOUND_R + 4.4 + i * 2.2;
        push(state, { k: 'furrow', x: wx - dx * back, z: wz - dz * back, dx, dz, w: 3.4, depth: 0.42 });
      }
      for (const op of state.stamps) applyStamp(terrain, op);
      cursor = state.stamps.length;
      place(state, terrain, 1);
      return state;
    },
    step(state, dt, ctx) {
      const p = ctx.params;
      const num = (v, d) => (Number.isFinite(+v) ? +v : d);
      const wormSpeed = Math.min(12, Math.max(2, num(p.wormSpeed, 7.6)));
      const targetSpeed = Math.min(8, Math.max(1, num(p.targetSpeed, 3.5)));
      const aggression = Math.min(1, Math.max(0, num(p.aggression, 0.8)));
      state.wormSpeed = wormSpeed;
      const t = state.t + dt;
      const worm = state.worm, tgt = state.tgt;

      // ---- phase
      const dist = Math.hypot(worm.pos[0] - tgt.pos[0], worm.pos[2] - tgt.pos[2]);
      let phase = state.phase;
      // tunnel is short (~3 s). The strike is held until ~12 s so the chase reads, then a lunge.
      if (phase === 'tunnel' && t >= 3.0) { phase = 'emerge'; state.events.emerge = t; }
      if (phase === 'emerge' && t >= 5.4) { phase = 'chase'; state.events.chase = t; }
      if (phase === 'chase' && t >= 12.2) {
        phase = 'strike'; state.strikeT0 = t; state.events.strike = t;
      }
      if (phase === 'strike' && t >= state.strikeT0 + 1.85) {
        phase = 'swallow'; state.swallowT0 = t; state.events.swallow = t;
      }
      if (phase === 'swallow' && (t >= state.swallowT0 + 4.5 || t >= 18.7)) {
        phase = 'dive'; state.diveT0 = t; state.events.dive = t;
      }
      state.phase = phase;

      // ---- depth of the head
      let depth = 0;
      if (phase === 'tunnel') depth = 1;
      else if (phase === 'emerge') depth = 1 - SMOOTH((t - state.events.emerge) / 1.7);
      else if (phase === 'dive') depth = SMOOTH(Math.min(1, (t - state.diveT0) / 2.1));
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
          const weave = Math.sin(t * 0.7) * targetSpeed * 0.12;
          desired[0] += -Math.sin(tgt.heading) * weave;
          desired[2] += Math.cos(tgt.heading) * weave;
        }
        if (Math.abs(tgt.pos[0]) > ARENA) desired[0] += -Math.sign(tgt.pos[0]) * targetSpeed * 0.6;
        if (Math.abs(tgt.pos[2]) > ARENA) desired[2] += -Math.sign(tgt.pos[2]) * targetSpeed * 0.6;
        integrateHeading(tgt, desired, dt, { maxSpeed: phase === 'chase' || phase === 'strike' ? targetSpeed : 1.1, maxAccel: 4, maxTurn: phase === 'chase' ? 0.45 : 0.8 });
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
        aim = [tgt.pos[0] - d[0] / L * 6.2, tgt.pos[2] - d[1] / L * 6.2];
        maxSpeed = wormSpeed * (phase === 'tunnel' ? 0.26 : 0.18);
        maxTurn = 0.35; accel = 2.2;
      } else if (phase === 'chase') {
        const lead = Math.min(2.2, dist / Math.max(wormSpeed, 1)) * (0.35 + aggression);
        aim = [
          tgt.pos[0] + Math.cos(tgt.heading) * tgt.speed * lead,
          tgt.pos[2] + Math.sin(tgt.heading) * tgt.speed * lead,
        ];
        // stay a few metres behind until the strike, so the follow shot has both animals
        maxSpeed = targetSpeed * (1.04 + 0.08 * aggression);
        maxTurn = 0.34; accel = 3.5;
      } else if (phase === 'strike') {
        aim = [tgt.pos[0], tgt.pos[2]];
        maxSpeed = wormSpeed * 1.05;
        maxTurn = 0.62; accel = 8;
      } else if (phase === 'swallow') {
        // keep the devour moving across open sand; only bend in once a coordinate passes 13 m
        let ax = worm.pos[0] + Math.cos(worm.heading) * 8;
        let az = worm.pos[2] + Math.sin(worm.heading) * 8;
        if (Math.abs(worm.pos[0]) > 13) ax = worm.pos[0] * 0.25;
        if (Math.abs(worm.pos[2]) > 13) az = worm.pos[2] * 0.25;
        aim = [ax, az];
        maxSpeed = wormSpeed * 0.55;
        maxTurn = 0.4;
        accel = 3;
      } else {
        // dive: wheel back toward open sand so the exit furrow stays in the dunes, not on the clamp
        aim = [worm.pos[0] * 0.15, worm.pos[2] * 0.15];
        maxSpeed = wormSpeed * 0.72;
        maxTurn = 0.55;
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
      // the head is several metres across; stage the catch once the lunge has reached, or a short beat into the strike
      const reach = wormRadius(1) * 0.95;
      if (phase === 'strike' && (distNow < reach || (t - state.strikeT0) > 0.42)) state.caught = true;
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
      // idle near the sandworm's 10 / 0.04; the chase is about twice as fast and deeper, so the plates move
      state.breathRate = 8 + 18 * state.exertion;
      state.breathDepth = 0.046 + 0.10 * state.exertion;
      state.breaths += (state.breathRate / 60) * dt;

      // strike pose
      if (phase === 'strike') {
        const u = (t - state.strikeT0) / 1.85;
        const rear = 1.4 + wormRadius(1) * 0.85;
        state.strikeLift = Math.sin(Math.min(1, u) * Math.PI) * rear;
        state.gape = 0.2 + 0.8 * SMOOTH(Math.min(1, u * 2.6));
      } else if (phase === 'swallow') {
        state.strikeLift = approach(state.strikeLift, 0.35, 0.5, dt);
        state.gape = approach(state.gape, 0.22, 0.45, dt);
      } else if (phase === 'chase') {
        // open to the sculpture maw so rim and teeth read while it runs
        state.strikeLift = approach(state.strikeLift, 0, 0.4, dt);
        state.gape = approach(state.gape, 0.50, 0.55, dt);
      } else if (phase === 'emerge') {
        state.strikeLift = approach(state.strikeLift, 0, 0.4, dt);
        state.gape = approach(state.gape, 0.36, 0.55, dt);
      } else {
        state.strikeLift = approach(state.strikeLift, 0, 0.4, dt);
        state.gape = approach(state.gape, 0.12, 0.55, dt);
      }

      // swallow bulge: spring chain chasing a lump that travels head -> tail
      let center = 0.96, amp = 0;
      if (phase === 'swallow') {
        const u = Math.min(1, (t - state.swallowT0) / 4.5);
        center = 0.96 + (0.12 - 0.96) * SMOOTH(u);
        amp = wormRadius(0.55) * 0.82;
      } else if (phase === 'dive') {
        const u = Math.min(1, (t - state.diveT0) / 1.3);
        center = 0.12;
        amp = wormRadius(0.2) * 0.82 * (1 - SMOOTH(u));
      }
      bulge.step(center, 0.14, amp, dt);
      state.bulgeCenter = center;
      state.bulgeAmp = amp;
      state.bulgeWidth = 0.14;
      const nodes = bulge.snapshot().amp;
      state.bulgeNodes = nodes;

      // ---- stamps (recorded; the wrapper applies them)
      state.stampAcc += dt;
      state.furrowAcc += worm.speed * dt;
      const hx = worm.pos[0], hz = worm.pos[2];
      const dirx = Math.cos(worm.heading), dirz = Math.sin(worm.heading);
      if (depth > 0.62) {
        const inhale = breathShape(state.breaths - 0.30);
        // tall enough to read up close, and the breath is a heave, not a flicker
        const h = 2.15 + 1.15 * inhale;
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
        // Surfaced belly needs a seat. A rim here stood proud of the flank and the dune cut through it.
        const buried = depth >= 0.40;
        const back = buried ? MOUND_R + 4.4 : 5.5;
        push(state, {
          k: 'furrow',
          x: hx - dirx * back, z: hz - dirz * back, dx: dirx, dz: dirz,
          w: buried ? 3.3 : wormRadius(0.5) * 1.2,
          depth: buried ? 0.48 : 0.30,
        });
      }
      if (!state.craterDone && phase !== 'tunnel' && depth < 0.55) {
        state.craterDone = true;
        push(state, { k: 'crater', x: hx, z: hz, r: 8.4, depth: 0.72, rim: 0 });
        spray(state, hx, hz, terrain.heightAt(hx, hz), ctx.rng, 9, wormRadius(1));
      }
      if (!state.splashDone && phase === 'dive' && depth > 0.22) {
        state.splashDone = true;
        push(state, { k: 'crater', x: hx, z: hz, r: 7.2, depth: 0.4, rim: 0 });
        spray(state, hx, hz, terrain.heightAt(hx, hz), ctx.rng, 7.5, wormRadius(1));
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
        q.life -= dt;
        const fade = Math.max(0, q.life) / (q.life0 || 1);
        if (q.dust) {
          q.vy -= 1.6 * dt;
          const drag = Math.exp(-0.5 * dt);
          q.vx *= drag; q.vz *= drag;
          q.r = (q.r0 || 0.04) * fade;
        } else {
          q.vy -= 11 * dt;
          // shrink across the whole arc so a landed grain does not sit there as a ball
          q.r = (q.r0 || q.r) * (0.2 + 0.8 * fade);
        }
        q.x += q.vx * dt; q.y += q.vy * dt; q.z += q.vz * dt;
        const g = terrain.heightAt(q.x, q.z);
        if (q.y < g + q.r) { q.y = g + q.r; q.vy *= -0.18; q.vx *= 0.4; q.vz *= 0.4; }
        if (q.r > 0.10) q.r = 0.10;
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
      if (s.cursor == null || s.cursor < cursor) { terrain.reset(); cursor = 0; }
      replay();
      cursor = sim.state.stamps.length;
    },
    get state() { return sim.state; },
    get t() { return sim.t; },
    /** Spine samples in world metres, tail -> head, layers not yet applied. */
    spine() {
      const pts = trail.polyline(SPINE_N, BODY_LENGTH);
      const headD = pts.length ? pts[pts.length - 1].depth : 0;
      const phase = sim.state.phase;
      // The trail keeps the rear at depth 1 after the head has surfaced, which
      // left only a stub above the sand. Chase, strike and swallow hold the
      // whole body in a shallow pose. Emerge and dive follow how far the head is up.
      let pose = 0;
      if (phase === 'chase' || phase === 'strike' || phase === 'swallow') pose = 1;
      else if (phase === 'emerge' || phase === 'dive') pose = 1 - smoother01(headD);
      const amp = archAmp(phase, headD);
      const raw = new Array(pts.length);
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const behind = (1 - p.arc) * BODY_LENGTH;
        // A short rise folds a tube this thick, so the head's depth is spread back.
        const k = smoother01(Math.min(1, behind / 12));
        const trailSpread = headD + (p.depth - headD) * k;
        raw[i] = trailSpread * (1 - pose) + 0.06 * pose;
        p.rest = wormRadius(p.arc);
        p.ground = terrain.heightAt(p.x, p.z);
      }
      const sm = new Array(pts.length);
      const SIG = 2.5;
      for (let i = 0; i < pts.length; i++) {
        let acc = 0, wsum = 0;
        for (let j = 0; j < pts.length; j++) {
          const ds = (pts[j].arc - pts[i].arc) * BODY_LENGTH;
          const w = Math.exp(-0.5 * (ds / SIG) * (ds / SIG));
          acc += raw[j] * w;
          wsum += w;
        }
        sm[i] = acc / wsum;
      }
      // When the pose is buried, keep the head sample on the trail head depth.
      const corr = (sm.length ? headD - sm[sm.length - 1] : 0);
      // Ripples and a dune crease are sharper than the tube. The centreline follows
      // a smoothed ground so those creases do not fold the plates. The arch is not smoothed.
      const groundSm = new Array(pts.length);
      const GSIG = 4.5;
      for (let i = 0; i < pts.length; i++) {
        let acc = 0, wsum = 0;
        for (let j = 0; j < pts.length; j++) {
          const ds = (pts[j].arc - pts[i].arc) * BODY_LENGTH;
          const w = Math.exp(-0.5 * (ds / GSIG) * (ds / GSIG));
          acc += pts[j].ground * w;
          wsum += w;
        }
        groundSm[i] = acc / wsum;
      }
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const behind = (1 - p.arc) * BODY_LENGTH;
        const d = Math.min(1, Math.max(0, sm[i] + corr * Math.exp(-0.5 * (behind / SIG) * (behind / SIG))));
        p.depth = d;
        const lift = amp * Math.sin((2 * Math.PI * behind) / ARCH_LAM);
        p.y = centreY(groundSm[i], d, p.rest, lift);
      }
      return pts;
    },
    heightAt(x, z) { return terrain.heightAt(x, z); },
  };
}

function place(state, terrain, depth) {
  const w = state.worm, tg = state.tgt;
  const gx = terrain.heightAt(w.pos[0], w.pos[2]);
  const gy = terrain.heightAt(tg.pos[0], tg.pos[2]);
  const hr = wormRadius(1);
  state.head = {
    x: w.pos[0], y: centreY(gx, depth, wormRadius(1)), z: w.pos[2],
    ground: gx, depth, heading: w.heading, speed: w.speed,
    dir: headingDir(w.heading), radius: hr,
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

const SPRAY_CAP = 72;

function spray(state, x, z, ground, rng, up, radius) {
  const R = Math.max(1.2, radius || 3);
  const puff = (o) => state.particles.push(o);
  // grains outside the hide, so the burst is not buried in the body
  for (let i = 0; i < 56; i++) {
    const a = rng() * Math.PI * 2;
    const rad = R * (1.05 + rng() * 0.9);
    const sp = 4 + rng() * 7;
    const r = 0.02 + rng() * 0.07;
    const life = 1.5 + rng() * 1.4;
    const out = 0.55 + rng() * 0.6;
    puff({
      x: x + Math.cos(a) * rad, y: ground + 0.35 + rng() * 0.9, z: z + Math.sin(a) * rad,
      vx: Math.cos(a) * sp * out, vy: up * (0.40 + rng() * 0.5), vz: Math.sin(a) * sp * out,
      life, life0: life, r, r0: r, dust: 0,
    });
  }
  for (let i = 0; i < 16; i++) {
    const a = rng() * Math.PI * 2;
    const rad = R * (1.05 + rng() * 0.9);
    const r = 0.025 + rng() * 0.04;
    const life = 2.2 + rng() * 1.6;
    puff({
      x: x + Math.cos(a) * rad, y: ground + 0.5 + rng() * 0.7, z: z + Math.sin(a) * rad,
      vx: Math.cos(a) * (0.7 + rng() * 1.1), vy: up * (0.16 + rng() * 0.18), vz: Math.sin(a) * (0.7 + rng() * 1.1),
      life, life0: life, r, r0: r, dust: 1,
    });
  }
  if (state.particles.length > SPRAY_CAP) state.particles.splice(0, state.particles.length - SPRAY_CAP);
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
