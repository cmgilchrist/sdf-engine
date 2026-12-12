// A procedural room of 3D gaussians for the demo and tests. Nothing here is a captured scan, so the
// repository stays free of large .ply / .splat files. The layout is deterministic for (count, seed).
//
// The room is built to read like a 3DGS capture rather than a lattice: every surface is a jittered,
// stratified sheet of anisotropic gaussians (thin along the normal, random in-plane rotation,
// log-normal size, a share of large low-opacity "soft" ones), and because splats are unlit the
// lighting is baked into the colour: a sun patch from the skylight (sun = the SDF scene's sunDir),
// the props' cast and contact shadows on the floor, corner occlusion, window and lamp light pools.
//
// Per-count rule: a sheet with n gaussians over area A has sigma = 0.62 * sqrt(A / n) (times the
// log-normal factor), so coverage is count-independent: holes never open at 2k and the overlap at
// 1M is the same ~11 neighbours inside 3 sigma. Thickness is min(0.12 sigma, cap), cap 4 mm on the floor.
import { quat } from '../scene/quat.js';

// The room is deeper toward +X/+Z than -X/-Z so the 'wide' camera and the orbit sweep stay inside.
const X0 = -3.2, X1 = 4.4, Y0 = 0, Y1 = 2.6, Z0 = -3.2, Z1 = 4.6;
const H = Y1 - Y0;
// Floor gaussians are capped in size: a very large flat gaussian near the camera breaks the EWA
// linearisation and smears above the horizon, over the props (only matters below ~5k splats).
const FLOOR_SMAX = 0.26;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- small hash / value noise -------------------------------------------------------------------
function h2(ix, iy) {
  let h = (Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function vnoise(x, y) {
  const ix = Math.floor(x), iy = Math.floor(y);
  let fx = x - ix, fy = y - iy;
  fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
  const a = h2(ix, iy), b = h2(ix + 1, iy), c = h2(ix, iy + 1), d = h2(ix + 1, iy + 1);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}
function fbm(x, y) {
  return 0.5 * vnoise(x, y) + 0.3 * vnoise(x * 2.13 + 17.1, y * 2.13 - 9.7) + 0.2 * vnoise(x * 4.41 - 3.3, y * 4.41 + 41.9);
}
const ss = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const segDist = (px, pz, ax, az, bx, bz) => {
  const dx = bx - ax, dz = bz - az;
  const t = Math.min(1, Math.max(0, ((px - ax) * dx + (pz - az) * dz) / (dx * dx + dz * dz)));
  return Math.hypot(px - ax - dx * t, pz - az - dz * t);
};
const rectDist = (px, pz, cx, cz, hx, hz) => {
  const dx = Math.abs(px - cx) - hx, dz = Math.abs(pz - cz) - hz;
  return Math.hypot(Math.max(dx, 0), Math.max(dz, 0)) + Math.min(Math.max(dx, dz), 0);
};

// --- layout ---------------------------------------------------------------------------------------
// Sun direction of the SDF scene (examples/splats/scene.implicit.js); KX/KZ = horizontal shift per metre of height.
const SUN = (() => { const l = Math.hypot(0.42, 0.86, 0.28); return [0.42 / l, 0.86 / l, 0.28 / l]; })();
const KX = 0.42 / 0.86, KZ = 0.28 / 0.86;
// Skylight in the ceiling; its sun patch lands on the floor around the props.
const SK = { x0: -0.3, x1: 2.5, z0: -0.4, z1: 1.5 };
// Window on the -Z wall (outer frame).
const WIN = { x0: -1.0, x1: 1.0, y0: 1.0, y1: 2.3 };
const RUG = { x0: -1.95, x1: 2.0, z0: -1.9, z1: 1.55 };
const LAMP = [-2.5, 1.62, 1.1];
const COLUMN = [-2.62, -2.55, 0.17];
const PLANT = [0.45, 1.25];          // small plant whose foliage crosses in front of the pedestal sphere
const BIGPLANT = [-2.45, 3.7];
const SIDEBOARD = { x0: -0.9, x1: 0.9, y1: 0.72, z1: Z0 + 0.45 };
const BENCH = { x0: -1.3, x1: 1.3, z0: Z1 - 0.7 };
// Pictures: wall id (0 -Z, 1 -X, 2 +Z, 3 +X), u-range along the wall, v-range in Y, palette seed.
const PICS = [
  { wall: 0, u0: -2.45, u1: -1.6, v0: 1.15, v1: 2.2, seed: 1 },
  { wall: 0, u0: 1.75, u1: 3.25, v0: 1.25, v1: 2.15, seed: 2 },
  { wall: 1, u0: -1.75, u1: -0.55, v0: 1.2, v1: 2.1, seed: 3 },
  { wall: 1, u0: 2.1, u1: 3.3, v0: 1.1, v1: 2.2, seed: 4 },
  { wall: 2, u0: -1.1, u1: 1.1, v0: 1.05, v1: 2.2, seed: 5 },
  { wall: 3, u0: -0.6, u1: 1.6, v0: 1.1, v1: 2.15, seed: 6 },
];

// --- baked lighting -------------------------------------------------------------------------------
const C = [0, 0, 0];   // shade() result (linear rgb)

// Sun visibility of a floor point against the SDF props (analytic, soft-edged).
function propShadow(x, z) {
  // sphere: distance from its centre to the sun ray
  const vx = -x, vy = 0.58, vz = -z;
  const t = vx * SUN[0] + vy * SUN[1] + vz * SUN[2];
  const d = Math.sqrt(Math.max(0, vx * vx + vy * vy + vz * vz - t * t));
  let s = ss(0.25, 0.34, d);
  // pedestal: disc swept along the shadow direction over its height
  s *= ss(0.39, 0.46, segDist(x, z, 0, 0, -KX * 0.28, -KZ * 0.28));
  // round box: footprint at three heights
  let b = 1e9;
  for (let k = 0; k < 3; k++) {
    const h = 0.26 * k;
    b = Math.min(b, rectDist(x + KX * h, z + KZ * h, 1.15, 0.45, 0.295, 0.215));
  }
  s *= ss(-0.03, 0.04, b);
  // torus (flat ring at y 0.46)
  const tx = x + KX * 0.46 + 1.0, tz = z + KZ * 0.46 + 0.15;
  s *= ss(0.05, 0.1, Math.abs(Math.hypot(tx, tz) - 0.26));
  // rod
  s *= ss(0.03, 0.07, segDist(x, z, -0.35 - KX * 0.06, -1.15 - KZ * 0.06, -0.35 - KX * 0.92, -1.2 - KZ * 0.92));
  return s;
}

function sunPatch(x, z) {
  const sx = x + KX * H, sz = z + KZ * H;
  const e = 0.07;
  let p = ss(SK.x0 - e, SK.x0 + e, sx) * ss(SK.x1 + e, SK.x1 - e, sx) * ss(SK.z0 - e, SK.z0 + e, sz) * ss(SK.z1 + e, SK.z1 - e, sz);
  if (p <= 0) return 0;
  const w = (SK.x1 - SK.x0) / 3;
  p *= 0.25 + 0.75 * ss(0.02, 0.07, Math.abs(sx - (SK.x0 + w))) * ss(0.02, 0.07, Math.abs(sx - (SK.x0 + 2 * w)));
  return p;
}

// Contact / ambient occlusion on the floor under the props and the furniture.
function floorAO(x, z) {
  const f = (d, k, r) => 1 - k * Math.exp(-Math.max(d, 0) / r);
  let a = f(Math.hypot(x, z) - 0.42, 0.62, 0.11);
  a *= f(rectDist(x, z, 1.15, 0.45, 0.295, 0.215), 0.6, 0.09);
  a *= f(Math.hypot(x + 1.0, z + 0.15) - 0.33, 0.22, 0.16);
  a *= f(Math.hypot(x + 0.35, z + 1.15) - 0.045, 0.6, 0.05);
  a *= f(Math.hypot(x - PLANT[0], z - PLANT[1]) - 0.12, 0.55, 0.08);
  a *= f(Math.hypot(x - BIGPLANT[0], z - BIGPLANT[1]) - 0.2, 0.55, 0.14);
  a *= f(Math.hypot(x - COLUMN[0], z - COLUMN[1]) - COLUMN[2], 0.5, 0.15);
  a *= f(Math.hypot(x - LAMP[0], z - LAMP[2]) - 0.17, 0.4, 0.06);
  a *= f(rectDist(x, z, 0, (Z0 + SIDEBOARD.z1) / 2, 0.9, 0.225), 0.6, 0.16);
  a *= f(rectDist(x, z, 0, (BENCH.z0 + Z1) / 2, 1.3, 0.35), 0.6, 0.16);
  const wall = Math.min(x - X0, X1 - x, z - Z0, Z1 - z);
  return a * (0.55 + 0.45 * ss(0, 0.6, wall));
}

function lampAt(x, y, z) {
  const dx = x - LAMP[0], dy = y - LAMP[1], dz = z - LAMP[2];
  return 0.42 / (dx * dx + dy * dy + dz * dz + 0.22);
}

function floorShade(x, y, z) {
  let r, g, b;
  const du = Math.min(x - RUG.x0, RUG.x1 - x), dv = Math.min(z - RUG.z0, RUG.z1 - z), dr = Math.min(du, dv);
  if (dr > 0) {
    // rug: fringe, navy border, cream line, terracotta-cream field with a diamond motif
    const n = fbm(x * 2.3 + 5, z * 2.3);
    if (dr < 0.035) { r = 0.66; g = 0.6; b = 0.47; }
    else if (dr < 0.24) {
      const m = Math.sin((x + z) * 26) * Math.sin((x - z) * 26) > 0.35 ? 1 : 0;
      r = 0.07 + 0.42 * m; g = 0.11 + 0.26 * m; b = 0.22 - 0.06 * m;
    } else if (dr < 0.3) { r = 0.72; g = 0.64; b = 0.5; }
    else {
      const m = Math.abs(Math.sin(x * 5.2) * Math.sin(z * 5.2));
      const k = ss(0.55, 0.75, m), k2 = ss(0.9, 0.97, m);
      r = 0.6 + (0.42 - 0.6) * k; g = 0.5 + (0.13 - 0.5) * k; b = 0.39 + (0.1 - 0.39) * k;
      r += (0.1 - r) * k2; g += (0.16 - g) * k2; b += (0.28 - b) * k2;
    }
    const w = (0.84 + 0.32 * n + 0.05 * Math.sin(z * 310)) * 0.8;
    r *= w; g *= w; b *= w;
  } else {
    // planks along X, staggered per row, tinted per plank, grain along the plank
    const row = Math.floor(z / 0.14), fz = z / 0.14 - row;
    const px = (x + h2(row, 7) * 1.4) / 1.4, pl = Math.floor(px), fx = px - pl;
    const tint = h2(row, pl), t2 = h2(pl, row + 91);
    const grain = fbm(x * 2.6 + tint * 40, z * 55) * 0.6 + fbm(x * 0.8, z * 9 + tint * 13) * 0.4;
    r = 0.33 + 0.17 * tint; g = 0.2 + 0.13 * tint; b = 0.105 + 0.085 * tint + 0.02 * t2;
    let w = 0.78 + 0.44 * grain;
    w *= 0.5 + 0.5 * ss(0, 0.07, Math.min(fz, 1 - fz));
    w *= 0.55 + 0.45 * ss(0, 0.012, Math.min(fx, 1 - fx));
    r *= w; g *= w; b *= w;
  }
  const ao = floorAO(x, z);
  const sun = sunPatch(x, z);
  const sh = sun > 0 ? sun * propShadow(x, z) : 0;
  const win = 0.5 * Math.exp(-(x * x) / 3.2 - (z - Z0 - 0.9) * (z - Z0 - 0.9) / 2.6);
  const lamp = lampAt(x, 0, z) * 1.6;
  const amb = 0.9 + 0.25 * fbm(x * 0.35 + 3, z * 0.35);
  C[0] = r * (0.33 * amb * ao + 0.6 * win * ao + 1.0 * lamp * ao + 1.05 * sh);
  C[1] = g * (0.34 * amb * ao + 0.72 * win * ao + 0.7 * lamp * ao + 0.93 * sh);
  C[2] = b * (0.38 * amb * ao + 0.9 * win * ao + 0.38 * lamp * ao + 0.74 * sh);
}

function ceilShade(x, y, z) {
  const dx = Math.min(x - SK.x0, SK.x1 - x), dz = Math.min(z - SK.z0, SK.z1 - z), d = Math.min(dx, dz);
  if (d > 0) {
    const w = (SK.x1 - SK.x0) / 3;
    const mull = Math.min(Math.abs(x - SK.x0 - w), Math.abs(x - SK.x0 - 2 * w));
    if (d < 0.07 || mull < 0.03) { C[0] = 0.55; C[1] = 0.55; C[2] = 0.56; return; }
    const n = fbm(x * 1.7, z * 1.7 + 9);
    const k = ss(0.45, 0.75, n);
    C[0] = 1.7 + 1.5 * k; C[1] = 2.2 + 1.0 * k; C[2] = 3.0 + 0.3 * k;
    return;
  }
  const wall = Math.min(x - X0, X1 - x, z - Z0, Z1 - z);
  const ao = 0.6 + 0.4 * ss(0, 0.7, wall);
  const bx = x - 0.0, bz = z + 0.3;
  const bounce = 3.2 / (bx * bx + bz * bz + 6.8);
  const glow = 0.3 * Math.exp(d / 0.45);   // d < 0 outside the skylight
  const n = 0.94 + 0.12 * fbm(x * 0.9, z * 0.9);
  C[0] = 0.8 * n * (0.27 * ao + bounce * 1.0 + glow * 0.8);
  C[1] = 0.79 * n * (0.28 * ao + bounce * 0.82 + glow * 0.9);
  C[2] = 0.76 * n * (0.31 * ao + bounce * 0.6 + glow * 1.05);
}

// Abstract painting inside a frame and a mat. pu/pv in 0..1.
function pictureAlbedo(pu, pv, w, h, seed) {
  const e = Math.min(pu * w, (1 - pu) * w, pv * h, (1 - pv) * h);
  if (e < 0.045) {
    if (seed & 1) { C[0] = 0.07; C[1] = 0.05; C[2] = 0.035; } else { C[0] = 0.55; C[1] = 0.4; C[2] = 0.16; }
    return;
  }
  if (e < 0.12) { C[0] = 0.86; C[1] = 0.84; C[2] = 0.78; return; }
  const n = fbm(pu * 2.6 * w + seed * 7.3, pv * 2.6 * h + seed * 3.1);
  const m = fbm(pu * 6 * w - seed * 2.1, pv * 1.5 * h + seed * 11.7);
  const t = n * 1.6 + pv * 0.55 + seed * 0.37;
  const k = 0.25 + 0.75 * ss(0.3, 0.7, m);
  C[0] = (0.42 + 0.3 * Math.cos(6.283 * t)) * k + 0.03;
  C[1] = (0.38 + 0.26 * Math.cos(6.283 * (t + 0.33 + 0.07 * seed))) * k + 0.03;
  C[2] = (0.36 + 0.28 * Math.cos(6.283 * (t + 0.67))) * k + 0.03;
  // a sun disc / horizon line gives the abstract a focal point
  const dd = Math.hypot((pu - 0.35 - 0.05 * seed) * w, (pv - 0.62) * h);
  const s = ss(0.2, 0.14, dd);
  C[0] += (0.95 - C[0]) * s; C[1] += (0.78 - C[1]) * s; C[2] += (0.42 - C[2]) * s;
}

const PAINT = [[0.74, 0.69, 0.6], [0.075, 0.27, 0.3], [0.5, 0.56, 0.45], [0.72, 0.66, 0.58]];

function makeWallShade(id) {
  const alongZ = id === 1 || id === 3;         // wall coordinate u is z on the X walls
  const u0 = alongZ ? Z0 : X0, u1 = alongZ ? Z1 : X1;
  const pics = PICS.filter((p) => p.wall === id);
  const paint = PAINT[id];
  return (x, y, z) => {
    const u = alongZ ? z : x;
    let r, g, b;
    let glow = 0;
    if (id === 0) {
      const dx = Math.min(x - WIN.x0, WIN.x1 - x), dy = Math.min(y - WIN.y0, WIN.y1 - y), d = Math.min(dx, dy);
      if (d > 0) {
        if (d < 0.07) { C[0] = 0.62; C[1] = 0.63; C[2] = 0.66; return; }
        if (Math.abs(x) < 0.022 || Math.abs(y - 1.68) < 0.02) { C[0] = 0.3; C[1] = 0.31; C[2] = 0.33; return; }
        const t = (y - WIN.y0) / (WIN.y1 - WIN.y0);
        const hill = 1.2 + 0.2 * fbm(x * 2.2 + 3, 1.5) + 0.05 * fbm(x * 9, 4.2);
        if (y < hill) {
          const n = fbm(x * 7, y * 7);
          C[0] = 0.25 + 0.35 * n; C[1] = 0.5 + 0.55 * n; C[2] = 0.18 + 0.2 * n;
          return;
        }
        const cl = ss(0.5, 0.78, fbm(x * 1.8 + 11, y * 3.4));
        C[0] = 2.3 - 0.9 * t + 0.9 * cl; C[1] = 2.35 - 0.45 * t + 0.6 * cl; C[2] = 2.3 + 0.4 * t + 0.2 * cl;
        return;
      }
      glow = 0.45 * Math.exp(d / 0.4);
    }
    let isPic = false;
    for (let k = 0; k < pics.length; k++) {
      const p = pics[k];
      if (u > p.u0 && u < p.u1 && y > p.v0 && y < p.v1) {
        pictureAlbedo((u - p.u0) / (p.u1 - p.u0), (y - p.v0) / (p.v1 - p.v0), p.u1 - p.u0, p.v1 - p.v0, p.seed);
        r = C[0]; g = C[1]; b = C[2];
        isPic = true;
        break;
      }
    }
    if (!isPic) {
      const n = 0.9 + 0.2 * fbm(u * 1.1 + id * 13, y * 1.1);
      if (y < 0.1) { r = 0.8; g = 0.78; b = 0.73; }
      else if (y < 0.98) {
        // wainscot: panels with stiles every 0.8 m, a top rail
        const pu = (u - u0) / 0.8, fu = pu - Math.floor(pu);
        const stile = Math.min(fu, 1 - fu) * 0.8;
        const inset = ss(0.05, 0.075, stile) * ss(0.2, 0.225, y) * ss(0.84, 0.815, y);
        const edge = ss(0.075, 0.05, Math.abs(stile - 0.075)) * 0 + 1;
        const w = (1.0 - 0.3 * inset) * edge * (y > 0.9 ? 1.08 : 1);
        r = 0.62 * w; g = 0.59 * w; b = 0.52 * w;
      } else if (y > Y1 - 0.09) { r = 0.82; g = 0.8; b = 0.76; }
      else { r = paint[0] * n; g = paint[1] * n; b = paint[2] * n; }
    }
    const corner = Math.min(u - u0, u1 - u);
    let ao = (0.5 + 0.5 * ss(0, 0.8, corner)) * (0.7 + 0.3 * ss(0, 0.35, y)) * (0.78 + 0.22 * ss(0, 0.4, Y1 - y));
    // furniture standing against the walls
    if (id === 0) ao *= 1 - 0.5 * Math.exp(-Math.max(rectDist(x, y, 0, 0.36, 0.9, 0.36), 0) / 0.14) * (y < 0.9 ? 1 : 0.6);
    if (id === 2) ao *= 1 - 0.5 * Math.exp(-Math.max(rectDist(x, y, 0, 0.42, 1.3, 0.42), 0) / 0.14);
    const amb = 0.82 + 0.26 * (y / H);
    const lamp = lampAt(x, y, z);
    const bx = x, bz = z + 0.3;
    const bounce = 2.6 / (bx * bx + y * y * 2 + bz * bz + 5) * (1.1 - 0.5 * y / H);
    let win = 0;
    if (id !== 0) { const wx = x, wy = y - 1.65, wz = z - Z0; win = 2.2 / (wx * wx + wy * wy + wz * wz + 3.5); }
    C[0] = r * (0.27 * amb * ao + lamp * 1.0 + bounce * 0.8 + (win + glow) * 0.5);
    C[1] = g * (0.28 * amb * ao + lamp * 0.7 + bounce * 0.64 + (win + glow) * 0.58);
    C[2] = b * (0.31 * amb * ao + lamp * 0.38 + bounce * 0.46 + (win + glow) * 0.7);
  };
}

// --- emitters -------------------------------------------------------------------------------------
export function syntheticRoom(count = 100_000, seed = 1) {
  const total = Math.max(1, count | 0);
  const rnd = mulberry32(seed);
  const P = new Float32Array(total * 3), S = new Float32Array(total * 3), R = new Float32Array(total * 4);
  const O = new Float32Array(total), G = new Float32Array(total * 3);
  let I = 0;

  function put(x, y, z, sx, sy, sz, qx, qy, qz, qw, op, r, g, b) {
    if (I >= total) return;
    const i3 = I * 3, i4 = I * 4;
    P[i3] = x; P[i3 + 1] = y; P[i3 + 2] = z;
    S[i3] = sx; S[i3 + 1] = sy; S[i3 + 2] = sz;
    R[i4] = qx; R[i4 + 1] = qy; R[i4 + 2] = qz; R[i4 + 3] = qw;
    O[I] = op;
    G[i3] = r > 0 ? r : 0; G[i3 + 1] = g > 0 ? g : 0; G[i3 + 2] = b > 0 ? b : 0;
    I++;
  }
  // ~N(0,1), clamped to +-3.46 by construction
  const gauss = () => (rnd() + rnd() + rnd() + rnd() - 2) * 1.732;

  // Axis-aligned sheet. axis 'y': (u,v) = (x,z); 'z': (x,y); 'x': (z,y). Stratified + fully jittered.
  function surf(n, axis, fixed, u0, u1, v0, v1, shade, thinMax = 0.006, soft = 0.1, opLo = 0.82, sMax = 1e9) {
    if (n <= 0) return;
    const wu = u1 - u0, hv = v1 - v0;
    const cols = Math.max(1, Math.min(n, Math.round(Math.sqrt(n * wu / hv))));
    const rows = Math.ceil(n / cols), lastCols = n - (rows - 1) * cols;
    const chh = hv / rows;
    for (let k = 0; k < n; k++) {
      const r = (k / cols) | 0, c = k - r * cols;
      const cw = wu / (r === rows - 1 ? lastCols : cols);
      const u = u0 + (c + rnd()) * cw, v = v0 + (r + rnd()) * chh;
      let s = 0.62 * Math.sqrt(cw * chh) * Math.exp(0.3 * gauss());
      let op = opLo + (0.985 - opLo) * rnd();
      if (rnd() < soft) { s *= 2.3; op = 0.1 + 0.16 * rnd(); }
      if (s > sMax) s = sMax;
      const e = Math.exp((rnd() - 0.5) * 0.9);
      const su = s * e, sv = s / e, th = Math.min(s * 0.12, thinMax);
      const a = rnd() * Math.PI * 0.5, sn = Math.sin(a), cs = Math.cos(a);
      const j = 1 + (rnd() - 0.5) * 0.05;
      if (axis === 'y') { shade(u, fixed, v); put(u, fixed, v, su, th, sv, 0, sn, 0, cs, op, C[0] * j, C[1] * j, C[2] * j); }
      else if (axis === 'z') { shade(u, v, fixed); put(u, v, fixed, su, sv, th, 0, 0, sn, cs, op, C[0] * j, C[1] * j, C[2] * j); }
      else { shade(fixed, v, u); put(fixed, v, u, th, sv, su, sn, 0, 0, cs, op, C[0] * j, C[1] * j, C[2] * j); }
    }
  }

  // Box without a bottom; shade(x, y, z, face) with face 0 top, 1 -Z, 2 +Z, 3 -X, 4 +X. skip is a face bitmask.
  function box(n, x0, x1, y0, y1, z0, z1, shade, skip = 0) {
    const ax = x1 - x0, ay = y1 - y0, az = z1 - z0;
    const areas = [ax * az, ax * ay, ax * ay, az * ay, az * ay].map((v, k) => ((skip >> k) & 1 ? 0 : v));
    const sum = areas[0] + areas[1] + areas[2] + areas[3] + areas[4];
    let left = n;
    for (let f = 0; f < 5; f++) {
      if (!areas[f]) continue;
      let m = Math.round(n * areas[f] / sum);
      if (m > left) m = left;
      left -= m;
      const sh = (x, y, z) => shade(x, y, z, f);
      if (f === 0) surf(m, 'y', y1, x0, x1, z0, z1, sh, 0.006, 0.05);
      else if (f === 1) surf(m, 'z', z0, x0, x1, y0, y1, sh, 0.006, 0.05);
      else if (f === 2) surf(m, 'z', z1, x0, x1, y0, y1, sh, 0.006, 0.05);
      else if (f === 3) surf(m, 'x', x0, z0, z1, y0, y1, sh, 0.006, 0.05);
      else surf(m, 'x', x1, z0, z1, y0, y1, sh, 0.006, 0.05);
    }
  }

  // Surface of revolution about Y (radius r0 at y0 to r1 at y1). shade(angle, t, nx, nz).
  function cyl(n, cx, cz, y0, y1, r0, r1, shade, op = 0.9) {
    if (n <= 0) return;
    const hgt = y1 - y0, circ = Math.PI * (r0 + r1);
    const cols = Math.max(1, Math.min(n, Math.round(Math.sqrt(n * circ / hgt))));
    const rows = Math.ceil(n / cols), lastCols = n - (rows - 1) * cols;
    for (let k = 0; k < n; k++) {
      const r = (k / cols) | 0, c = k - r * cols;
      const rc = r === rows - 1 ? lastCols : cols;
      const a = (c + rnd()) / rc * Math.PI * 2, t = (r + rnd()) / rows;
      const rad = r0 + (r1 - r0) * t;
      const cw = circ / rc, chh = hgt / rows;
      const s = 0.62 * Math.sqrt(cw * chh) * Math.exp(0.25 * gauss());
      const e = Math.exp((rnd() - 0.5) * 0.7);
      // tangential extent may not exceed the radius much, or the tube turns into a fan
      const su = Math.min(s * e, rad * 0.9 + 0.004), sv = s / e, th = Math.min(s * 0.15, 0.006, rad * 0.5);
      const nx = Math.cos(a), nz = Math.sin(a);
      shade(a, t, nx, nz);
      const j = 1 + (rnd() - 0.5) * 0.05;
      put(cx + nx * rad, y0 + hgt * t, cz + nz * rad, th, sv, su, 0, Math.sin(-a / 2), 0, Math.cos(-a / 2),
        op * (0.9 + 0.1 * rnd()), C[0] * j, C[1] * j, C[2] * j);
    }
  }

  function disc(n, cx, cy, cz, rad, shade) {
    for (let k = 0; k < n; k++) {
      const rr = rad * Math.sqrt((k + rnd()) / n), a = rnd() * Math.PI * 2;
      const s = Math.min(0.62 * rad * Math.sqrt(Math.PI / n) * Math.exp(0.25 * gauss()), rad * 0.6);
      shade(a, rr / rad, 0, 0);
      put(cx + Math.cos(a) * rr, cy, cz + Math.sin(a) * rr, s, Math.min(s * 0.15, 0.005), s, 0, 0, 0, 1, 0.92, C[0], C[1], C[2]);
    }
  }

  // Leaves: flat randomly oriented gaussians filling an ellipsoid, lit from above, darker inside.
  function foliage(n, cx, cy, cz, rx, ry, rz, sMax, hue) {
    if (n <= 0) return;
    const vol = 4.19 * rx * ry * rz;
    const base = Math.min(sMax, Math.max(0.011, 0.75 * Math.cbrt(vol / n)));
    for (let k = 0; k < n; k++) {
      const a = rnd() * Math.PI * 2, cb = 2 * rnd() - 1, sb = Math.sqrt(1 - cb * cb);
      const rad = Math.cbrt(rnd()) * (0.72 + 0.5 * vnoise(a * 1.9 + cx * 3, cb * 2.5 + cz * 3)) / 1.0;
      const dx = sb * Math.cos(a) * rad, dy = cb * rad, dz = sb * Math.sin(a) * rad;
      const s = base * (0.65 + 0.75 * rnd());
      let qx = rnd() - 0.5, qy = rnd() - 0.5, qz = rnd() - 0.5, qw = rnd() - 0.5;
      const ql = Math.hypot(qx, qy, qz, qw) || 1;
      qx /= ql; qy /= ql; qz /= ql; qw /= ql;
      const clump = 0.55 + 0.9 * vnoise(dx * 3.1 + cx * 7, dy * 3.1 + dz * 3.1 + cz * 5);
      const lit = (0.12 + 0.88 * Math.pow(0.5 + 0.5 * dy, 1.5)) * (0.3 + 0.7 * rad * rad) * clump;
      const v = rnd(), hi = rnd() < 0.08 ? 1.7 : 1;
      const w = lit * hi * (0.75 + 0.5 * v);
      put(cx + dx * rx, cy + dy * ry, cz + dz * rz, s, s * 0.22, s * 0.55, qx, qy, qz, qw, 0.6 + 0.38 * rnd(),
        (0.06 + 0.12 * v + hue) * w, (0.26 + 0.2 * v) * w, (0.05 + 0.07 * v) * w * (1 - hue));
    }
  }

  // --- budget -------------------------------------------------------------------------------------
  const share = (f) => Math.floor(total * f);
  const nUnder = Math.max(1, share(0.015));
  const nRug = share(0.05);
  const nCeil = share(0.07);
  const nWall = [share(0.115), share(0.115), share(0.09), share(0.065)];
  const nWin = share(0.03);
  const nPic = share(0.006);                 // each, detail layer on top of the wall's own gaussians
  const nSide = share(0.028), nVase = share(0.003);
  const nBench = share(0.022);
  const nCol = share(0.02);
  const nLampPole = share(0.003), nLampShade = share(0.01), nLampBase = share(0.002);
  const nPot = share(0.006), nStem = share(0.002), nLeaf = share(0.022);
  const nBigPot = share(0.005), nBigLeaf = share(0.028);
  const used = nUnder + nRug + nCeil + nWall[0] + nWall[1] + nWall[2] + nWall[3] + nWin + nPic * PICS.length
    + nSide + nVase * 2 + nBench + nCol + nLampPole + nLampShade + nLampBase + nPot + nStem + nLeaf + nBigPot + nBigLeaf;
  const nFloor = Math.max(0, total - used);

  // --- floor --------------------------------------------------------------------------------------
  // Underlay first: big soft isotropic discs (identity rotation, y = 0) that close any gap between
  // the sharper floor gaussians and give the floor its soft falloff.
  {
    const wu = X1 - X0, hv = Z1 - Z0;
    const cols = Math.max(1, Math.min(nUnder, Math.round(Math.sqrt(nUnder * wu / hv))));
    const rows = Math.ceil(nUnder / cols), lastCols = nUnder - (rows - 1) * cols;
    for (let k = 0; k < nUnder; k++) {
      const r = (k / cols) | 0, c = k - r * cols, rc = r === rows - 1 ? lastCols : cols;
      const x = X0 + (c + rnd()) * wu / rc, z = Z0 + (r + rnd()) * hv / rows;
      const s = Math.min(FLOOR_SMAX, 0.8 * Math.sqrt(wu / rc * hv / rows));
      floorShade(x, 0, z);
      put(x, 0, z, s, Math.min(0.004, s * 0.1), s, 0, 0, 0, 1, 0.3, C[0], C[1], C[2]);
    }
  }
  surf(nFloor, 'y', Y0, X0, X1, Z0, Z1, floorShade, 0.004, 0.08, 0.86, FLOOR_SMAX);
  // The rug is the floor's own colour function inside its rectangle (no second coplanar layer to
  // fight the depth sort); this pass only adds density, 3 mm up, so the pattern resolves.
  surf(nRug, 'y', 0.003, RUG.x0, RUG.x1, RUG.z0, RUG.z1, floorShade, 0.002, 0, 0.88);

  // --- ceiling and walls ----------------------------------------------------------------------------
  surf(nCeil, 'y', Y1, X0, X1, Z0, Z1, ceilShade, 0.006, 0.1);
  const wallShade = [0, 1, 2, 3].map(makeWallShade);
  surf(nWall[0], 'z', Z0, X0, X1, Y0, Y1, wallShade[0]);
  surf(nWall[1], 'x', X0, Z0, Z1, Y0, Y1, wallShade[1]);
  surf(nWall[2], 'z', Z1, X0, X1, Y0, Y1, wallShade[2]);
  surf(nWall[3], 'x', X1, Z0, Z1, Y0, Y1, wallShade[3]);
  // Detail passes (same plane, same colour function) for the window and the pictures.
  surf(nWin, 'z', Z0, WIN.x0 - 0.05, WIN.x1 + 0.05, WIN.y0 - 0.05, WIN.y1 + 0.05, wallShade[0], 0.006, 0.06);
  for (const p of PICS) {
    const fixed = [Z0, X0, Z1, X1][p.wall];
    surf(nPic, p.wall & 1 ? 'x' : 'z', fixed, p.u0, p.u1, p.v0, p.v1, wallShade[p.wall], 0.006, 0);
  }

  // --- furniture (all outside the props' box x [-1.55, 1.6], z [-1.5, 0.85]) --------------------------
  // Sideboard under the window.
  box(nSide, SIDEBOARD.x0, SIDEBOARD.x1, 0, SIDEBOARD.y1, Z0 + 0.01, SIDEBOARD.z1, (x, y, z, f) => {
    const g = 0.75 + 0.5 * fbm(x * 1.5 + 2, (f === 0 ? z : y) * 28);
    let l0, l1, l2;
    if (f === 0) { l0 = 0.95; l1 = 1.1; l2 = 1.3; }           // top catches the window
    else { const k = 0.3 + 0.25 * (1 - y / SIDEBOARD.y1); l0 = k * 1.1; l1 = k; l2 = k * 0.9; }
    let w = g;
    if (f === 2) {
      const door = Math.abs(((x - SIDEBOARD.x0) / 0.6) % 1 - 0.5);
      w *= 0.45 + 0.55 * ss(0.47, 0.49, 0.5 - Math.abs(door - 0.0) + 0.47 > 0.94 ? 0.5 : 0.4 + door) ;
      w *= 0.6 + 0.4 * ss(0.0, 0.06, y);
    }
    C[0] = 0.26 * w * l0; C[1] = 0.15 * w * l1; C[2] = 0.085 * w * l2;
  }, 2);
  const vase = (n, x, r0, r1, h, col) => cyl(n, x, Z0 + 0.22, SIDEBOARD.y1, SIDEBOARD.y1 + h, r0, r1, (a, t, nx, nz) => {
    const l = 0.3 + 0.9 * Math.max(0, -nz * 0.3 + 0.55 + 0.4 * nx) * (0.7 + 0.3 * t) + (nz < -0.5 ? 0.5 : 0);
    C[0] = col[0] * l; C[1] = col[1] * l; C[2] = col[2] * l;
  });
  vase(nVase, -0.5, 0.075, 0.035, 0.34, [0.12, 0.3, 0.62]);
  vase(nVase, 0.45, 0.1, 0.07, 0.2, [0.8, 0.74, 0.62]);

  // Bench against the +Z wall.
  box(nBench, BENCH.x0, BENCH.x1, 0, 0.44, BENCH.z0, Z1 - 0.01, (x, y, z, f) => {
    const n = 0.8 + 0.4 * fbm(x * 3, (f === 0 ? z : y) * 3 + 5);
    const cush = f === 0 ? 0.75 + 0.25 * ss(0, 0.06, Math.abs(((x - BENCH.x0) / 0.867) % 1 - 0.5) * 0.867 > 0.41 ? 0 : 1) : 1;
    const l = f === 0 ? 0.62 : 0.3 + 0.2 * (y / 0.44);
    C[0] = 0.55 * n * l * cush; C[1] = 0.34 * n * l * cush; C[2] = 0.09 * n * l * cush;
  }, 4);

  // Fluted column in the far corner.
  cyl(nCol, COLUMN[0], COLUMN[1], 0, Y1, COLUMN[2], COLUMN[2] * 0.94, (a, t, nx, nz) => {
    const flute = 0.8 + 0.2 * Math.abs(Math.cos(a * 9));
    const l = (0.28 + 0.55 * Math.max(0, nx * 0.75 + nz * 0.5)) * flute * (0.75 + 0.25 * ss(0, 0.12, t)) * (0.8 + 0.2 * ss(1, 0.9, t));
    const band = t < 0.045 || t > 0.955 ? 1.1 : 1;
    C[0] = 0.82 * l * band; C[1] = 0.8 * l * band * 1.02; C[2] = 0.74 * l * band * 1.08;
  }, 0.93);

  // Floor lamp with a glowing shade by the accent wall.
  disc(nLampBase, LAMP[0], 0.012, LAMP[2], 0.16, () => { C[0] = 0.06; C[1] = 0.055; C[2] = 0.05; });
  cyl(nLampPole, LAMP[0], LAMP[2], 0.01, 1.45, 0.014, 0.014, (a, t) => {
    const l = 0.08 + 0.5 * t * t;
    C[0] = 0.5 * l; C[1] = 0.4 * l; C[2] = 0.22 * l;
  });
  cyl(nLampShade, LAMP[0], LAMP[2], 1.43, 1.8, 0.23, 0.15, (a, t) => {
    const l = 1.3 + 2.2 * Math.exp(-(t - 0.4) * (t - 0.4) / 0.08);
    C[0] = 1.0 * l; C[1] = 0.68 * l; C[2] = 0.3 * l;
  }, 0.95);

  // Potted plant near the camera: the foliage crosses the upper part of the pedestal sphere in view
  // 'room' and leaves the sphere's centre clear (the occlusion smoke test reads that pixel).
  const potShade = (a, t, nx, nz) => {
    const l = 0.25 + 0.6 * Math.max(0, nx * 0.75 + nz * 0.55) + 0.12 * t;
    C[0] = 0.6 * l; C[1] = 0.27 * l; C[2] = 0.15 * l;
  };
  const stemShade = (a, t) => { const l = 0.3 + 0.4 * t; C[0] = 0.22 * l; C[1] = 0.3 * l; C[2] = 0.1 * l; };
  cyl(nPot, PLANT[0], PLANT[1], 0.006, 0.27, 0.085, 0.115, potShade);
  cyl(nStem, PLANT[0], PLANT[1], 0.27, 0.85, 0.012, 0.01, stemShade);
  foliage(nLeaf, PLANT[0], 1.03, PLANT[1], 0.21, 0.22, 0.21, 0.05, 0);
  // A larger plant in the +Z corner, seen by the orbit and the wide view.
  cyl(nBigPot, BIGPLANT[0], BIGPLANT[1], 0.006, 0.45, 0.16, 0.2, potShade);
  foliage(nBigLeaf, BIGPLANT[0], 1.2, BIGPLANT[1], 0.5, 0.72, 0.5, 0.09, 0.06);

  // Anything the rounding left over (never at normal counts): more floor.
  if (I < total) surf(total - I, 'y', Y0, X0, X1, Z0, Z1, floorShade, 0.004, 0.08, 0.86, FLOOR_SMAX);

  return {
    count: total, pos: P, scale: S, rot: R, opacity: O, rgb: G,
    sh: null, shDegree: 0, shCoeffs: 1, source: 'synthetic',
  };
}

export const ROOM = { min: [X0, Y0, Z0], max: [X1, Y1, Z1] };
