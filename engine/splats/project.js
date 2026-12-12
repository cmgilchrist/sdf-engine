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
  // World scale applied after the gaussian's rotation, matching uScale in the vertex shader.
  userScale = [1, 1, 1],
}) {
  const rel = [pos[0] - camPos[0], pos[1] - camPos[1], pos[2] - camPos[2]];
  const x = dot(rel, camRight);
  const y = dot(rel, camUp);
  const z = -dot(rel, camBack);
  if (!(z > 0.05)) return { ok: false, z };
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
  const j00 = fx * invZ, j02 = -fx * x * invZ2;
  const j11 = fy * invZ, j12 = -fy * y * invZ2;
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
  const inv = 1 / det;
  const mid = 0.5 * (a + c);
  const lambda = mid + Math.sqrt(Math.max(0, mid * mid - det));
  const radius = sigma * Math.sqrt(Math.max(lambda, 0));
  const px = (x * invZ / (aspect * tanHalfFov) * 0.5 + 0.5) * res[0];
  const py = (y * invZ / tanHalfFov * 0.5 + 0.5) * res[1];
  return {
    ok: true, z, radius, center: [px, py],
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
