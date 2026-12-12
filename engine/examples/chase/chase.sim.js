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
    base: { type: 'dunes', amp: 1.05, ripple: 0.028, scale: 1.45, y: 0, ripples: 'curved' }, maxSlope: 4.2,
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
          const tg = sim.state.target;
          const y = Math.max(h.y, (h.ground || 0) + 1.1);
          const pos = [h.x, y, h.z];
          const phase = sim.state.phase;
          const d = h.dir || [1, 0, 0];
          let look;
          if (tg && !tg.hide && (phase === 'chase' || phase === 'emerge' || phase === 'strike')) {
            const k = phase === 'strike' ? 0.35 : 0.55;
            look = [h.x + (tg.x - h.x) * k, y * 0.55 + 0.7, h.z + (tg.z - h.z) * k];
          } else {
            look = [h.x + d[0] * 5, (h.ground || 0) + 1.4, h.z + d[2] * 5];
          }
          return { pos, dir: d, look };
        },
        back: 7, up: 4.2, side: 14, lead: 4, lookUp: 1.1, smooth: 0.32,
        ground: (x, z) => terrain.heightAt(x, z),
      }),
    },
    // the heightfield and the spine must match too (determinism tests)
    digest: (sim) => ({ heights: terrain.heights, spine: sim.spine() }),
  };
}
