// GLSL sampler. Mirrors sampleLevel() in sample.js; both must move together.
// Textures (declared by the scene, nearest, clamp):
//   brkAtlas  rgba8 2D     packed codes (4 voxels per texel at 8-bit, 2 at 16-bit)
//   brkIndir  r32f  3D     0 empty, -1 interior, -2 evicted, >0 atlas slot + 1
//   brkFeat   r32f  3D     packed coordinate of the nearest occupied brick, or -1
//   brkAnch   r32f  3D     empty cell: the field at the cell centre. Otherwise the Lipschitz anchor of
//                          the nearest occupied brick (the stand-in for an evicted brick)

const f = (x) => {
  const s = (+x).toPrecision(8);
  return s.includes('.') || s.includes('e') || s.includes('E') ? s : s + '.0';
};

function levelBody(id, L) {
  const o = L.origin, g = L.grid;
  return `
float brkL${id}(vec3 p) {
  const vec3 org = vec3(${f(o[0])}, ${f(o[1])}, ${f(o[2])});
  const float h = ${f(L.voxel)};
  const float bs = ${f(L.voxel * L.brick)};
  const float band = ${f(L.band)};
  const float Err = ${f(L.E)};
  const float floorB = ${f(L.floorBound)};
  const int z0 = ${L.z0 | 0};
  const ivec3 grd = ivec3(${g[0]}, ${g[1]}, ${g[2]});
  int bx = int(floor((p.x - org.x) / bs));
  int by = int(floor((p.y - org.y) / bs));
  int bz = int(floor((p.z - org.z) / bs));
  bool inside = bx >= 0 && by >= 0 && bz >= 0 && bx < grd.x && by < grd.y && bz < grd.z;
  if (inside) {
    int slot = int(floor(texelFetch(brkIndir, ivec3(bx, by, bz + z0), 0).r + 0.5));
    if (slot > 0) {
      vec3 u = (p - (org + vec3(float(bx), float(by), float(bz)) * bs)) / h + float(BRK_APRON) - 0.5;
      if (brkIn(u)) return brkTri(slot - 1, bx, by, bz, p, org, h, band, Err);
    } else if (slot == -1) {
      return -h;
    } else {
      vec3 rel = p - (org + vec3(float(bx), float(by), float(bz)) * bs);
      float skin = h * (0.5 + 1.0e-3);
      int dx = rel.x < skin ? -1 : (rel.x > bs - skin ? 1 : 0);
      int dy = rel.y < skin ? -1 : (rel.y > bs - skin ? 1 : 0);
      int dz = rel.z < skin ? -1 : (rel.z > bs - skin ? 1 : 0);
      if (dx != 0 || dy != 0 || dz != 0) {
        int nx = bx + dx, ny = by + dy, nz = bz + dz;
        if (nx >= 0 && ny >= 0 && nz >= 0 && nx < grd.x && ny < grd.y && nz < grd.z) {
          int ns = int(floor(texelFetch(brkIndir, ivec3(nx, ny, nz + z0), 0).r + 0.5));
          if (ns > 0) {
            vec3 u = (p - (org + vec3(float(nx), float(ny), float(nz)) * bs)) / h + float(BRK_APRON) - 0.5;
            if (brkIn(u)) return brkTri(ns - 1, nx, ny, nz, p, org, h, band, Err);
          }
        }
      }
    }
    if (slot == 0) {
      // Empty cell: brkAnch holds the field at this cell's centre, which the bake proved > lip * R.
      vec3 ctr0 = org + (vec3(float(bx), float(by), float(bz)) + 0.5) * bs;
      float d0 = texelFetch(brkAnch, ivec3(bx, by, bz + z0), 0).r - BRK_LIP * length(p - ctr0);
      return max(d0, ${f(0.02)} * h);
    }
    int pk = int(floor(texelFetch(brkFeat, ivec3(bx, by, bz + z0), 0).r + 0.5));
    if (pk >= 0) {
      int fx = pk & 255;
      int fy = (pk >> 8) & 255;
      int fz = (pk >> 16) & 255;
      float anch = texelFetch(brkAnch, ivec3(bx, by, bz + z0), 0).r;
      vec3 ctr = org + (vec3(float(fx), float(fy), float(fz)) + 0.5) * bs;
      float d = anch - BRK_LIP * length(p - ctr);
      int fs = int(floor(texelFetch(brkIndir, ivec3(fx, fy, fz + z0), 0).r + 0.5));
      if (fs > 0) {
        float pad = 0.5 * h;
        vec3 bmin = org + vec3(float(fx), float(fy), float(fz)) * bs - vec3(pad);
        vec3 bmax = bmin + vec3(bs + 2.0 * pad);
        vec3 q = clamp(p, bmin, bmax);
        float dq = brkTri(fs - 1, fx, fy, fz, q, org, h, band, Err) - BRK_LIP * length(p - q);
        d = max(d, dq);
      }
      return d;
    }
  }
  vec3 lo = org;
  vec3 hi = org + vec3(grd) * bs;
  vec3 q = clamp(p, lo, hi);
  return floorB - BRK_LIP * length(p - q);
}
`;
}

/**
 * Sampler source for a baked map. `fn` is the function the scene calls:
 *   float <fn>(vec3 p, float footprint)  footprint in metres per pixel; <= 0 forces the finest level.
 *   float <fn>Tight(vec3 p, float footprint)  the same field with the surface on the interpolant's zero set (for drawing).
 * Requires ENGINE_TEX2D, ENGINE_TEX3D and the four textures named above.
 */
export function brickSampleGLSL(map, { fn = 'brkSample' } = {}) {
  if (!map?.gpu || !map.layout) throw new Error('brickSampleGLSL: bake a map before emitting GLSL');
  const { cols, bw, bh } = map.layout;
  const levels = map.levels;
  const bias = map.lodBias > 0 ? map.lodBias : 1.25;
  const levelsN = quantLevelsSafe(map.bits);
  let lod = '  int L = 0;\n';
  for (let i = 0; i < levels.length - 1; i++) {
    lod += `  if (footprint >= ${f(levels[i].voxel * bias)}) L = ${i + 1};\n`;
  }
  let dispatch = '';
  if (levels.length === 1) dispatch = '  return brkL0(p);\n';
  else {
    dispatch = '  if (L <= 0) return brkL0(p);\n';
    for (let i = 1; i < levels.length - 1; i++) dispatch += `  if (L == ${i}) return brkL${i}(p);\n`;
    dispatch += `  return brkL${levels.length - 1}(p);\n`;
  }
  return `
// ---- sparse brick map (engine/bricks). Conservative narrow-band distance, Lip ${f(map.lip)}.
const int BRK_BITS = ${map.bits};
const int BRK_N = ${map.N};
const int BRK_APRON = ${map.apron};
const int BRK_BRICK = ${map.brick};
const int BRK_COLS = ${cols};
const int BRK_BW = ${bw};
const int BRK_BH = ${bh};
const float BRK_LIP = ${f(map.lip)};
const float BRK_LEVELS = ${f(levelsN)};
bool brkIn(vec3 u) {
  const float e = 1.0e-3;
  return all(greaterThanEqual(u, vec3(-e))) && all(lessThanEqual(u, vec3(float(BRK_N - 1) + e)));
}
float brkDeq(float code, float band) {
  return -band + (code / BRK_LEVELS) * (2.0 * band);
}
float brkCode(int atlasSlot, int i, int j, int k) {
  int vi = i + BRK_N * (j + BRK_N * k);
  int group = BRK_BITS == 8 ? (vi >> 2) : (vi >> 1);
  int col = atlasSlot - (atlasSlot / BRK_COLS) * BRK_COLS;
  int row = atlasSlot / BRK_COLS;
  int x = col * BRK_BW + (group - (group / BRK_BW) * BRK_BW);
  int y = row * BRK_BH + (group / BRK_BW);
  vec4 t = texelFetch(brkAtlas, ivec2(x, y), 0);
  if (BRK_BITS == 8) {
    int ch = vi & 3;
    float u = ch == 0 ? t.r : (ch == 1 ? t.g : (ch == 2 ? t.b : t.a));
    return floor(u * 255.0 + 0.5);
  }
  if ((vi & 1) == 0) return floor(t.r * 255.0 + 0.5) + floor(t.g * 255.0 + 0.5) * 256.0;
  return floor(t.b * 255.0 + 0.5) + floor(t.a * 255.0 + 0.5) * 256.0;
}
float brkTri(int atlasSlot, int bx, int by, int bz, vec3 p, vec3 org, float h, float band, float Err) {
  float bs = h * float(BRK_BRICK);
  vec3 u = (p - (org + vec3(float(bx), float(by), float(bz)) * bs)) / h + float(BRK_APRON) - 0.5;
  ivec3 i0 = ivec3(floor(u));
  vec3 fr = u - vec3(i0);
  float acc = 0.0;
  for (int dz = 0; dz < 2; dz++) {
    for (int dy = 0; dy < 2; dy++) {
      for (int dx = 0; dx < 2; dx++) {
        float wx = dx == 1 ? fr.x : 1.0 - fr.x;
        float wy = dy == 1 ? fr.y : 1.0 - fr.y;
        float wz = dz == 1 ? fr.z : 1.0 - fr.z;
        ivec3 iv = clamp(i0 + ivec3(dx, dy, dz), ivec3(0), ivec3(BRK_N - 1));
        acc += wx * wy * wz * brkDeq(brkCode(atlasSlot, iv.x, iv.y, iv.z), band);
      }
    }
  }
  return acc - Err;
}
${levels.map((L, i) => levelBody(i, L)).join('\n')}
float ${fn}(vec3 p, float footprint) {
${lod}${dispatch}}
// Display variant. The conservative sample puts its zero set E outside the interpolant's, so a
// surface drawn from it is fattened by E. This one removes the E correction smoothly over the last
// 2E: zero set = the interpolant's zero set, value = the conservative sample from 2E outwards.
// It is monotone in the sample (slope 0.25..1) and never above the raw interpolant; inside 2E of
// the surface it is no longer a proven lower bound (a feature thinner than a voxel can be overstepped
// by at most E, which the lattice cannot represent anyway).
float ${fn}Tight(vec3 p, float footprint) {
${lod}  float e = ${f(levels[0].E)};
${levels.slice(1).map((L, i) => `  if (L == ${i + 1}) e = ${f(L.E)};
`).join('')}  float d = ${fn}(p, footprint);
  return d + e * (1.0 - smoothstep(0.0, 2.0 * e, d + e));
}
float ${fn}Ready() { return brkAtlasReady * brkIndirReady * brkFeatReady * brkAnchReady; }
`;
}

function quantLevelsSafe(bits) { return bits === 8 ? 255 : 65535; }

/** scene.textures2d / scene.textures3d entries for the current residency. */
export function brickTextures(map) {
  const g = map.gpu;
  return {
    textures2d: {
      brkAtlas: { data: g.atlas, size: [g.atlasW, g.atlasH], format: 'rgba8', filter: 'nearest', wrap: 'clamp' },
    },
    textures3d: {
      brkIndir: { data: g.indir, size: g.size3.slice(), format: 'r32f', filter: 'nearest' },
      brkFeat: { data: g.feat, size: g.size3.slice(), format: 'r32f', filter: 'nearest' },
      brkAnch: { data: g.anch, size: g.size3.slice(), format: 'r32f', filter: 'nearest' },
    },
  };
}
