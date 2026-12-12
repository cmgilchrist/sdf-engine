// A small procedural room of 3D gaussians for the demo and tests. Nothing here is a captured scan,
// so the repository stays free of large .ply / .splat files. The layout is deterministic for a seed.
// Surfaces are anisotropic (thin along the normal) so the EWA footprint reads as a wall, not a blob.
import { quat } from '../scene/quat.js';

const X0 = -3.2, X1 = 3.2, Y0 = 0, Y1 = 2.6, Z0 = -3.2, Z1 = 3.2;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function vary(rnd, c, amt) {
  return c.map((v) => Math.max(0, v * (1 + (rnd() - 0.5) * amt)));
}

// Write one splat. rot is xyzw.
function put(cloud, i, p, sc, rot, opacity, rgb) {
  cloud.pos[i * 3] = p[0]; cloud.pos[i * 3 + 1] = p[1]; cloud.pos[i * 3 + 2] = p[2];
  cloud.scale[i * 3] = sc[0]; cloud.scale[i * 3 + 1] = sc[1]; cloud.scale[i * 3 + 2] = sc[2];
  cloud.rot[i * 4] = rot[0]; cloud.rot[i * 4 + 1] = rot[1]; cloud.rot[i * 4 + 2] = rot[2]; cloud.rot[i * 4 + 3] = rot[3];
  cloud.opacity[i] = opacity;
  cloud.rgb[i * 3] = rgb[0]; cloud.rgb[i * 3 + 1] = rgb[1]; cloud.rgb[i * 3 + 2] = rgb[2];
}

function grid(n, width, height, emit) {
  const cols = Math.max(1, Math.round(Math.sqrt(n * (width / height))));
  const rows = Math.max(1, Math.ceil(n / cols));
  const cw = width / cols, ch = height / rows;
  for (let i = 0; i < n; i++) {
    const c = i % cols, r = (i / cols) | 0;
    emit(i, (c + 0.5) / cols, (r + 0.5) / rows, cw, ch);
  }
}

const ID = [0, 0, 0, 1];

export function syntheticRoom(count = 100_000, seed = 1) {
  const n = Math.max(1, count | 0);
  const rnd = mulberry32(seed);
  const nFloor = Math.max(1, Math.floor(n * 0.28));
  const nCeil = Math.max(1, Math.floor(n * 0.14));
  const nWall = Math.max(4, Math.floor(n * 0.46));
  const nWin = Math.max(1, Math.floor(n * 0.05));
  const nCol = Math.max(1, Math.floor(n * 0.04));
  const nLeaf = Math.max(1, n - (nFloor + nCeil + nWall + nWin + nCol));
  const total = nFloor + nCeil + nWall + nWin + nCol + nLeaf;
  const cloud = {
    count: total,
    pos: new Float32Array(total * 3),
    scale: new Float32Array(total * 3),
    rot: new Float32Array(total * 4),
    opacity: new Float32Array(total),
    rgb: new Float32Array(total * 3),
    sh: null,
    shDegree: 0,
    shCoeffs: 1,
    source: 'synthetic',
  };
  let i = 0;
  const W = X1 - X0, D = Z1 - Z0, H = Y1 - Y0;
  grid(nFloor, W, D, (k, u, v, cw, ch) => {
    const s = Math.min(cw, ch) * 0.55;
    const p = [X0 + u * W + (rnd() - 0.5) * cw * 0.35, Y0, Z0 + v * D + (rnd() - 0.5) * ch * 0.35];
    put(cloud, i++, p, [s, s * 0.16, s], ID, 0.72 + rnd() * 0.22, vary(rnd, [0.48, 0.34, 0.22], 0.18));
  });
  grid(nCeil, W, D, (k, u, v, cw, ch) => {
    const s = Math.min(cw, ch) * 0.55;
    const p = [X0 + u * W, Y1, Z0 + v * D];
    put(cloud, i++, p, [s, s * 0.16, s], ID, 0.8, vary(rnd, [0.74, 0.76, 0.8], 0.08));
  });
  // Four walls. -Z carries the window, so those splats step slightly aside of the opening.
  const per = Math.floor(nWall / 4);
  const walls = [
    { n: per, u0: X0, u1: X1, v0: Y0, v1: Y1, fixed: Z0, axis: 'z', color: [0.66, 0.64, 0.60] },
    { n: per, u0: X0, u1: X1, v0: Y0, v1: Y1, fixed: Z1, axis: 'z', color: [0.52, 0.56, 0.62] },
    { n: per, u0: Z0, u1: Z1, v0: Y0, v1: Y1, fixed: X0, axis: 'x', color: [0.60, 0.52, 0.48] },
    { n: nWall - per * 3, u0: Z0, u1: Z1, v0: Y0, v1: Y1, fixed: X1, axis: 'x', color: [0.50, 0.56, 0.52] },
  ];
  for (const w of walls) {
    const wu = w.u1 - w.u0, hv = w.v1 - w.v0;
    grid(w.n, wu, hv, (k, u, v, cw, ch) => {
      const uu = w.u0 + u * wu, vv = w.v0 + v * hv;
      const onWindow = w.fixed === Z0 && Math.abs(uu) < 0.95 && vv > 1.05 && vv < 2.25;
      const s = Math.min(cw, ch) * 0.55;
      const thin = s * 0.16;
      let p, sc;
      if (w.axis === 'z') { p = [uu, vv, w.fixed]; sc = [s, s, thin]; }
      else { p = [w.fixed, vv, uu]; sc = [thin, s, s]; }
      if (onWindow) { p[2] += 0.02; sc = [s * 0.35, s * 0.35, thin]; }
      put(cloud, i++, p, sc, ID, onWindow ? 0.15 : 0.78, vary(rnd, onWindow ? [0.85, 0.9, 1] : w.color, 0.1));
    });
  }
  // Bright window on the far wall, just in front of the plaster.
  grid(nWin, 1.7, 1.15, (k, u, v, cw, ch) => {
    const s = Math.min(cw, ch) * 0.48;
    const p = [-0.85 + u * 1.7, 1.1 + v * 1.15, Z0 + 0.04];
    put(cloud, i++, p, [s, s, s * 0.2], ID, 0.95, [1.55 + rnd() * 0.2, 1.7, 1.9]);
  });
  // A column the SDF sculptures can stand beside.
  for (let k = 0; k < nCol; k++) {
    const a = rnd() * Math.PI * 2;
    const h = Y0 + Math.pow(rnd(), 0.7) * 2.15;
    const rad = 0.16 + rnd() * 0.04;
    const p = [2.05 + Math.cos(a) * rad, h, 1.55 + Math.sin(a) * rad];
    const s = 0.045 + rnd() * 0.02;
    put(cloud, i++, p, [s, s * 1.4, s], ID, 0.85, vary(rnd, [0.72, 0.7, 0.64], 0.12));
  }
  // Foliage in front of the sphere's upper-right, so some gaussians occlude an SDF object
  // while the sphere's centre stays clear for the occlusion check.
  const leafQ = quat.fromAxisAngle([0, 1, 0], 0.4);
  for (let k = 0; k < nLeaf; k++) {
    const a = rnd() * Math.PI * 2, b = Math.acos(2 * rnd() - 1);
    const rad = 0.28 * Math.cbrt(rnd());
    const p = [0.62 + Math.sin(b) * Math.cos(a) * rad, 1.05 + Math.cos(b) * rad * 0.7, 1.15 + Math.sin(b) * Math.sin(a) * rad];
    const s = 0.03 + rnd() * 0.035;
    const q = quat.normalize(quat.multiply(quat.fromAxisAngle([rnd(), rnd(), rnd()], rnd()), leafQ));
    put(cloud, i++, p, [s, s * 0.45, s * 0.7], q, 0.55 + rnd() * 0.4, vary(rnd, [0.16, 0.42, 0.14], 0.35));
  }
  cloud.count = i;
  return cloud;
}

export const ROOM = { min: [X0, Y0, Z0], max: [X1, Y1, Z1] };
