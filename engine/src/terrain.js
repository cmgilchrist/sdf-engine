// GPU heightfield terrain (chase-engine system 4): a CPU master copy of the displacement field (Float32Array, metres above the
// procedural base) mirrored into an R16F 2D texture (scene.textures2d) that the terrain SDF samples (src/terrain.glsl.js).
// Stamps edit the CPU copy and mark rows dirty; upload(sr) re-sends only the dirty rows (texSubImage2D per row).
// Pure and deterministic: no clocks, no randomness; the same calls give bit-identical heights.
//
//   const terrain = createTerrain({ name: 'terHeight', size: [512, 512], extent: [-20, -20, 20, 20], base: 'dunes', maxSlope: 1.5 });
//   model.scene = terrain.extendScene(model.scene)   // adds scene.textures2d[name] + scene.uniforms[name + 'Range']
//   model.glsl  = terrain.glsl + ...                 // terrainSDF / terrainHeight / terrainNormal / terrainBase
//   onFrame(ctx): terrain.stamp(...) / add(...) / decay(...); terrain.upload(ctx.sr)
//
// Grid: sample (i, j) sits at x = x0 + i (x1 - x0) / (nx - 1), z = z0 + j (z1 - z0) / (nz - 1); texture row j = z, x fastest.
// heights[] holds the displacement above the base; total height = base(x, z) + displacement. Outside the extent the
// displacement fades to 0 within one cell (base only), on the CPU and in the shader alike.
import { terrainGlsl, normalizeBase, baseRange, baseHeightFn, baseSlopeBound, baseCurvBound } from './terrain.glsl.js';

// ---------------------------------------------------------------- float32 -> float16 (round to nearest even, subnormals, inf/nan)
const _f32 = new Float32Array(1), _u32 = new Uint32Array(_f32.buffer);
export function toHalf(v) {
  _f32[0] = v;
  const x = _u32[0];
  const sign = (x >>> 16) & 0x8000;
  const E = (x >>> 23) & 0xff;
  let m = x & 0x7fffff;
  if (E === 0xff) return sign | 0x7c00 | (m ? 0x200 : 0);          // inf / nan
  const e = E - 112;                                                // rebias 127 -> 15
  if (e >= 0x1f) return sign | 0x7c00;                              // overflow -> inf
  if (e <= 0) {                                                     // half subnormal (or zero)
    if (e < -10) return sign;
    m |= 0x800000;
    const sh = 14 - e;
    let h = m >>> sh;
    const rem = m & ((1 << sh) - 1), hb = 1 << (sh - 1);
    if (rem > hb || (rem === hb && (h & 1))) h++;
    return sign | h;
  }
  let h = (e << 10) | (m >>> 13);
  const rem = m & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (h & 1))) h++;             // a carry into the exponent is correct (may give inf)
  return sign | h;
}
export function fromHalf(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >>> 10) & 0x1f, m = h & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 0x1f) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}

// ---------------------------------------------------------------- example stamp kernels
// Kernel = fn(dx, dz, r01, hOld, hBase) -> new total height, with fn.radius as the default stamp radius.
// dx, dz: sample offset from the stamp centre (m); r01 = distance / radius; hOld = current total height; hBase = base height.
// These are idempotent (max / min against a target surface), so stamping every frame along a path does not pile up.
const smooth01 = (x) => { x = Math.min(1, Math.max(0, x)); return x * x * (3 - 2 * x); };
const kernel = (radius, fn) => Object.assign(fn, { radius });

// raised dome of `height` m above the base; never lowers the ground. Smooth (C1) at the rim.
// mound(...).dh(dx, dz, r01) is the bare bump for add(): a TRAVELLING mound that leaves no ridge is
//   terrain.add(xPrev, zPrev, r, (a, b, c) => -m.dh(a, b, c)); terrain.add(x, z, r, m.dh);
export function mound(radius, height) {
  const dh = (dx, dz, r01) => { const w = 1 - r01 * r01; return height * w * w; };
  return Object.assign(kernel(radius, (dx, dz, r01, hOld, hBase) => Math.max(hOld, hBase + dh(dx, dz, r01))), { dh });
}
// trench along (dirX, dirZ): parabolic section `width` m half-width, `depth` m below the base, low berms (0.3 depth)
// beside it, rounded ends. Blends toward the trench with a smooth weight (no cliffs into raised ground), only lowers
// inside, only raises on the berms.
export function furrow(dirX, dirZ, width, depth) {
  const L = Math.hypot(dirX, dirZ) || 1, nx = -dirZ / L, nz = dirX / L;
  return kernel(width * 2, (dx, dz, r01, hOld, hBase) => {
    const l = Math.abs(dx * nx + dz * nz) / width;
    const end = 1 - smooth01((r01 - 0.5) / 0.5);
    const wIn = (1 - smooth01((l - 0.5) / 0.9)) * end;               // 1 in the trench, 0 past 1.4 widths
    const dug = hOld + (hBase - depth * Math.max(0, 1 - l * l) - hOld) * wIn;
    const b = Math.max(0, 1 - Math.abs(l - 1.35) / 0.55);
    const berm = hBase + 0.3 * depth * b * b * (3 - 2 * b) * end;
    const v = Math.min(hOld, dug);
    return berm > v ? v + (berm - v) * b : v;                           // raise toward the berm, weight b
  });
}
// impact / eruption crater: bowl `depth` m deep out to 0.7 radius, rim `rim` m high at ~0.8 radius, fading to 0 at the radius;
// blended with a smooth weight like furrow()
export function crater(radius, depth, rim) {
  return kernel(radius, (dx, dz, r01, hOld, hBase) => {
    const bowl = -depth * Math.max(0, 1 - (r01 / 0.75) ** 2);
    const t = (r01 - 0.8) / (r01 < 0.8 ? 0.15 : 0.2);
    const ring = rim * Math.exp(-t * t * 2.5) * (1 - smooth01((r01 - 0.8) / 0.2));
    const w = 1 - smooth01((r01 - 0.6) / 0.4);
    const target = hBase + bowl + ring;
    const v = hOld + (target - hOld) * w;
    return bowl + ring < 0 ? Math.min(hOld, v) : Math.max(hOld, v);
  });
}

// ---------------------------------------------------------------- terrain
export function createTerrain({ name = 'terHeight', size = [256, 256], extent = [-20, -20, 20, 20], base = null, maxSlope = 1.5 } = {}) {
  if (!/^[A-Za-z_]\w*$/.test(name)) throw new Error(`createTerrain: bad name "${name}"`);
  const nx = Math.max(2, size[0] | 0), nz = Math.max(2, size[1] | 0);
  const [x0, z0, x1, z1] = extent.map(Number);
  if (!(x1 > x0 && z1 > z0)) throw new Error('createTerrain: extent must be [x0, z0, x1, z1] with x1 > x0, z1 > z0');
  const B = normalizeBase(base);
  const baseAt = baseHeightFn(B);
  const [bmin, bmax] = baseRange(B);
  const sx = (x1 - x0) / (nx - 1), sz = (z1 - z0) / (nz - 1);
  const N = nx * nz;
  const heights = new Float32Array(N);       // displacement above the base (m), master copy
  const half = new Uint16Array(N);           // upload mirror (0 = +0.0 half)
  const rowActive = new Uint8Array(nz);      // 0 => row is all zero
  const rowDirty = new Uint8Array(nz);
  let dmin = 0, dmax = 0;                    // displacement bound (always includes 0: outside the extent)
  const rangeName = `${name}Range`, slopeName = `${name}Slope`;
  const uploaded = new WeakMap();            // sr -> { range, slope } last sent
  let warned = false;
  // base height at every sample (exactly baseAt there), so stamps and slope tracking do not re-evaluate the base
  const baseGrid = new Float64Array(N);
  for (let j = 0, k = 0; j < nz; j++) for (let i = 0; i < nx; i++, k++) baseGrid[k] = baseAt(x0 + i * sx, z0 + j * sz);
  // slope tracking: rowSlope[j] = max |grad| of the bilinear total height over the cells between rows j and j+1 (0 when both
  // rows have no displacement: the analytic base bound covers them). Bound used by the SDF:
  //   s = min(maxSlope, max(baseSlope, 1.1 (max rowSlope + curvature x cell / 2)))   (the curvature term covers the base
  //   between samples), rounded up to 0.01.
  const baseSlope = Math.min(maxSlope, baseSlopeBound(B));
  const curvTerm = baseCurvBound(B) * Math.max(sx, sz) * 0.5;
  const rowSlope = new Float32Array(nz);
  let slopeWarned = false;
  function cellRowSlope(j) {
    if (j < 0 || j >= nz - 1 || (!rowActive[j] && !rowActive[j + 1])) return 0;
    let m2 = 0;
    for (let i = 0, k = j * nx; i < nx - 1; i++, k++) {
      const h00 = baseGrid[k] + heights[k], h01 = baseGrid[k + 1] + heights[k + 1];
      const h10 = baseGrid[k + nx] + heights[k + nx], h11 = baseGrid[k + nx + 1] + heights[k + nx + 1];
      const gx = Math.max(Math.abs(h01 - h00), Math.abs(h11 - h10)) / sx;
      const gz = Math.max(Math.abs(h10 - h00), Math.abs(h11 - h01)) / sz;
      const g2 = gx * gx + gz * gz;
      if (g2 > m2) m2 = g2;
    }
    return Math.sqrt(m2);
  }
  function slopeBound() {
    let m = 0;
    for (let j = 0; j < nz; j++) if (rowSlope[j] > m) m = rowSlope[j];
    const meas = m > 0 ? 1.1 * (m + curvTerm) : 0;
    if (m + curvTerm > maxSlope && !slopeWarned) { slopeWarned = true; console.warn(`terrain ${name}: measured slope ${meas.toFixed(2)} > maxSlope ${maxSlope} (the SDF may overstep; soften the stamps or raise maxSlope)`); }
    return Math.min(maxSlope, Math.ceil(Math.max(baseSlope, meas) * 100) / 100);
  }

  const glsl = terrainGlsl({ name, size: [nx, nz], extent: [x0, z0, x1, z1], base: B, maxSlope });
  const textures2d = { [name]: { size: [nx, nz], format: 'r16f', filter: 'linear', wrap: 'clamp' } };
  const uniforms = { [rangeName]: { type: 'vec2' }, [slopeName]: { type: 'float' } };

  // displacement, bilinear over the sample grid + the 1-cell fade outside (mirrors terrainDisp in GLSL)
  function dispAt(x, z) {
    const gx = (x - x0) / sx, gz = (z - z0) / sz;
    const o = Math.max(-gx, gx - (nx - 1), -gz, gz - (nz - 1));
    const m = Math.min(1, Math.max(0, 1 - o));
    if (m <= 0) return 0;
    const cx = Math.min(nx - 1, Math.max(0, gx)), cz = Math.min(nz - 1, Math.max(0, gz));
    const i = Math.min(nx - 2, Math.floor(cx)), j = Math.min(nz - 2, Math.floor(cz));
    const tx = cx - i, tz = cz - j, k = j * nx + i;
    const a = heights[k] + (heights[k + 1] - heights[k]) * tx;
    const b = heights[k + nx] + (heights[k + nx + 1] - heights[k + nx]) * tx;
    return (a + (b - a) * tz) * m;
  }
  const heightAt = (x, z) => baseAt(x, z) + dispAt(x, z);

  // visit samples within `radius` of (x, z): cb(k, dx, dz, r01, sampleX, sampleZ) -> new displacement or undefined
  function visit(x, z, radius, cb) {
    if (!(radius > 0)) return;
    const i0 = Math.max(0, Math.ceil((x - radius - x0) / sx)), i1 = Math.min(nx - 1, Math.floor((x + radius - x0) / sx));
    const j0 = Math.max(0, Math.ceil((z - radius - z0) / sz)), j1 = Math.min(nz - 1, Math.floor((z + radius - z0) / sz));
    const r2 = radius * radius, ir = 1 / radius;
    for (let j = j0; j <= j1; j++) {
      const pz = z0 + j * sz, dz = pz - z;
      let touched = false;
      for (let i = i0; i <= i1; i++) {
        const px = x0 + i * sx, dx = px - x, d2 = dx * dx + dz * dz;
        if (d2 > r2) continue;
        const k = j * nx + i;
        const v = cb(k, dx, dz, Math.sqrt(d2) * ir, px, pz);
        if (v === undefined || !Number.isFinite(v) || v === heights[k]) continue;
        heights[k] = v;
        if (v > dmax) dmax = v; else if (v < dmin) dmin = v;
        touched = true;
      }
      if (touched) { rowActive[j] = 1; rowDirty[j] = 1; }
    }
  }
  const argFn = (radius, fn) => (typeof radius === 'function' ? [radius.radius, radius] : [radius ?? fn?.radius, fn]);

  const t = {
    name, size: [nx, nz], extent: [x0, z0, x1, z1], cell: [sx, sz], base: B, maxSlope,
    heights, half, glsl, textures2d, uniforms,
    get minHeight() { return bmin + dmin; },   // bounds of the total height (conservative)
    get maxHeight() { return bmax + dmax; },
    baseAt, dispAt, heightAt,
    // merge textures2d + uniforms into a model scene block (returns a new object)
    extendScene(scene = {}) {
      return { ...scene, textures2d: { ...(scene.textures2d || {}), ...textures2d }, uniforms: { ...(scene.uniforms || {}), ...uniforms } };
    },
    // set: fn(dx, dz, r01, hOld, hBase) -> new TOTAL height (m); stamp(x, z, kernel) uses kernel.radius
    stamp(x, z, radius, fn) {
      [radius, fn] = argFn(radius, fn);
      visit(x, z, radius, (k, dx, dz, r01) => {
        const hb = baseGrid[k];
        return fn(dx, dz, r01, hb + heights[k], hb) - hb;
      });
    },
    // add: fn(dx, dz, r01) -> dh (m)
    add(x, z, radius, fn) {
      [radius, fn] = argFn(radius, fn);
      visit(x, z, radius, (k, dx, dz, r01) => { const d = fn(dx, dz, r01); return d ? heights[k] + d : undefined; });
    },
    // relax toward the base (target 0) or a target displacement (number, or Float32Array of N / a snapshot):
    // h += (target - h) (1 - exp(-k dt)). Toward 0 only active rows are touched; |h| < 1e-4 m snaps to 0.
    decay(k, dt, target = 0) {
      const a = 1 - Math.exp(-k * dt);
      if (!(a > 0)) return;
      const arr = target?.heights ?? (ArrayBuffer.isView(target) ? target : null);
      const tv = arr ? 0 : +target || 0;
      let lo = 0, hi = 0;
      for (let j = 0; j < nz; j++) {
        if (!rowActive[j] && !arr && tv === 0) continue;
        let any = false;
        for (let k = j * nx, e = k + nx; k < e; k++) {
          const tg = arr ? arr[k] : tv;
          let v = heights[k];
          v += (tg - v) * a;
          if (Math.abs(v - tg) < 1e-4) v = tg;
          heights[k] = v;
          if (v !== 0) { any = true; if (v > hi) hi = v; else if (v < lo) lo = v; }
        }
        rowDirty[j] = 1;
        rowActive[j] = any ? 1 : 0;
      }
      dmin = lo; dmax = hi;
    },
    // max |grad h| of the displacement + base over the active rows (finite differences on the grid); compare with maxSlope
    measureSlope() {
      let m = 0;
      for (let j = 0; j < nz - 1; j++) {
        if (!rowActive[j] && !rowActive[j + 1]) continue;
        const pz = z0 + j * sz;
        for (let i = 0; i < nx - 1; i++) {
          const k = j * nx + i, px = x0 + i * sx, hb = baseAt(px, pz);
          const gx = (heights[k + 1] + baseAt(px + sx, pz) - heights[k] - hb) / sx;
          const gz = (heights[k + nx] + baseAt(px, pz + sz) - heights[k] - hb) / sz;
          const g = Math.hypot(gx, gz);
          if (g > m) m = g;
        }
      }
      return m;
    },
    reset() {
      for (let j = 0; j < nz; j++) if (rowActive[j]) { heights.fill(0, j * nx, (j + 1) * nx); rowActive[j] = 0; rowDirty[j] = 1; }
      dmin = dmax = 0;
    },
    snapshot() { return { heights: heights.slice(), rowActive: rowActive.slice(), dmin, dmax }; },
    restore(s) {
      for (let j = 0; j < nz; j++) {
        if (!rowActive[j] && !s.rowActive[j]) continue;
        heights.set(s.heights.subarray(j * nx, (j + 1) * nx), j * nx);
        rowActive[j] = s.rowActive[j];
        rowDirty[j] = 1;
      }
      dmin = s.dmin; dmax = s.dmax;
    },
    // dirty rows -> half floats; rows whose half values did not change are dropped. Returns [[y0, y1), ...] runs.
    flush() {
      for (let j = 0; j < nz; j++) if (rowDirty[j] || (j + 1 < nz && rowDirty[j + 1])) rowSlope[j] = cellRowSlope(j);   // cells j..j+1
      const runs = [];
      let start = -1;
      for (let j = 0; j <= nz; j++) {
        let changed = false;
        if (j < nz && rowDirty[j]) {
          rowDirty[j] = 0;
          for (let k = j * nx, e = k + nx; k < e; k++) { const h = toHalf(heights[k]); if (h !== half[k]) { half[k] = h; changed = true; } }
        }
        if (changed && start < 0) start = j;
        if (!changed && start >= 0) { runs.push([start, j]); start = -1; }
      }
      return runs;
    },
    get slope() { return slopeBound(); },   // the Lipschitz slope bound the shader uses (after the last flush/upload)
    baseSlope,
    get dirtyRows() { let n = 0; for (let j = 0; j < nz; j++) n += rowDirty[j]; return n; },
    // push to a scene renderer: full texture the first time (per sr), then only changed rows; plus the height range uniform.
    // Returns the number of rows sent.
    upload(sr) {
      const runs = t.flush();
      const range = [t.minHeight, t.maxHeight];
      let rows = 0;
      if (!sr.textures2d?.[name] || !uploaded.has(sr)) { sr.setTexture(name, half); rows = nz; }
      else if (runs.length) { sr.setTexture(name, half, { rows: runs }); for (const r of runs) rows += r[1] - r[0]; }
      const slope = slopeBound();
      const last = uploaded.get(sr);
      if (!last || last.range[0] !== range[0] || last.range[1] !== range[1]) {
        if (sr.uniforms?.[rangeName]) sr.setUniform(rangeName, range);
        else if (!warned) { warned = true; console.warn(`terrain ${name}: scene.uniforms.${rangeName} is not declared (use terrain.extendScene)`); }
      }
      if ((!last || last.slope !== slope) && sr.uniforms?.[slopeName]) sr.setUniform(slopeName, slope);
      uploaded.set(sr, { range, slope });
      return rows;
    },
  };
  return t;
}
