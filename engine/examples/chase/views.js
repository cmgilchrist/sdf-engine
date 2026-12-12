// Chase camera is a close 3/4-front so the prey stays at least 1/8 of the frame height
// and the lip overhang and tooth ring read in silhouette, not as a side-on log.
// Chase cameras. follow sits on the tracker (worm and prey). wide is the low mound
// on the tunnel and the dive, and an orbit of the pair otherwise. director crossfades
// on the sim event times: mound, breach into follow, mouth, bulge profile, splash.
import { followCam } from '../../motion/index.js';

const follow = followCam('follow', { fov: 50 });

const SAFE = { pos: [14, 8, 16], target: [0, 1, 0], fov: 42 };

function smooth01(u) {
  const t = Math.min(1, Math.max(0, u));
  return t * t * (3 - 2 * t);
}
function ramp(t, a, b) {
  return smooth01((t - a) / Math.max(1e-4, b - a));
}
function lerp(a, b, k) { return a + (b - a) * k; }
function lerp3(a, b, k) {
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}
function blend(a, b, k) {
  if (k <= 0) return a;
  if (k >= 1) return b;
  return { pos: lerp3(a.pos, b.pos, k), target: lerp3(a.target, b.target, k), fov: lerp(a.fov, b.fov, k) };
}

// Horizontal travel basis, plus the full unit dir (mouth axis when the head rears).
function basis(dir) {
  const d = dir && (dir[0] || dir[1] || dir[2]) ? dir : [1, 0, 0];
  const len = Math.hypot(d[0], d[1], d[2]) || 1;
  let hx = d[0], hz = d[2];
  const hl = Math.hypot(hx, hz);
  if (hl < 1e-4) { hx = 1; hz = 0; }
  else { hx /= hl; hz /= hl; }
  return { dx: d[0] / len, dy: d[1] / len, dz: d[2] / len, fx: hx, fz: hz, sx: -hz, sz: hx };
}

function sandY(frame, x, z, fallback) {
  const fn = frame?.sim?.heightAt;
  const y = fn ? fn(x, z) : fallback;
  return Number.isFinite(y) ? y : (fallback || 0);
}

// Behind the mound and off to the side, elevated, looking forward along the heading.
function lowMound(h, prey, frame) {
  const b = basis(h.dir);
  const px = prey && Number.isFinite(prey.x) ? prey.x : h.x + b.fx * 10;
  const pz = prey && Number.isFinite(prey.z) ? prey.z : h.z + b.fz * 10;
  const back = 18, side = 14;
  const x = h.x - b.fx * back + b.sx * side;
  const z = h.z - b.fz * back + b.sz * side;
  const gy = sandY(frame, x, z, h.ground || 0);
  const my = sandY(frame, h.x, h.z, h.ground || 0);
  return {
    pos: [x, gy + 4.6, z],
    target: [h.x * 0.55 + px * 0.45, my + 0.9, h.z * 0.55 + pz * 0.45],
    fov: 50,
  };
}

// Pulled back so the emerging head, the spray and the prey ahead share the frame.
function breachCam(h, prey, frame) {
  const b = basis(h.dir);
  const R = Number.isFinite(h.radius) ? h.radius : 3.2;
  const px = prey && Number.isFinite(prey.x) ? prey.x : h.x + b.fx * 8;
  const pz = prey && Number.isFinite(prey.z) ? prey.z : h.z + b.fz * 8;
  const x = h.x - b.fx * (R * 3.6) + b.sx * (R * 5.2);
  const z = h.z - b.fz * (R * 3.6) + b.sz * (R * 5.2);
  const gy = sandY(frame, x, z, h.ground || 0);
  const look = [
    h.x * 0.62 + px * 0.38,
    Math.max(h.y, sandY(frame, h.x, h.z, 0) + R * 0.25),
    h.z * 0.62 + pz * 0.38,
  ];
  return { pos: [x, gy + R * 1.35, z], target: look, fov: 48 };
}

// 3/4-front, ahead of the lip. fov 38 and 0.88*distMax keep a 1.20 m prey over 1/8 frame height.
function chaseCam(h, prey, frame) {
  const b = basis(h.dir);
  const R = Number.isFinite(h.radius) ? h.radius : 2.05;
  const ground = Number.isFinite(h.ground) ? h.ground : 0;
  const px = prey && Number.isFinite(prey.x) ? prey.x : h.x + b.fx * 8;
  const pz = prey && Number.isFinite(prey.z) ? prey.z : h.z + b.fz * 8;
  const chestY = sandY(frame, px, pz, ground) + 0.6;
  const mouthY = Number.isFinite(h.y) ? h.y : ground + R * 0.4;
  const mouthX = h.x + b.fx * (R * 0.8);
  const mouthZ = h.z + b.fz * (R * 0.8);

  const fov = 38;
  const vf = 2 * Math.atan(Math.tan((fov * Math.PI) / 360) * (9 / 16));
  const distMax = 1.20 / (0.15 * 2 * Math.tan(vf / 2));
  const dist = 0.88 * distMax;

  // 54° off forward, on the prey's side: ahead of the head, looking back at the mouth.
  const lat = (px - h.x) * b.sx + (pz - h.z) * b.sz;
  const sideSign = lat < 0 ? -1 : 1;
  const ang = 54 * Math.PI / 180;
  const rx = b.fx * Math.cos(ang) + b.sx * Math.sin(ang) * sideSign;
  const rz = b.fz * Math.cos(ang) + b.sz * Math.sin(ang) * sideSign;

  const place = (camY) => {
    const dy = camY - chestY;
    const horiz = Math.sqrt(Math.max(0.25, dist * dist - dy * dy));
    const qx = px - h.x;
    const qz = pz - h.z;
    const proj = rx * qx + rz * qz;
    const approach2 = Math.max(0, qx * qx + qz * qz - proj * proj);
    let x;
    let z;
    if (approach2 <= horiz * horiz) {
      const t = proj + Math.sqrt(Math.max(0, horiz * horiz - approach2));
      x = h.x + rx * t;
      z = h.z + rz * t;
    } else {
      x = h.x + rx * proj;
      z = h.z + rz * proj;
      const vx = px - x;
      const vz = pz - z;
      const vd = Math.hypot(vx, vz) || 1;
      x += (vx / vd) * (vd - horiz);
      z += (vz / vd) * (vd - horiz);
    }
    const ahead = (x - h.x) * b.fx + (z - h.z) * b.fz;
    if (ahead < 0.8 * R) {
      const push = 0.8 * R - ahead;
      x += b.fx * push;
      z += b.fz * push;
    }
    return [x, z];
  };

  let camY = Math.max(ground + 1.6, mouthY * 0.25);
  let [x, z] = place(camY);
  let gy = sandY(frame, x, z, ground);
  const lifted = Math.max(gy + 1.6, mouthY * 0.25);
  if (Math.abs(lifted - camY) > 0.05) {
    camY = lifted;
    [x, z] = place(camY);
    gy = sandY(frame, x, z, ground);
    camY = Math.max(gy + 1.6, mouthY * 0.25);
  } else {
    camY = lifted;
  }

  const look = [
    px + (mouthX - px) * 0.65,
    chestY + (mouthY - chestY) * 0.65,
    pz + (mouthZ - pz) * 0.65,
  ];
  return { pos: [x, camY, z], target: look, fov };
}

// Further back and to the side; aim a few metres along the body so the dive and the spray both read.
function diveWide(h, frame) {
  const b = basis(h.dir);
  const x = h.x - b.fx * 16 + b.sx * 12;
  const z = h.z - b.fz * 16 + b.sz * 12;
  const gy = sandY(frame, x, z, h.ground || 0);
  const back = 4;
  return {
    pos: [x, gy + 5.5, z],
    target: [h.x - b.fx * back, gy + 2.2, h.z - b.fz * back],
    fov: 48,
  };
}

function orbitPair(h, prey, t) {
  const gy = h.ground || 0;
  const py = prey && Number.isFinite(prey.y) ? prey.y : gy + 0.9;
  const c = prey
    ? [(h.x + prey.x) * 0.5, Math.max(gy + 0.8, (h.y + py) * 0.5), (h.z + prey.z) * 0.5]
    : [h.x, Math.max(h.y, gy + 0.8), h.z];
  const a = 0.4 + (t || 0) * 0.035;
  const rad = 16;
  return {
    pos: [c[0] + Math.cos(a) * rad, gy + 7, c[2] + Math.sin(a) * rad],
    target: c,
    fov: 46,
  };
}

function wideOf(frame, t) {
  const h = frame?.state?.head;
  if (!h?.dir) return SAFE;
  const phase = frame.state?.phase || 'tunnel';
  if (phase === 'tunnel') return lowMound(h, frame.state?.target, frame);
  if (phase === 'dive') return diveWide(h, frame);
  return orbitPair(h, frame.state?.target, t);
}

// Front three-quarter into the open mouth. Strike lift lives on the deformed spine,
// not in state.head.y, so the look point has to add it or the lens stares at the sand.
function strikeCam(h, state) {
  const b = basis(h.dir);
  const R = Number.isFinite(h.radius) ? h.radius : 3;
  const lift = Number.isFinite(state?.strikeLift) ? state.strikeLift : 0;
  const look = [h.x + b.fx * (R * 0.06), h.y + lift, h.z + b.fz * (R * 0.06)];
  const fwd = R * 0.9 + 2.2;
  const side = R * 0.55;
  return {
    pos: [
      look[0] + b.fx * fwd + b.sx * side,
      look[1] + R * 0.22,
      look[2] + b.fz * fwd + b.sz * side,
    ],
    target: look,
    fov: 32,
  };
}

// Whole spine in frame, bulge near the middle. Side distance fits a ~22 m chord at fov 46.
function swallowCam(h, state, frame) {
  const bulge = Number.isFinite(state?.bulgeCenter) ? state.bulgeCenter : 0.6;
  const pts = frame?.sim?.spine?.() || [];
  const tail = pts.length ? pts[0] : h;
  const head = pts.length ? pts[pts.length - 1] : h;
  let best = h;
  let bd = 1e9;
  for (const p of pts) {
    const d = Math.abs((p.arc ?? 0) - bulge);
    if (d < bd) { bd = d; best = p; }
  }
  const xOf = (p) => (p && Number.isFinite(p.x)) ? p.x : h.x;
  const zOf = (p) => (p && Number.isFinite(p.z)) ? p.z : h.z;
  const yOf = (p) => (p && Number.isFinite(p.y)) ? p.y : (Number.isFinite(h.y) ? h.y : (h.ground || 0) + 1.2);
  const midX = (xOf(tail) + xOf(head)) * 0.5;
  const midZ = (zOf(tail) + zOf(head)) * 0.5;
  const midY = (yOf(tail) + yOf(head)) * 0.5;
  const look = [
    midX * 0.55 + xOf(best) * 0.45,
    midY * 0.55 + yOf(best) * 0.45,
    midZ * 0.55 + zOf(best) * 0.45,
  ];
  let ax = xOf(head) - xOf(tail);
  let az = zOf(head) - zOf(tail);
  const chord = Math.hypot(ax, az);
  if (chord < 1e-3) {
    const b = basis(h.dir);
    ax = b.fx; az = b.fz;
  } else {
    ax /= chord; az /= chord;
  }
  const fov = 46;
  const half = Math.tan((fov * Math.PI / 180) / 2);
  const need = (chord * 0.5) / half * 1.18;
  const side = Math.max(26, need);
  const x = look[0] - az * side;
  const z = look[2] + ax * side;
  const gy = sandY(frame, x, z, h.ground || 0);
  return {
    pos: [x, Math.max(gy + 6, look[1] + 5), z],
    target: look,
    fov,
  };
}

// Breach: the head, plus a short step toward a prey that is still in front of it.
function breachLook(h, prey) {
  const gy = h.ground || 0;
  const y = Math.max(h.y, gy + 1.1);
  if (!prey) return [h.x, y, h.z];
  const b = basis(h.dir);
  const ahead = (prey.x - h.x) * b.fx + (prey.z - h.z) * b.fz;
  if (ahead <= 0.4) return [h.x, y, h.z];
  const step = Math.min(2.2, ahead * 0.22);
  const py = Number.isFinite(prey.y) ? prey.y : gy + 0.9;
  return [h.x + b.fx * step, y * 0.72 + py * 0.28, h.z + b.fz * step];
}

function evTime(state, key, fallback) {
  const v = state?.events?.[key];
  return Number.isFinite(v) ? v : fallback;
}

export function directorCam(t, ctx) {
  const st = ctx?.frame?.state;
  const h = st?.head;
  if (!h?.dir) return SAFE;

  const emergeT = evTime(st, 'emerge', 3.0);
  const chaseT = evTime(st, 'chase', 5.4);
  const strikeT = evTime(st, 'strike', 12.1);
  const swallowT = evTime(st, 'swallow', 13.9);
  const diveT = evTime(st, 'dive', 18.3);

  const frame = ctx?.frame;
  const tunnel = lowMound(h, st.target, frame);
  const breach = breachCam(h, st.target, frame);
  const chase = chaseCam(h, st.target, frame);

  // Mound, then the breach, then a 3/4 that keeps the prey large in frame.
  let cam = blend(tunnel, breach, ramp(t, emergeT - 0.15, emergeT + 0.65));
  cam = blend(cam, chase, ramp(t, chaseT - 0.15, chaseT + 0.85));

  cam = blend(cam, strikeCam(h, st), ramp(t, strikeT, strikeT + 0.25));
  cam = blend(cam, swallowCam(h, st, frame), ramp(t, swallowT, swallowT + 0.25));
  cam = blend(cam, diveWide(h, frame), ramp(t, diveT, diveT + 1));
  return cam;
}

const base = { group: 'chase', duration: 24, loop: true, params: {} };

export const VIEWS = {
  follow: { ...base, pos: [-8, 3, 6], target: [0, 1, 0], fov: 50, camera: follow },
  wide: { ...base, pos: [14, 8, 16], target: [0, 1, 0], fov: 34, camera: (t, ctx) => wideOf(ctx?.frame, t) },
  director: { ...base, pos: [14, 8, 16], target: [0, 1, 0], fov: 42, camera: directorCam },
};
