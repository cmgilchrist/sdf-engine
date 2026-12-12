// CPU sampler. This is the specification the GLSL sampler mirrors (engine/bricks/glsl.js).
//
// Outside and on the surface (f >= 0) the returned value is <= f, for a field of Lipschitz
// constant L, so a sphere tracer that steps by at most the returned distance cannot cross the
// zero set. Inside the solid the value may be greater than a large negative f; it stays <= 0
// once the samples are saturated, and the marcher treats any value below its epsilon as a hit.
//
// Paths:
//   resident, inside the brick's trilinear domain:  g - E
//   resident, outside that domain:                  max(g(q) - E - L||p-q||, anchor - L||p-c||)
//   evicted near brick:                             anchor - L||p-c||
//   interior brick:                                 -voxel
//   no occupied brick:                              floorBound - L * distance to the grid

import { dequant, sdBox, closestOnBox, clamp } from './quant.js';

function cellIndex(grid, x, y, z) {
  return (z * grid[1] + y) * grid[0] + x;
}

function domainBox(level, bx, by, bz) {
  const h = level.voxel;
  const bs = h * level.brick;
  const ox = level.origin[0] + bx * bs;
  const oy = level.origin[1] + by * bs;
  const oz = level.origin[2] + bz * bs;
  const pad = 0.5 * h;
  return [ox - pad, oy - pad, oz - pad, ox + bs + pad, oy + bs + pad, oz + bs + pad];
}

function ownedCenter(level, bx, by, bz) {
  const h = level.voxel;
  const bs = h * level.brick;
  return [
    level.origin[0] + (bx + 0.5) * bs,
    level.origin[1] + (by + 0.5) * bs,
    level.origin[2] + (bz + 0.5) * bs,
  ];
}

function localU(level, bx, by, bz, x, y, z) {
  const h = level.voxel;
  const bs = h * level.brick;
  const apron = level.apron;
  // u = 0 at the first stored voxel centre, u = N-1 at the last.
  return [
    (x - (level.origin[0] + bx * bs)) / h + apron - 0.5,
    (y - (level.origin[1] + by * bs)) / h + apron - 0.5,
    (z - (level.origin[2] + bz * bs)) / h + apron - 0.5,
  ];
}

// One thousandth of a voxel. Float32 cell tests sit on the domain face; without this the GPU
// rejects the apron sample and falls through to the coarser Lipschitz bound.
const DOMAIN_EPS = 1e-3;
// Smallest sample an empty cell returns, in voxels (keeps a march moving at a cell corner; far inside E).
const EMPTY_MIN = 0.02;

function inDomain(u, N) {
  const e = DOMAIN_EPS;
  const hi = N - 1 + e;
  return u[0] >= -e && u[1] >= -e && u[2] >= -e && u[0] <= hi && u[1] <= hi && u[2] <= hi;
}

function codeAt(brick, N, i, j, k) {
  i = clamp(i, 0, N - 1); j = clamp(j, 0, N - 1); k = clamp(k, 0, N - 1);
  return brick.codes[(k * N + j) * N + i];
}

/** Trilinear interpolant of dequantized samples, minus E. Clamped indices. */
export function trilinear(level, brick, x, y, z) {
  const N = level.N;
  const [u, v, w] = localU(level, brick.coord[0], brick.coord[1], brick.coord[2], x, y, z);
  const x0 = Math.floor(u), y0 = Math.floor(v), z0 = Math.floor(w);
  const fx = u - x0, fy = v - y0, fz = w - z0;
  let acc = 0;
  for (let dz = 0; dz <= 1; dz++) {
    const wz = dz ? fz : 1 - fz;
    if (wz === 0) continue;
    for (let dy = 0; dy <= 1; dy++) {
      const wy = dy ? fy : 1 - fy;
      if (wy === 0) continue;
      for (let dx = 0; dx <= 1; dx++) {
        const wx = dx ? fx : 1 - fx;
        if (wx === 0) continue;
        const c = codeAt(brick, N, x0 + dx, y0 + dy, z0 + dz);
        acc += wx * wy * wz * dequant(c, level.band, level.bits);
      }
    }
  }
  return acc - level.E;
}

function anchorAt(level, brick, x, y, z) {
  const c = brick.center;
  return brick.anchor - level.lip * Math.hypot(x - c[0], y - c[1], z - c[2]);
}

function unpackCoord(packed) {
  const p = packed | 0;
  return [p & 255, (p >> 8) & 255, (p >> 16) & 255];
}

/**
 * Sample one LOD level. `opt.hit` receives { path } when provided.
 * Returns a conservative distance (see the file header).
 */
export function sampleLevel(level, x, y, z, opt) {
  const h = level.voxel;
  const bs = h * level.brick;
  const gx = level.grid[0], gy = level.grid[1], gz = level.grid[2];
  const mark = (path, d) => { if (opt?.hit) opt.hit.path = path; return d; };
  let bx = Math.floor((x - level.origin[0]) / bs);
  let by = Math.floor((y - level.origin[1]) / bs);
  let bz = Math.floor((z - level.origin[2]) / bs);

  const outsideGrid = bx < 0 || by < 0 || bz < 0 || bx >= gx || by >= gy || bz >= gz;
  if (!outsideGrid) {
    const id = cellIndex(level.grid, bx, by, bz);
    const slot = level.slot[id];
    if (slot > 0) {
      const brick = level.bricks[slot - 1];
      const u = localU(level, bx, by, bz, x, y, z);
      if (inDomain(u, level.N)) return mark('brick', trilinear(level, brick, x, y, z));
    } else if (slot === -1) {
      return mark('interior', -h);
    } else {
      // Empty or evicted cell: a neighbour's trilinear domain covers a 0.5 h skin.
      const lx = x - (level.origin[0] + bx * bs);
      const ly = y - (level.origin[1] + by * bs);
      const lz = z - (level.origin[2] + bz * bs);
      const skin = h * (0.5 + DOMAIN_EPS);
      const dx = lx < skin ? -1 : lx > bs - skin ? 1 : 0;
      const dy = ly < skin ? -1 : ly > bs - skin ? 1 : 0;
      const dz = lz < skin ? -1 : lz > bs - skin ? 1 : 0;
      if (dx || dy || dz) {
        const nx = bx + dx, ny = by + dy, nz = bz + dz;
        if (nx >= 0 && ny >= 0 && nz >= 0 && nx < gx && ny < gy && nz < gz) {
          const ns = level.slot[cellIndex(level.grid, nx, ny, nz)];
          if (ns > 0) {
            const nb = level.bricks[ns - 1];
            const u = localU(level, nx, ny, nz, x, y, z);
            if (inDomain(u, level.N)) return mark('apron', trilinear(level, nb, x, y, z));
          }
        }
      }
    }

    if (slot === 0) {
      // Empty cell: the bake proved f(centre) > lip * R, so f > 0 in the whole cell and
      // f(p) >= f(centre) - lip * |p - centre| > 0. Extrapolating from the nearest brick instead
      // goes negative a brick away from it, and a marcher reads a negative sample as a hit.
      const cx = level.origin[0] + (bx + 0.5) * bs, cy = level.origin[1] + (by + 0.5) * bs, cz = level.origin[2] + (bz + 0.5) * bs;
      const d = level.centre[id] - Math.abs(level.guard) - level.lip * Math.hypot(x - cx, y - cy, z - cz);
      return mark('empty', Math.max(d, EMPTY_MIN * h));
    }

    const feat = level.feature[id];
    if (feat >= 0) {
      const [fx, fy, fz] = unpackCoord(feat);
      const fs = level.slot[cellIndex(level.grid, fx, fy, fz)];
      const host = level.brickByCoord.get(feat);
      if (!host) return mark('floor', level.floorBound);
      let d = anchorAt(level, host, x, y, z);
      if (fs > 0) {
        const fb = level.bricks[fs - 1];
        const box = domainBox(level, fx, fy, fz);
        const q = closestOnBox(x, y, z, box[0], box[1], box[2], box[3], box[4], box[5]);
        const dq = trilinear(level, fb, q[0], q[1], q[2]) - level.lip * Math.hypot(x - q[0], y - q[1], z - q[2]);
        if (dq > d) d = dq;
      }
      return mark(fs > 0 ? 'coarse' : 'evict', d);
    }
  }

  // Outside the grid, or a cell with no occupied brick anywhere.
  const b = level.bounds;
  const q = closestOnBox(x, y, z, b[0], b[1], b[2], b[3], b[4], b[5]);
  const dist = Math.hypot(x - q[0], y - q[1], z - q[2]);
  return mark('floor', level.floorBound - level.lip * dist);
}

/**
 * Sample the map. `opt.level` forces a LOD. `opt.footprint` (metres per pixel) selects one:
 * the coarsest level whose voxel is still finer than footprint / lodBias, so the interpolation
 * error stays under the pixel. `opt.lod === false` keeps level 0.
 */
export function sampleBrick(map, x, y, z, opt = {}) {
  let level = 0;
  if (opt.level != null) level = opt.level | 0;
  else if (opt.lod !== false && opt.footprint > 0) level = levelForFootprint(map, opt.footprint);
  if (level < 0) level = 0;
  if (level >= map.levels.length) level = map.levels.length - 1;
  return sampleLevel(map.levels[level], x, y, z, opt);
}

export function levelForFootprint(map, footprint) {
  const bias = map.lodBias > 0 ? map.lodBias : 1.25;
  let L = 0;
  for (let i = 0; i < map.levels.length - 1; i++) {
    if (footprint >= map.levels[i].voxel * bias) L = i + 1;
  }
  return L;
}

export function gridAabb(level) {
  const bs = level.voxel * level.brick;
  return [
    level.origin[0], level.origin[1], level.origin[2],
    level.origin[0] + level.grid[0] * bs,
    level.origin[1] + level.grid[1] * bs,
    level.origin[2] + level.grid[2] * bs,
  ];
}

export function sdGrid(level, x, y, z) {
  const b = level.bounds;
  return sdBox(x, y, z, b[0], b[1], b[2], b[3], b[4], b[5]);
}
