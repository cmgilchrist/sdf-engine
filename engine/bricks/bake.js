// CPU baker. `field(x, y, z)` is a Lipschitz distance (a true SDF has lip = 1). Bricks whose centre
// proves the whole brick is outside the narrow band are skipped; bricks proved deep inside become
// an interior sentinel; the rest store a narrow-band quantization with a one-voxel apron.
//
// Empty space does not store voxels. The sampler's lower bound there is the Lipschitz extrapolation
// of a resident brick (or of that brick's centre anchor, if the brick was evicted). See sample.js.

import { quantDown, dequant, interpError, quantLevels } from './quant.js';

const SQRT3 = Math.sqrt(3);

function packCoord(x, y, z) {
  return (x & 255) | ((y & 255) << 8) | ((z & 255) << 16);
}

function brickBytes(N, bits) {
  return N * N * N * (bits === 16 ? 2 : 1);
}

function ownedCenter(origin, bs, bx, by, bz) {
  return [origin[0] + (bx + 0.5) * bs, origin[1] + (by + 0.5) * bs, origin[2] + (bz + 0.5) * bs];
}

/**
 * Bake `field` into a brick map.
 *
 * opts:
 *   bounds: { min: [x,y,z], max: [x,y,z] }   world box that contains the narrow band
 *   voxel: number                            finest lattice spacing (metres)
 *   brick: 8                                 owned voxels along an edge
 *   apron: 1                                 extra voxels stored around the owned box (borders / gradients)
 *   bits: 8 | 16
 *   levels: 1..3                             LOD, voxel doubles each level
 *   lip: 1                                   Lipschitz constant of field
 *   bandVoxels: 8                            half-band in voxels (raised so a saturated sample cannot border outside air)
 *   guard: 1e-5                              subtracted before quantization (float noise)
 *   pad: 1                                   extra bricks of margin around bounds
 *   budgetBytes: Infinity                    atlas cap; bricks that do not fit are evicted (anchor fallback)
 *   focus: [x,y,z]                           working-set centre for the budget (default: bounds centre)
 *   lodBias: 1.25                            footprint LOD: step up when pixel size >= voxel * lodBias
 *   onProgress(level, done, total)
 */
function evalMany(field, xyz) {
  const n = xyz.length / 3;
  const out = new Float32Array(n);
  if (typeof field === 'function') {
    for (let i = 0; i < n; i++) out[i] = field(xyz[i * 3], xyz[i * 3 + 1], xyz[i * 3 + 2]);
    return out;
  }
  if (field && typeof field.many === 'function') return field.many(xyz);
  throw new Error('bakeBrickMap: field must be (x,y,z) => d or { many(xyz) }');
}

export function bakeBrickMap(field, opts = {}) {
  if (typeof field !== 'function' && typeof field?.many !== 'function') throw new Error('bakeBrickMap: field(x, y, z) is required');
  const min = opts.bounds?.min, max = opts.bounds?.max;
  if (!min || !max) throw new Error('bakeBrickMap: bounds.min and bounds.max are required');
  const voxel = +opts.voxel;
  if (!(voxel > 0)) throw new Error('bakeBrickMap: voxel must be > 0');
  const brick = opts.brick == null ? 8 : opts.brick | 0;
  const apron = opts.apron == null ? 1 : opts.apron | 0;
  const bits = opts.bits === 8 ? 8 : opts.bits === 16 ? 16 : null;
  if (!bits) throw new Error('bakeBrickMap: bits must be 8 or 16');
  if (brick < 2 || brick > 32) throw new Error('bakeBrickMap: brick must be in 2..32');
  if (apron < 1 || apron > 4) throw new Error('bakeBrickMap: apron must be in 1..4');
  const levelsN = Math.max(1, Math.min(3, opts.levels == null ? 1 : opts.levels | 0));
  const lip = opts.lip == null ? 1 : +opts.lip;
  if (!(lip > 0)) throw new Error('bakeBrickMap: lip must be > 0');
  const bandVoxels = opts.bandVoxels == null ? 8 : +opts.bandVoxels;
  const guard = opts.guard == null ? 1e-5 : +opts.guard;
  const pad = opts.pad == null ? 1 : +opts.pad;
  const N = brick + 2 * apron;
  const bytes = brickBytes(N, bits);

  const levels = [];
  for (let li = 0; li < levelsN; li++) {
    const h = voxel * 2 ** li;
    levels.push(bakeLevel(field, {
      min, max, h, brick, apron, N, bits, lip, bandVoxels, guard, pad, onProgress: opts.onProgress, level: li,
    }));
  }

  const map = {
    bits, brick, apron, N, lip,
    lodBias: opts.lodBias == null ? 1.25 : +opts.lodBias,
    brickBytes: bytes,
    levels,
    bricks: levels.reduce((n, L) => n + L.bricks.length, 0),
    builtBudget: null,
  };
  const focus = opts.focus || [
    (min[0] + max[0]) * 0.5, (min[1] + max[1]) * 0.5, (min[2] + max[2]) * 0.5,
  ];
  applyBudget(map, opts.budgetBytes == null ? Infinity : +opts.budgetBytes, focus, 0);
  return map;
}

function bakeLevel(field, o) {
  const { h, brick, apron, N, bits, lip, guard } = o;
  const bs = h * brick;
  const padW = Math.max(0, o.pad) * bs;
  const origin = [o.min[0] - padW, o.min[1] - padW, o.min[2] - padW];
  const hi = [o.max[0] + padW, o.max[1] + padW, o.max[2] + padW];
  const grid = [0, 1, 2].map((i) => Math.max(1, Math.ceil((hi[i] - origin[i]) / bs - 1e-8)));
  if (grid.some((g) => g > 255)) {
    throw new Error(`bakeBrickMap: brick grid ${grid.join('x')} exceeds 255 (increase voxel or shrink bounds)`);
  }
  const cells = grid[0] * grid[1] * grid[2];
  const R = 0.5 * bs * SQRT3;
  const band = Math.max(o.bandVoxels * lip * h, lip * h * SQRT3 + Math.abs(guard));
  const E = interpError(h, lip);
  const kind = new Int8Array(cells);
  const slot = new Int16Array(cells);
  const bricks = [];
  const brickByCoord = new Map();
  let floorBound = Infinity;
  let interior = 0, empty = 0;
  const idx = (x, y, z) => (z * grid[1] + y) * grid[0] + x;

  const centers = new Float32Array(cells * 3);
  {
    let p = 0;
    for (let bz = 0; bz < grid[2]; bz++) for (let by = 0; by < grid[1]; by++) for (let bx = 0; bx < grid[0]; bx++, p++) {
      const c = ownedCenter(origin, bs, bx, by, bz);
      centers[p * 3] = c[0]; centers[p * 3 + 1] = c[1]; centers[p * 3 + 2] = c[2];
    }
  }
  const fcAll = evalMany(field, centers);
  const nearCells = [];
  for (let i = 0; i < cells; i++) {
    const fc = fcAll[i];
    const bound = fc - lip * R;
    if (bound < floorBound) floorBound = bound;
    if (fc > lip * R) { kind[i] = 0; empty++; continue; }
    if (fc < -(lip * R + band)) { kind[i] = 2; slot[i] = -1; interior++; continue; }
    kind[i] = 1;
    const bx = i % grid[0];
    const by = ((i / grid[0]) | 0) % grid[1];
    const bz = (i / (grid[0] * grid[1])) | 0;
    nearCells.push([bx, by, bz]);
  }
  if (nearCells.length > 32767) {
    throw new Error(`bakeBrickMap: ${nearCells.length} near bricks exceeds 32767 (increase voxel)`);
  }
  const N3 = N * N * N;
  const vxyz = new Float32Array(nearCells.length * N3 * 3);
  for (let n = 0; n < nearCells.length; n++) {
    const [bx, by, bz] = nearCells[n];
    const baseX = origin[0] + (bx * brick - apron) * h;
    const baseY = origin[1] + (by * brick - apron) * h;
    const baseZ = origin[2] + (bz * brick - apron) * h;
    let vi = 0;
    const base = n * N3 * 3;
    for (let k = 0; k < N; k++) {
      const pz = baseZ + (k + 0.5) * h;
      for (let j = 0; j < N; j++) {
        const py = baseY + (j + 0.5) * h;
        for (let i = 0; i < N; i++, vi++) {
          const o3 = base + vi * 3;
          vxyz[o3] = baseX + (i + 0.5) * h; vxyz[o3 + 1] = py; vxyz[o3 + 2] = pz;
        }
      }
    }
  }
  const vdist = nearCells.length ? evalMany(field, vxyz) : new Float32Array(0);
  for (let n = 0; n < nearCells.length; n++) {
    const [bx, by, bz] = nearCells[n];
    const codes = bits === 8 ? new Uint8Array(N3) : new Uint16Array(N3);
    const base = n * N3;
    for (let vi = 0; vi < N3; vi++) codes[vi] = quantDown(vdist[base + vi], band, bits, guard);
    const iMid = apron + ((brick - 1) >> 1);
    const dV = dequant(codes[(iMid * N + iMid) * N + iMid], band, bits);
    const baseX = origin[0] + (bx * brick - apron) * h;
    const baseY = origin[1] + (by * brick - apron) * h;
    const baseZ = origin[2] + (bz * brick - apron) * h;
    const vpos = [baseX + (iMid + 0.5) * h, baseY + (iMid + 0.5) * h, baseZ + (iMid + 0.5) * h];
    const c = ownedCenter(origin, bs, bx, by, bz);
    const anchor = dV - lip * Math.hypot(vpos[0] - c[0], vpos[1] - c[1], vpos[2] - c[2]);
    const packed = packCoord(bx, by, bz);
    const brickRec = { coord: [bx, by, bz], codes, anchor, center: c, index: bricks.length, lastFrame: 0 };
    bricks.push(brickRec);
    brickByCoord.set(packed, brickRec);
    slot[idx(bx, by, bz)] = brickRec.index + 1;
  }
  o.onProgress?.(o.level, cells, cells);
  if (!Number.isFinite(floorBound)) floorBound = 0;

  const feature = new Int32Array(cells);
  feature.fill(-1);
  const qx = new Int32Array(cells), qy = new Int32Array(cells), qz = new Int32Array(cells);
  let qt = 0, qh = 0;
  for (const b of bricks) {
    const id = idx(b.coord[0], b.coord[1], b.coord[2]);
    feature[id] = packCoord(b.coord[0], b.coord[1], b.coord[2]);
    qx[qt] = b.coord[0]; qy[qt] = b.coord[1]; qz[qt] = b.coord[2]; qt++;
  }
  const step = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  while (qh < qt) {
    const x = qx[qh], y = qy[qh], z = qz[qh];
    const src = feature[idx(x, y, z)];
    qh++;
    for (let s = 0; s < 6; s++) {
      const nx = x + step[s][0], ny = y + step[s][1], nz = z + step[s][2];
      if (nx < 0 || ny < 0 || nz < 0 || nx >= grid[0] || ny >= grid[1] || nz >= grid[2]) continue;
      const nid = idx(nx, ny, nz);
      if (feature[nid] >= 0) continue;
      feature[nid] = src;
      qx[qt] = nx; qy[qt] = ny; qz[qt] = nz; qt++;
    }
  }

  const bounds = [
    origin[0], origin[1], origin[2],
    origin[0] + grid[0] * bs, origin[1] + grid[1] * bs, origin[2] + grid[2] * bs,
  ];
  return {
    voxel: h, brick, apron, N, bits, band, E, guard, lip, origin, grid, bounds, floorBound,
    kind, slot, feature, bricks, brickByCoord, interior, empty, near: bricks.length,
    // Field value at every cell centre. An empty cell keeps it as its own Lipschitz anchor (see sample.js).
    centre: fcAll,
    z0: 0,
  };
}

function dist2(a, b) {
  const dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Keep the bricks nearest `focus` that fit in `budgetBytes` (LRU working set: anything outside
 * that set is evicted, oldest first when the set itself must be trimmed). Evicted bricks stay
 * on the CPU; the sampler falls back to their centre anchor, which is still a lower bound.
 * Rebuilds the GPU images on `map.gpu`.
 */
export function applyBudget(map, budgetBytes, focus, frame = 0) {
  const bytes = map.brickBytes;
  const finite = Number.isFinite(budgetBytes) && budgetBytes >= 0;
  const cap = finite ? Math.floor(budgetBytes / Math.max(1, bytes)) : Infinity;
  const all = [];
  for (const L of map.levels) for (const b of L.bricks) all.push(b);
  // Atlas layout is frozen on the first call so the GLSL constants (columns, width) stay valid.
  if (map.slotCap == null) map.slotCap = Math.min(all.length, cap);
  const fx = focus || [0, 0, 0];
  all.sort((a, b) => dist2(a.center, fx) - dist2(b.center, fx) || a.lastFrame - b.lastFrame || a.index - b.index);
  const keep = new Set();
  const nKeep = Math.min(all.length, map.slotCap, cap);
  for (let i = 0; i < nKeep; i++) {
    all[i].lastFrame = frame;
    keep.add(all[i]);
  }
  // If the budget does not cover the nearest set (cap 0), keep stays empty.
  for (const L of map.levels) {
    const [gx, gy] = L.grid;
    const idx = (x, y, z) => (z * gy + y) * gx + x;
    for (const b of L.bricks) {
      const id = idx(b.coord[0], b.coord[1], b.coord[2]);
      L.slot[id] = keep.has(b) ? b.index + 1 : -2;
    }
  }
  map.focus = fx.slice();
  map.frame = frame;
  map.budgetBytes = finite ? budgetBytes : Infinity;
  map.resident = keep.size;
  packGpu(map);
  map.stats = statsOf(map);
  return map;
}

/** Touch `brick` so a later applyBudget prefers it over an older resident at the same distance. */
export function touchBrick(brick, frame) { brick.lastFrame = frame; }

function statsOf(map) {
  const g = map.gpu;
  const atlasBytes = g.atlas.byteLength;
  const indirBytes = g.indir.byteLength;
  const featBytes = g.feat.byteLength;
  const anchBytes = g.anch.byteLength;
  const header = indirBytes + featBytes + anchBytes;
  const residentPayload = map.resident * map.brickBytes;
  let cpu = 0, near = 0, interior = 0, empty = 0;
  const levels = map.levels.map((L) => {
    cpu += L.near * map.brickBytes;
    near += L.near; interior += L.interior; empty += L.empty;
    return {
      voxel: L.voxel, band: L.band, E: L.E, grid: L.grid.slice(),
      near: L.near, interior: L.interior, empty: L.empty, floorBound: L.floorBound,
    };
  });
  return {
    bits: map.bits, brick: map.brick, apron: map.apron, N: map.N, lip: map.lip,
    levels, near, interior, empty,
    cpuBytes: cpu,
    residentBricks: map.resident,
    residentPayload,
    atlasBytes,
    indirBytes, featBytes, anchBytes,
    gpuBytes: residentPayload + header,
    allocatedBytes: atlasBytes + header,
    budgetBytes: map.budgetBytes,
    maxInterpError: map.levels[0].E,
    quantBins: quantLevels(map.bits),
  };
}

/**
 * Pack resident bricks into one rgba8 atlas and stack every LOD into indir / feature / anchor volumes.
 * Atlas slot order is the resident brick order (level-major, then brick index).
 */
export function packGpu(map) {
  const residents = [];
  for (const L of map.levels) {
    for (const b of L.bricks) {
      const id = ((b.coord[2] * L.grid[1] + b.coord[1]) * L.grid[0]) + b.coord[0];
      if (L.slot[id] > 0) residents.push({ L, b });
    }
  }
  const N = map.N;
  const bits = map.bits;
  const bw = N;
  const texels = Math.ceil((N * N * N) / (bits === 8 ? 4 : 2));
  const bh = Math.ceil(texels / bw);
  // slotCap is the allocated atlas, not the current resident count (eviction must not resize it).
  const capacity = Math.max(1, map.slotCap || residents.length);
  const maxW = 4096, maxH = 4096;
  const cols = Math.max(1, Math.min(capacity, Math.floor(maxW / bw)));
  const rows = Math.ceil(capacity / cols);
  const width = cols * bw;
  const height = Math.max(1, rows * bh);
  if (height > maxH || width > maxW) {
    throw new Error(`bakeBrickMap: atlas ${width}x${height} exceeds 4096 (raise voxel or the budget)`);
  }
  const atlas = new Uint8Array(width * height * 4);
  const atlasOf = new Map();
  residents.forEach(({ L, b }, slot) => {
    atlasOf.set(b, slot);
    writeBrick(atlas, width, { bw, bh, N, bits, cols }, slot, b.codes);
  });

  let maxX = 1, maxY = 1, depth = 0;
  for (const L of map.levels) {
    L.z0 = depth;
    depth += L.grid[2];
    if (L.grid[0] > maxX) maxX = L.grid[0];
    if (L.grid[1] > maxY) maxY = L.grid[1];
  }
  const indir = new Float32Array(maxX * maxY * depth);
  const feat = new Float32Array(maxX * maxY * depth);
  const anch = new Float32Array(maxX * maxY * depth);
  for (const L of map.levels) {
    const [gx, gy, gz] = L.grid;
    for (let bz = 0; bz < gz; bz++) {
      for (let by = 0; by < gy; by++) {
        for (let bx = 0; bx < gx; bx++) {
          const id = (bz * gy + by) * gx + bx;
          const di = ((L.z0 + bz) * maxY + by) * maxX + bx;
          const s = L.slot[id];
          if (s > 0) {
            const b = L.bricks[s - 1];
            indir[di] = atlasOf.get(b) + 1;
          } else indir[di] = s;
          const f = L.feature[id];
          feat[di] = f;
          if (s === 0) {
            // Empty cell: its own centre value, minus the guard. Always > lip * R, so the bound stays positive.
            anch[di] = L.centre[id] - Math.abs(L.guard);
          } else if (f >= 0) {
            const b = L.brickByCoord.get(f);
            anch[di] = b ? b.anchor : 0;
          }
        }
      }
    }
  }
  map.layout = { bw, bh, cols, rows, width, height, N, bits };
  map.gpu = {
    atlas, atlasW: width, atlasH: height,
    indir, feat, anch,
    size3: [maxX, maxY, depth],
  };
  return map.gpu;
}

export function writeBrick(atlas, width, layout, atlasSlot, codes) {
  const { bw, bh, N, bits, cols } = layout;
  const col = atlasSlot % cols;
  const row = Math.floor(atlasSlot / cols);
  const ox = col * bw;
  const oy = row * bh;
  const N3 = N * N * N;
  if (bits === 8) {
    for (let vi = 0; vi < N3; vi++) {
      const texel = vi >> 2;
      const x = ox + (texel % bw);
      const y = oy + ((texel / bw) | 0);
      atlas[(y * width + x) * 4 + (vi & 3)] = codes[vi];
    }
  } else {
    for (let vi = 0; vi < N3; vi++) {
      const texel = vi >> 1;
      const x = ox + (texel % bw);
      const y = oy + ((texel / bw) | 0);
      const o = (y * width + x) * 4;
      const c = codes[vi];
      if ((vi & 1) === 0) { atlas[o] = c & 255; atlas[o + 1] = (c >> 8) & 255; }
      else { atlas[o + 2] = c & 255; atlas[o + 3] = (c >> 8) & 255; }
    }
  }
}

/** Read one code back out of a packed atlas (round-trip check and the GPU formula). */
export function readAtlasCode(atlas, width, layout, atlasSlot, i, j, k) {
  const { bw, bh, N, bits, cols } = layout;
  const vi = i + N * (j + N * k);
  const col = atlasSlot % cols;
  const row = Math.floor(atlasSlot / cols);
  const group = bits === 8 ? vi >> 2 : vi >> 1;
  const x = col * bw + (group % bw);
  const y = row * bh + ((group / bw) | 0);
  const o = (y * width + x) * 4;
  if (bits === 8) return atlas[o + (vi & 3)];
  return (vi & 1) === 0 ? atlas[o] + atlas[o + 1] * 256 : atlas[o + 2] + atlas[o + 3] * 256;
}

export { packCoord };
