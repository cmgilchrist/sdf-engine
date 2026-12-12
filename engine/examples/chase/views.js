// Chase cameras. follow sits behind the worm, wide sees the whole hunt, director cuts between them
// on the sim's own phase times (tunnel wide, emerge into follow, swallow in profile, dive back to wide).
import { followCam } from '../../src/timeline.js';

const follow = followCam('follow', { fov: 36 });

function smooth01(t) { t = Math.min(1, Math.max(0, t)); return t * t * (3 - 2 * t); }
function ramp(t, a, b) { return smooth01((t - a) / Math.max(1e-3, b - a)); }

function wideOf(frame, t) {
  const h = frame?.state?.head, tg = frame?.state?.target;
  const phase = frame?.state?.phase || 'tunnel';
  // tunnel and dive: sit behind the head so the mound (or the splash) and the furrow lead the frame
  if (h?.dir && (phase === 'tunnel' || phase === 'dive')) {
    const fx = h.dir[0], fz = h.dir[2];
    const sx = -fz, sz = fx;
    const look = [h.x - fx * 3.2, 0.55, h.z - fz * 3.2];
    return {
      pos: [h.x - fx * 12.5 + sx * 5.5, 7.4, h.z - fz * 12.5 + sz * 5.5],
      target: look,
      fov: 36,
    };
  }
  const bury = phase === 'emerge' ? 0.72 : 0.42;
  const c = h && tg
    ? [h.x * bury + tg.x * (1 - bury), 0.55, h.z * bury + tg.z * (1 - bury)]
    : [0, 0.4, 0];
  if (h?.dir && phase === 'emerge') {
    c[0] -= h.dir[0] * 2.2;
    c[2] -= h.dir[2] * 2.2;
  }
  const a = 0.35 + (t || 0) * 0.016;
  const rad = phase === 'chase' || phase === 'strike' || phase === 'swallow' ? 17 : 12;
  const hy = phase === 'emerge' ? 7.2 : 8.6;
  return {
    pos: [c[0] + Math.cos(a) * rad, hy, c[2] + Math.sin(a) * rad * 0.78],
    target: c, fov: phase === 'emerge' ? 40 : 44,
  };
}

function lerp3(a, b, k) {
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}

/** Cuts and short blends: wide on the tunnel and the dive, follow through the breach, the chase and the swallow. */
export function directorCam(t, ctx) {
  const fr = ctx?.frame;
  const ev = fr?.state?.events || { emerge: 4.6, swallow: 14.6, dive: 19.3 };
  const wide = wideOf(fr, t);
  const fl = follow(t, ctx);
  if (!fl) return wide;
  const into = ramp(t, ev.emerge - 0.2, ev.emerge + 1.05);
  const out = ramp(t, ev.dive + 0.15, ev.dive + 1.35);
  const k = into * (1 - out);
  let pos = lerp3(wide.pos, fl.pos, k);
  const target = lerp3(wide.target, fl.target, k);
  const h = fr?.state?.head;
  const dir = h?.dir || [1, 0, 0];
  const rl = Math.hypot(dir[0], dir[2]) || 1;
  const fx = dir[0] / rl, fz = dir[2] / rl;
  const sx = -fz, sz = fx;
  // strike: flank of the raised head, so the animal sits in the open mouth
  const strike = ev.strike || (ev.swallow ? ev.swallow - 1.65 : 12.9);
  const strikeK = ramp(t, strike - 0.05, strike + 0.3) * (1 - ramp(t, (ev.swallow || 15) - 0.05, (ev.swallow || 15) + 0.2));
  if (h && strikeK > 0.001) {
    const lift = fr.state.strikeLift || 0;
    const look = [h.x + fx * 0.25, h.y + lift * 0.88, h.z + fz * 0.25];
    const cam = [look[0] + sx * 3.6 + fx * 1.6, look[1] + 0.45, look[2] + sz * 3.6 + fz * 1.6];
    pos = lerp3(pos, cam, strikeK);
    target[0] += (look[0] - target[0]) * strikeK;
    target[1] += (look[1] - target[1]) * strikeK;
    target[2] += (look[2] - target[2]) * strikeK;
  }
  // swallow: profile of the mid-body, where the bulge travels
  const sw = ev.swallow || 14.6;
  const bulgeLook = ramp(t, sw, sw + 0.35) * (1 - ramp(t, (ev.dive || 19) - 0.35, ev.dive || 19));
  if (h && bulgeLook > 0.001) {
    const back = 6.4;
    const gy = h.ground || 0;
    const look = [h.x - fx * back, Math.max(h.y, gy + 0.45) + 0.35, h.z - fz * back];
    const cam = [look[0] + sx * 8.6, look[1] + 2.6, look[2] + sz * 8.6];
    pos = lerp3(pos, cam, bulgeLook);
    target[0] += (look[0] - target[0]) * bulgeLook;
    target[1] += (look[1] - target[1]) * bulgeLook;
    target[2] += (look[2] - target[2]) * bulgeLook;
  }
  let fov = 46 + (36 - 46) * k;
  if (strikeK > 0.4) fov = 28;
  else if (bulgeLook > 0.4) fov = 50;
  return { pos, target, fov };
}

const base = { group: 'chase', duration: 24, loop: true, params: {} };

export const VIEWS = {
  follow: { ...base, pos: [-8, 3, 6], target: [0, 1, 0], fov: 36, camera: follow },
  wide: { ...base, pos: [14, 12, 16], target: [0, 0, 0], fov: 46, camera: (t, ctx) => wideOf(ctx?.frame, t) },
  director: { ...base, pos: [14, 12, 16], target: [0, 0, 0], fov: 42, camera: directorCam },
};
