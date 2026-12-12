// EWA projection of one 3D Gaussian to a 2D screen covariance (Zwicker 2001, as used by 3D Gaussian
// Splatting). The camera is the engine's: Y up, looking down -Z, so view Z is positive in front of
// the camera. camRight / camUp / camBack are the camera matrix columns (three.js matrixWorld).
// Kept in lockstep with the vertex shader in splat.glsl.js.
import { quat } from '../scene/quat.js';

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export function projectSplat({
  pos, scale, rot,
  camPos, camRight, camUp, camBack,
  tanHalfFov, aspect, res,
  sigma = 3, lowPass = 0.3,
  // Footprint terms of the vertex shader: opacity sets the quad extent (the radius where alpha is
  // 1/255, at most sigma), maxRadius clamps the eigenvalues, near / nearFade clip and fade.
  opacity = 1, maxRadius = Infinity, near = 0.05, nearFade = near,
  // World scale applied after the gaussian's rotation, matching uScale in the vertex shader.
  userScale = [1, 1, 1],
}) {
  const rel = [pos[0] - camPos[0], pos[1] - camPos[1], pos[2] - camPos[2]];
  const x = dot(rel, camRight);
  const y = dot(rel, camUp);
  const z = -dot(rel, camBack);
  if (!(z > near)) return { ok: false, z };
  const ft = nearFade > near ? Math.min(1, Math.max(0, (z - near) / (nearFade - near))) : 1;
  const alpha = opacity * ft * ft * (3 - 2 * ft);
  if (!(alpha >= 1 / 255)) return { ok: false, z };
  const us = userScale;
  const mul = (v) => [v[0] * us[0], v[1] * us[1], v[2] * us[2]];
  const ax = mul(quat.rotate(rot, [scale[0], 0, 0]));
  const ay = mul(quat.rotate(rot, [0, scale[1], 0]));
  const az = mul(quat.rotate(rot, [0, 0, scale[2]]));
  const view = (a) => [dot(a, camRight), dot(a, camUp), -dot(a, camBack)];
  const vx = view(ax), vy = view(ay), vz = view(az);
  const s00 = vx[0] * vx[0] + vy[0] * vy[0] + vz[0] * vz[0];
  const s01 = vx[0] * vx[1] + vy[0] * vy[1] + vz[0] * vz[1];
  const s02 = vx[0] * vx[2] + vy[0] * vy[2] + vz[0] * vz[2];
  const s11 = vx[1] * vx[1] + vy[1] * vy[1] + vz[1] * vz[1];
  const s12 = vx[1] * vx[2] + vy[1] * vy[2] + vz[1] * vz[2];
  const s22 = vx[2] * vx[2] + vy[2] * vy[2] + vz[2] * vz[2];
  const fx = res[1] / (2 * tanHalfFov);
  const fy = fx;
  const invZ = 1 / z, invZ2 = invZ * invZ;
  const limX = 1.3 * aspect * tanHalfFov, limY = 1.3 * tanHalfFov;
  const jx = Math.min(limX, Math.max(-limX, x * invZ)) * z;
  const jy = Math.min(limY, Math.max(-limY, y * invZ)) * z;
  const j00 = fx * invZ, j02 = -fx * jx * invZ2;
  const j11 = fy * invZ, j12 = -fy * jy * invZ2;
  const r0c0 = j00 * s00 + j02 * s02;
  const r0c1 = j00 * s01 + j02 * s12;
  const r0c2 = j00 * s02 + j02 * s22;
  const r1c1 = j11 * s11 + j12 * s12;
  const r1c2 = j11 * s12 + j12 * s22;
  let a = r0c0 * j00 + r0c2 * j02;
  let b = r0c1 * j11 + r0c2 * j12;
  let c = r1c1 * j11 + r1c2 * j12;
  a += lowPass;
  c += lowPass;
  const det = a * c - b * b;
  if (!(det > 1e-8)) return { ok: false, z };
  const mid = 0.5 * (a + c);
  const dev = Math.hypot(0.5 * (a - c), b);
  const l1 = mid + dev, l2 = Math.max(mid - dev, 0.1);
  let v1 = a >= c ? [1, 0] : [0, 1];
  if (Math.abs(b) > 1e-6 * l1) { const n = Math.hypot(b, l1 - a); v1 = [b / n, (l1 - a) / n]; }
  const extent = Math.min(sigma, Math.sqrt(2 * Math.log(255 * alpha)));
  const sMax = maxRadius / sigma;
  const s1 = Math.min(Math.sqrt(l1), sMax), s2 = Math.min(Math.sqrt(l2), sMax);
  const radius = extent * s1;
  // Covariance after the clamp: same axes, clamped eigenvalues.
  a = s1 * s1 * v1[0] * v1[0] + s2 * s2 * v1[1] * v1[1];
  b = (s1 * s1 - s2 * s2) * v1[0] * v1[1];
  c = s1 * s1 * v1[1] * v1[1] + s2 * s2 * v1[0] * v1[0];
  const inv = 1 / (a * c - b * b);
  const px = (x * invZ / (aspect * tanHalfFov) * 0.5 + 0.5) * res[0];
  const py = (y * invZ / tanHalfFov * 0.5 + 0.5) * res[1];
  return {
    ok: true, z, radius, center: [px, py], alpha, extent,
    axis: v1, sigmaPx: [s1, s2],
    cov: [a, b, c],
    conic: [c * inv, -b * inv, a * inv],
  };
}

// A splat fragment is in front of the SDF surface when its ray distance is not past the hit.
// tSdf >= miss means the ray missed the SDF (the splat shows). Bias is in metres.
export function splatInFront(tSplat, tSdf, { bias = 0.002, slope = 0.001, miss = 2.9e4 } = {}) {
  if (!(tSdf < miss)) return true;
  return tSplat <= tSdf * (1 + slope) + bias;
}

// Ray distance of a view-space depth z along a world ray rd (unit) with camera forward.
export function rayDistance(zView, rd, forward) {
  return zView / Math.max(dot(rd, forward), 1e-4);
}
