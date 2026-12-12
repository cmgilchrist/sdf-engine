// Behaviour (engine/motion): steering on the horizontal plane (y ignored) + rate-limited integration. Pure functions,
// deterministic; used inside fixed-step sims (sim.js). The plain exports use Math (bit-identical to the original chase
// code); portableBehavior uses dmath, for sims that must give the same bits in node and in a browser (see dmath.js).
import { vec } from './vec.js';
import { dmath } from './dmath.js';

export function createBehavior(M = Math) {
  /** Desired velocity toward a point, limited to maxSpeed. */
  function steerSeek(pos, target, maxSpeed) {
    const d = [target[0] - pos[0], 0, target[2] - pos[2]];
    const l = M.hypot(d[0], d[2]) || 1;
    return [d[0] / l * maxSpeed, 0, d[2] / l * maxSpeed];
  }
  /** Desired velocity away from a point. */
  function steerFlee(pos, from, maxSpeed) {
    return steerSeek(from, pos, maxSpeed);
  }
  /**
   * Arrive: full speed outside `slow`, linearly down to 0 at the point.
   * Returns the desired velocity.
   */
  function steerArrive(pos, target, maxSpeed, slow = 2) {
    const d = [target[0] - pos[0], 0, target[2] - pos[2]];
    const l = M.hypot(d[0], d[2]);
    if (l < 1e-4) return [0, 0, 0];
    const sp = maxSpeed * vec.clamp(l / M.max(slow, 1e-3), 0, 1);
    return [d[0] / l * sp, 0, d[2] / l * sp];
  }

  /**
   * Integrate a heading-locked body. `desired` is a world velocity; speed and yaw are rate-limited.
   * body: { pos:[x,y,z], heading, speed } (y is left to the caller). Returns nothing; mutates body.
   */
  function integrateHeading(body, desired, dt, { maxSpeed = 4, maxAccel = 3, maxTurn = 1 } = {}) {
    const want = M.hypot(desired[0], desired[2]);
    const targetSpeed = M.min(maxSpeed, want);
    const accel = vec.clamp(targetSpeed - body.speed, -maxAccel * dt, maxAccel * dt);
    body.speed = M.max(0, body.speed + accel);
    if (want > 1e-3) {
      const aim = M.atan2(desired[2], desired[0]);
      const turn = vec.clamp(vec.wrap(aim - body.heading), -maxTurn * dt, maxTurn * dt);
      body.heading += turn;
    }
    body.pos[0] += M.cos(body.heading) * body.speed * dt;
    body.pos[2] += M.sin(body.heading) * body.speed * dt;
  }

  /** Exponential smoothing: x += (goal - x) (1 - exp(-dt / tau)). */
  function approach(x, goal, tau, dt) {
    if (!(tau > 1e-4)) return goal;
    return x + (goal - x) * (1 - M.exp(-dt / tau));
  }
  return { steerSeek, steerFlee, steerArrive, integrateHeading, approach };
}

export const { steerSeek, steerFlee, steerArrive, integrateHeading, approach } = createBehavior(Math);
export const portableBehavior = createBehavior(dmath);
