// The chase scene (chase/chase.implicit.js, B) with run-time A/B toggles for the world-layer performance systems:
//   ?wperf=0 per-ray terrain march off   ?wlod=0 footprint fades off (full detail at any distance)   ?wshadow=0 shadow proxies off
// Same shader for both sides of every comparison; chase/ itself is untouched.
import chase from '../chase/chase.implicit.js';
const swap = (g, a, b) => { if (!g.includes(a)) throw new Error(`chase-ab: pattern not found: ${a}`); return g.split(a).join(b); };
let glsl = chase.glsl;
glsl = swap(glsl, '(true && gWpKind', '(wperf > 0.5 && gWpKind');
glsl = swap(glsl, 'if (true && kind <= 1)', 'if (wperf > 0.5 && kind <= 1)');
glsl = swap(glsl, 'bool mapShadowOn() { return true; }', 'bool mapShadowOn() { return wshadow > 0.5; }');
glsl = swap(glsl, 'float worldFade(int i, float a, float b, bool shadowDrop) {', 'float worldFade(int i, float a, float b, bool shadowDrop) {\n  if (wlod < 0.5) return 1.0;');
// debug variants (?wdbg=1: a precomputed miss falls back to terrainSDF; 2: no slab clip; 3: budget 1000)
if (typeof process === 'undefined') {
  const dbg = new URLSearchParams(globalThis.location?.search || '').get('wdbg');
  if (dbg === '1') glsl = swap(glsl, 'if (gWpTerT > 1e8) return 1e5;', 'if (gWpTerT > 1e8) return terrainSDF(p);');
  if (dbg === '2') glsl = swap(glsl, 't0 = max(t0, min(ta, tb)); t1 = min(t1, max(ta, tb));', 't0 = max(t0, min(ta, tb));');
  if (dbg === '3') glsl = swap(glsl, 'i < 160; i++', 'i < 1000; i++');
  if (dbg === '8') glsl = swap(glsl, 'float wpTerrainSlope() { return max(max(terrainSlope(), TERRAIN_BASE_SLOPE), 1e-3); }', 'float wpTerrainSlope() { return 12.0; }');
  // 4..6: one early-miss path returns 2e9 instead and the term falls back to terrainSDF for it
  if (dbg >= '4') glsl = swap(glsl, 'if (gWpTerT > 1e8) return 1e5;', 'if (gWpTerT > 1.5e9) return terrainSDF(p); if (gWpTerT > 1e8) return 1e5;');
  if (dbg === '4') glsl = swap(glsl, '    if (t > t1) return 1e9;', '    if (t > t1) return 2e9;');
  if (dbg === '5') glsl = swap(glsl, 'if (t0 > t1) return 1e9;', 'if (t0 > t1) return 2e9;');
  if (dbg === '6') glsl = swap(glsl, 'return p0.y - terrainHeight(p0.xz) > 0.0 ? 1e9 : t0;', 'return p0.y - terrainHeight(p0.xz) > 0.0 ? 2e9 : t0;');
}
export default {
  ...chase,
  name: 'Chase (perf A/B)',
  params: {
    ...chase.params,
    wperf: { type: 'number', label: 'Terrain ray march', min: 0, max: 1, step: 1, default: 1 },
    wlod: { type: 'number', label: 'Footprint LOD', min: 0, max: 1, step: 1, default: 1 },
    wshadow: { type: 'number', label: 'Shadow proxies', min: 0, max: 1, step: 1, default: 1 },
  },
  glsl,
};
