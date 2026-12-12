// Test fixture: the chase example's sim as a sim DEFINITION module (simhost.js contract), so the page, a Web Worker and
// node run it through the same code. Mirrors the cache setup in examples/chase/chase.implicit.js (read-only import).
import { createTerrain } from '../../terrain/terrain.js';
import { followTracker } from '../timeline.js';

// args.chaseModule: URL of another chase-sim.js (e.g. a patched copy) to test instead of the example's
export default async function defineSim({ chaseModule = null } = {}) {
  const { createChaseSim } = await import(chaseModule || '../../examples/chase/chase-sim.js');
  const terrain = createTerrain({
    name: 'terHeight', size: [384, 384], extent: [-24, -24, 24, 24],
    base: { type: 'dunes', amp: 0.7, ripple: 0.015, scale: 1.15, y: 0 }, maxSlope: 2.2,
  });
  return {
    dt: 1 / 120,
    keyEvery: 0.5,
    terrain,
    create: (seed, params) => createChaseSim(seed, params, terrain),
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
    // state outside the snapshot that must also match: the heightfield the stamps built, and the spine the renderer reads
    // the heightfield travels with seek frames when the chase uses an engine terrain op log (sim.terrainLog)
    external: {
      snapshot: (sim) => (sim.terrainLog ? sim.terrainLog.exportState() : null),
      restore: (sim, x) => { if (x && sim.terrainLog) sim.terrainLog.importState(x); },
    },
    digest: (sim) => ({ heights: terrain.heights, spine: sim.spine() }),
  };
}
