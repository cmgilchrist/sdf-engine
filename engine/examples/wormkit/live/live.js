// Live chase probe page: the chase page itself, playing in its camera rig (default the follow view) over a time window
// ?t0=..&t1=.. (default 8..16 s: breach, chase, strike), looping, whatever tools/gpu-probe.mjs asks. The probe's free-camera,
// pause and drag-orbit are absorbed (a shield over the canvas, no-op lab.setCamMode / pause), so its still / orbit /
// orbit+anim phases all measure the live rig at the page's quality preset. Same URL switches as the chase page
// (?wkRings= ?wkLod=0 ?wkPlates=). Use: node engine/tools/gpu-probe.mjs "/examples/wormkit/live/index.html?t0=8&t1=16" (view follow).
import { createRayLab } from '../../../host/index.js';
import model from '../../chase/chase.implicit.js';
import { VIEWS } from '../../chase/views.js';

const P = new URLSearchParams(location.search);
const SHOT = P.get('shot') != null;
// kit check views, fixed relative to the worm (the chase's own cameras are the director's): head 3/4, mid-body side, tail
function rel(where) {
  return (t, ctx) => {
    const fr = ctx?.frame; const pts = fr?.sim?.spine?.(); if (!pts) return null;
    const h = pts[pts.length - 1], R = h.rest || h.r || 3;
    const at = where === 'head' ? h : pts[Math.round((pts.length - 1) * (where === 'body' ? 0.55 : 0.2))];
    const i = pts.indexOf(at), a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    let fx = b.x - a.x, fz = b.z - a.z; const l = Math.hypot(fx, fz) || 1; fx /= l; fz /= l;
    const sx = -fz, sz = fx, y = Math.max(at.y, (at.ground || 0) + R * 0.6);
    const k = where === 'head' ? [2.4, 2.6, 1.0] : [0.0, 3.6, 1.2];
    return { pos: [at.x + fx * k[0] * R + sx * k[1] * R, y + k[2] * R, at.z + fz * k[0] * R + sz * k[1] * R], target: [at.x, y, at.z], fov: 40 };
  };
}
const KITVIEWS = { wkHead: { camera: rel('head'), duration: 24 }, wkBody: { camera: rel('body'), duration: 24 }, wkTail: { camera: rel('tail'), duration: 24 } };
const t0 = +(P.get('t0') ?? 8), t1 = +(P.get('t1') ?? 16);
let wrap = false;
const lab = createRayLab({
  title: 'CHASE LIVE PROBE',
  model,
  views: { ...VIEWS, ...KITVIEWS },
  toggles: [],
  timeline: { duration: 24, animation: 'chase' },
  panel: [],
  credit: 'Sandworm model © earthtojake, MIT',
  onFrame: (ctx) => { if (ctx.t > t1 || ctx.t < t0 - 0.5) wrap = true; return model.onFrame(ctx); },
});
const setTime = lab.setTime, play = lab.play;
lab.setCamMode = () => {};
lab.pause = () => {};
lab.loop = () => {};
if (!SHOT) { setTime(t0); play(); }
(function keep() {
  if (SHOT) return;
  requestAnimationFrame(keep);
  if (wrap) { wrap = false; setTime(t0); play(); }
})();
