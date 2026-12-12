// engine/scene quaternions [x, y, z, w] (unit, Hamilton product). Pure functions, arrays in / new arrays out.
const identity = () => [0, 0, 0, 1];
function normalize(q) {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}
/** a * b (apply b first, then a) */
function multiply(a, b) {
  const [ax, ay, az, aw] = a, [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}
/** rotate vector v by unit quaternion q */
function rotate(q, v) {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)];
}
function fromAxisAngle(axis, angle) {
  const l = Math.hypot(axis[0], axis[1], axis[2]) || 1, s = Math.sin(angle / 2) / l;
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
}
/** yaw about +Y, then pitch about local +X, then roll about local +Z (radians): q = yaw * pitch * roll */
function fromYawPitchRoll(yaw, pitch = 0, roll = 0) {
  return multiply(multiply(fromAxisAngle([0, 1, 0], yaw), fromAxisAngle([1, 0, 0], pitch)), fromAxisAngle([0, 0, 1], roll));
}
/** rotation taking local +Z to `forward` and local +Y as close as possible to `up` */
function lookRotation(forward, up = [0, 1, 0]) {
  const nz = Math.hypot(...forward) || 1;
  const z = forward.map((c) => c / nz);
  let x = [up[1] * z[2] - up[2] * z[1], up[2] * z[0] - up[0] * z[2], up[0] * z[1] - up[1] * z[0]];
  let nx = Math.hypot(...x);
  if (nx < 1e-8) { x = Math.abs(z[0]) < 0.9 ? [0, z[2], -z[1]] : [-z[2], 0, z[0]]; nx = Math.hypot(...x); }   // forward || up
  x = x.map((c) => c / nx);
  const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
  // rotation matrix with columns x, y, z -> quaternion (Shepperd)
  const m00 = x[0], m11 = y[1], m22 = z[2], tr = m00 + m11 + m22;
  let q;
  if (tr > 0) { const s = Math.sqrt(tr + 1) * 2; q = [(y[2] - z[1]) / s, (z[0] - x[2]) / s, (x[1] - y[0]) / s, s / 4]; }
  else if (m00 > m11 && m00 > m22) { const s = Math.sqrt(1 + m00 - m11 - m22) * 2; q = [s / 4, (y[0] + x[1]) / s, (z[0] + x[2]) / s, (y[2] - z[1]) / s]; }
  else if (m11 > m22) { const s = Math.sqrt(1 + m11 - m00 - m22) * 2; q = [(y[0] + x[1]) / s, s / 4, (z[1] + y[2]) / s, (z[0] - x[2]) / s]; }
  else { const s = Math.sqrt(1 + m22 - m00 - m11) * 2; q = [(z[0] + x[2]) / s, (z[1] + y[2]) / s, s / 4, (x[1] - y[0]) / s]; }
  return normalize(q);
}
function slerp(a, b, k) {
  let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const bb = d < 0 ? b.map((c) => -c) : b;
  d = Math.abs(d);
  if (d > 0.9995) return normalize(a.map((c, i) => c + (bb[i] - c) * k));
  const th = Math.acos(d), s = Math.sin(th);
  const wa = Math.sin((1 - k) * th) / s, wb = Math.sin(k * th) / s;
  return a.map((c, i) => c * wa + bb[i] * wb);
}
export const quat = { identity, normalize, multiply, rotate, fromAxisAngle, fromYawPitchRoll, lookRotation, slerp };
export { identity, normalize, multiply, rotate, fromAxisAngle, fromYawPitchRoll, lookRotation, slerp };

