// Determinism test cases + helpers shared by node (determinism.mjs) and the browser page (determinism.html).
import { hashValue } from '../hash.js';

export const CASES = {
  chase: { module: new URL('./chase.sim.js', import.meta.url).href, seed: 1, params: { targetSpeed: 3.5, wormSpeed: 7.6, aggression: 0.8 },
    ts: [0.5, 3.3, 4.65, 7.9, 13.6, 15.3, 17.2, 20.2, 21.0, 23.9] },
  // portable: the sim uses dmath only, so node and Chrome must agree bit for bit too
  wander: { portable: true, module: new URL('./wander.sim.js', import.meta.url).href, seed: 7, params: { speed: 3 }, ts: [0.25, 1, 2.5, 4, 7.75, 9.5, 12] },
};
// last first, then rewinds, then forward keyframe jumps
export const scrubOrder = (ts) => [ts[ts.length - 1], ts[0], ...ts.slice(Math.floor(ts.length / 2)).reverse(), ...ts.slice(1, Math.floor(ts.length / 2))];
export const frameHash = (f) => hashValue({ n: f.n, sim: f.sim, track: f.track });
export const digestHash = (def, sim) => (def.digest ? hashValue(def.digest(sim)) : null);
