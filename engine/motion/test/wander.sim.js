// Test fixture: a small self-contained sim definition (PRNG-heavy: every step draws), no external state. Portable:
// steering on dmath (portableBehavior), so node and every browser give the same bits.
import { createSim } from '../sim.js';
import { portableBehavior } from '../behavior.js';

const { steerArrive, integrateHeading } = portableBehavior;

export default function defineSim({ bodies = 6 } = {}) {
  return {
    dt: 1 / 120,
    keyEvery: 0.5,
    create: (seed, params) => createSim(seed, params, {
      init(ctx) {
        return { bodies: Array.from({ length: bodies }, () => ({ pos: [ctx.rng() * 10 - 5, 0, ctx.rng() * 10 - 5], heading: ctx.rng() * 6.28, speed: 0, goal: [0, 0, 0] })) };
      },
      step(state, dt, ctx) {
        for (const b of state.bodies) {
          if (ctx.rng() < 0.01) b.goal = [ctx.rng() * 20 - 10, 0, ctx.rng() * 20 - 10];
          integrateHeading(b, steerArrive(b.pos, b.goal, ctx.params.speed || 3, 2), dt, { maxSpeed: 4, maxAccel: 3, maxTurn: 2 });
        }
      },
    }),
  };
}
