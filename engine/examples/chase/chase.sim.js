// Chase sim DEFINITION (engine/motion simhost contract): the page, a Web Worker (engine/motion/sim.worker.js), node tests
// and offline video all build the sim from this module, so the frame at step n is identical everywhere.
// def.terrain is this thread's heightfield: the sim stamps it, the page renders it.
import { createTerrain } from '../../terrain/index.js';
import { followTracker } from '../../motion/index.js';
import { createChaseSim } from './chase-sim.js';

// args.chaseModule: URL of another chase-sim.js (e.g. a patched copy under test) instead of ./chase-sim.js
export default async function defineChaseSim({ chaseModule = null } = {}) {
  const create = chaseModule ? (await import(chaseModule)).createChaseSim : createChaseSim;
  const terrain = createTerrain({
    name: 'terHeight', size: [384, 384], extent: [-24, -24, 24, 24],
    base: { type: 'dunes', amp: 0.7, ripple: 0.015, scale: 1.15, y: 0 }, maxSlope: 2.2,
  });
  return {
    dt: 1 / 120,
    keyEvery: 0.5,
    terrain,
    create: (seed, params) => create(seed, params, terrain),
    trackers: {
      follow: followTracker({
        of: (sim) => {
          const h = sim.state.head;
          const y = Math.max(h.y, h.ground + 0.5);
          return { pos: [h.x, y + 0.35, h.z], dir: h.dir };
        },
        back: 9.2, up: 4.0, side: 3.6, lead: 3.8, lookUp: 0.55, smooth: 0.3,
        ground: (x, z) => terrain.heightAt(x, z),
      }),
    },
    // the heightfield and the spine must match too (determinism tests)
    digest: (sim) => ({ heights: terrain.heights, spine: sim.spine() }),
  };
}
