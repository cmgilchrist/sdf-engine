// engine/kinematics: URDF + JSON-mirror loading, joint chains with limits, forward kinematics and
// per-link matrix packing. No renderer dependency (runs in pages, workers and node).
export * as mat4 from './mat4.js';
export { KinematicChain, chainFromJSON } from './chain.js';
export { parseURDF, chainFromURDF } from './urdf.js';
import { chainFromJSON } from './chain.js';
import { chainFromURDF } from './urdf.js';

/**
 * Load a chain from `<base>kinematics.json` (preferred) or `<base>kinematics.urdf`.
 * @param {string|((name:string)=>Promise<Response>)} base  folder URL or a fetch-like resolver
 * @returns {Promise<{chain, source:'json'|'urdf', data}|null>}
 */
export async function loadKinematics(base, opts = {}) {
  const get = typeof base === 'function' ? base : (name) => fetch(base + name);
  try {
    const r = await get('kinematics.json');
    if (r && r.ok) { const data = await r.json(); return { chain: chainFromJSON(data, opts), source: 'json', data }; }
  } catch { /* absent */ }
  try {
    const r = await get('kinematics.urdf');
    if (r && r.ok) { const data = await r.text(); return { chain: chainFromURDF(data, opts), source: 'urdf', data }; }
  } catch { /* absent */ }
  return null;
}
