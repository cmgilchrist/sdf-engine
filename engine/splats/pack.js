// GPU texture packing. Four RGBA32F texels per splat: position+opacity, linear scale, quaternion (xyzw),
// degree-0 colour. Higher SH bands (when the preset asks and the file has them) are one RGBA texel per
// coefficient, RGB in rgb, one splat after another.
import { SH_C0 } from './sh.js';

export const TEX_W = 2048;

export function baseColor(cloud, i) {
  if (cloud.rgb) return [cloud.rgb[i * 3], cloud.rgb[i * 3 + 1], cloud.rgb[i * 3 + 2]];
  const o = i * cloud.shCoeffs * 3;
  const sh = cloud.sh;
  return [0.5 + SH_C0 * sh[o], 0.5 + SH_C0 * sh[o + 1], 0.5 + SH_C0 * sh[o + 2]];
}

export function packData(cloud) {
  const n = cloud.count | 0;
  const texels = Math.max(4, n * 4);
  const height = Math.ceil(texels / TEX_W);
  const data = new Float32Array(TEX_W * height * 4);
  const { pos, scale, rot, opacity } = cloud;
  for (let i = 0; i < n; i++) {
    const o = i * 16;
    data[o] = pos[i * 3]; data[o + 1] = pos[i * 3 + 1]; data[o + 2] = pos[i * 3 + 2];
    data[o + 3] = opacity[i];
    data[o + 4] = scale[i * 3]; data[o + 5] = scale[i * 3 + 1]; data[o + 6] = scale[i * 3 + 2];
    data[o + 8] = rot[i * 4]; data[o + 9] = rot[i * 4 + 1]; data[o + 10] = rot[i * 4 + 2]; data[o + 11] = rot[i * 4 + 3];
    const c = baseColor(cloud, i);
    data[o + 12] = c[0]; data[o + 13] = c[1]; data[o + 14] = c[2];
  }
  return { data, width: TEX_W, height, count: n };
}

// degree is the preset cap. Returns null when there is nothing above DC.
export function packSh(cloud, degree) {
  const deg = Math.min(degree | 0, cloud.shDegree | 0);
  if (deg <= 0 || !cloud.sh) return null;
  const nRest = (deg + 1) * (deg + 1) - 1;
  const n = cloud.count | 0;
  const srcK = cloud.shCoeffs;
  const height = Math.max(1, Math.ceil((n * nRest) / TEX_W));
  const data = new Float32Array(TEX_W * height * 4);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < nRest; c++) {
      const o = (i * nRest + c) * 4;
      const s = (i * srcK + (c + 1)) * 3;
      data[o] = cloud.sh[s]; data[o + 1] = cloud.sh[s + 1]; data[o + 2] = cloud.sh[s + 2];
    }
  }
  return { data, width: TEX_W, height, texelsPer: nRest, degree: deg };
}
