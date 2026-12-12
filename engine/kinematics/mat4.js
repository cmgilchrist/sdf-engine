// Minimal 4x4 matrix kit for kinematics (column-major Float64Array(16), same layout as three.js
// Matrix4.elements and GLSL mat4). The arithmetic (operation order included) matches three.js r186 so
// a chain evaluated here is bit-identical to one evaluated with THREE.Matrix4 — the STEP viewer's
// pixel-parity gate depends on that.

export const DEG2RAD = Math.PI / 180;

export function identity(out = new Float64Array(16)) {
  out.fill(0); out[0] = out[5] = out[10] = out[15] = 1;
  return out;
}

/** row-major arguments (like THREE.Matrix4.set) -> column-major out */
export function set(out, n11, n12, n13, n14, n21, n22, n23, n24, n31, n32, n33, n34, n41, n42, n43, n44) {
  out[0] = n11; out[4] = n12; out[8] = n13; out[12] = n14;
  out[1] = n21; out[5] = n22; out[9] = n23; out[13] = n24;
  out[2] = n31; out[6] = n32; out[10] = n33; out[14] = n34;
  out[3] = n41; out[7] = n42; out[11] = n43; out[15] = n44;
  return out;
}

export function translation(x, y, z, out = new Float64Array(16)) {
  return set(out, 1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z, 0, 0, 0, 1);
}

/** rotation of `angle` radians about the unit axis (x, y, z) */
export function rotationAxis(x, y, z, angle, out = new Float64Array(16)) {
  const c = Math.cos(angle), s = Math.sin(angle), t = 1 - c, tx = t * x, ty = t * y;
  return set(out,
    tx * x + c, tx * y - s * z, tx * z + s * y, 0,
    tx * y + s * z, ty * y + c, ty * z - s * x, 0,
    tx * z - s * y, ty * z + s * x, t * z * z + c, 0,
    0, 0, 0, 1);
}

/** URDF origin: xyz translation, rpy = fixed-axis roll (X), pitch (Y), yaw (Z): R = Rz(y) Ry(p) Rx(r) */
export function fromXyzRpy(xyz = [0, 0, 0], rpy = [0, 0, 0], out = new Float64Array(16)) {
  const [r, p, y] = rpy;
  const cr = Math.cos(r), sr = Math.sin(r), cp = Math.cos(p), sp = Math.sin(p), cy = Math.cos(y), sy = Math.sin(y);
  return set(out,
    cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr, xyz[0],
    sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr, xyz[1],
    -sp, cp * sr, cp * cr, xyz[2],
    0, 0, 0, 1);
}

/** out = a * b (out may alias a or b) */
export function multiply(a, b, out = new Float64Array(16)) {
  const a11 = a[0], a12 = a[4], a13 = a[8], a14 = a[12];
  const a21 = a[1], a22 = a[5], a23 = a[9], a24 = a[13];
  const a31 = a[2], a32 = a[6], a33 = a[10], a34 = a[14];
  const a41 = a[3], a42 = a[7], a43 = a[11], a44 = a[15];
  const b11 = b[0], b12 = b[4], b13 = b[8], b14 = b[12];
  const b21 = b[1], b22 = b[5], b23 = b[9], b24 = b[13];
  const b31 = b[2], b32 = b[6], b33 = b[10], b34 = b[14];
  const b41 = b[3], b42 = b[7], b43 = b[11], b44 = b[15];
  out[0] = a11 * b11 + a12 * b21 + a13 * b31 + a14 * b41;
  out[4] = a11 * b12 + a12 * b22 + a13 * b32 + a14 * b42;
  out[8] = a11 * b13 + a12 * b23 + a13 * b33 + a14 * b43;
  out[12] = a11 * b14 + a12 * b24 + a13 * b34 + a14 * b44;
  out[1] = a21 * b11 + a22 * b21 + a23 * b31 + a24 * b41;
  out[5] = a21 * b12 + a22 * b22 + a23 * b32 + a24 * b42;
  out[9] = a21 * b13 + a22 * b23 + a23 * b33 + a24 * b43;
  out[13] = a21 * b14 + a22 * b24 + a23 * b34 + a24 * b44;
  out[2] = a31 * b11 + a32 * b21 + a33 * b31 + a34 * b41;
  out[6] = a31 * b12 + a32 * b22 + a33 * b32 + a34 * b42;
  out[10] = a31 * b13 + a32 * b23 + a33 * b33 + a34 * b43;
  out[14] = a31 * b14 + a32 * b24 + a33 * b34 + a34 * b44;
  out[3] = a41 * b11 + a42 * b21 + a43 * b31 + a44 * b41;
  out[7] = a41 * b12 + a42 * b22 + a43 * b32 + a44 * b42;
  out[11] = a41 * b13 + a42 * b23 + a43 * b33 + a44 * b43;
  out[15] = a41 * b14 + a42 * b24 + a43 * b34 + a44 * b44;
  return out;
}

/** general 4x4 inverse (singular -> all zeros, like three.js) */
export function invert(m, out = new Float64Array(16)) {
  const n11 = m[0], n21 = m[1], n31 = m[2], n41 = m[3];
  const n12 = m[4], n22 = m[5], n32 = m[6], n42 = m[7];
  const n13 = m[8], n23 = m[9], n33 = m[10], n43 = m[11];
  const n14 = m[12], n24 = m[13], n34 = m[14], n44 = m[15];
  const t1 = n11 * n22 - n21 * n12, t2 = n11 * n32 - n31 * n12, t3 = n11 * n42 - n41 * n12;
  const t4 = n21 * n32 - n31 * n22, t5 = n21 * n42 - n41 * n22, t6 = n31 * n42 - n41 * n32;
  const t7 = n13 * n24 - n23 * n14, t8 = n13 * n34 - n33 * n14, t9 = n13 * n44 - n43 * n14;
  const t10 = n23 * n34 - n33 * n24, t11 = n23 * n44 - n43 * n24, t12 = n33 * n44 - n43 * n34;
  const det = t1 * t12 - t2 * t11 + t3 * t10 + t4 * t9 - t5 * t8 + t6 * t7;
  if (det === 0) return out.fill(0);
  const d = 1 / det;
  out[0] = (n22 * t12 - n32 * t11 + n42 * t10) * d;
  out[1] = (n31 * t11 - n21 * t12 - n41 * t10) * d;
  out[2] = (n24 * t6 - n34 * t5 + n44 * t4) * d;
  out[3] = (n33 * t5 - n23 * t6 - n43 * t4) * d;
  out[4] = (n32 * t9 - n12 * t12 - n42 * t8) * d;
  out[5] = (n11 * t12 - n31 * t9 + n41 * t8) * d;
  out[6] = (n34 * t3 - n14 * t6 - n44 * t2) * d;
  out[7] = (n13 * t6 - n33 * t3 + n43 * t2) * d;
  out[8] = (n12 * t11 - n22 * t9 + n42 * t7) * d;
  out[9] = (n21 * t9 - n11 * t11 - n41 * t7) * d;
  out[10] = (n14 * t5 - n24 * t3 + n44 * t1) * d;
  out[11] = (n23 * t3 - n13 * t5 - n43 * t1) * d;
  out[12] = (n22 * t8 - n12 * t10 - n32 * t7) * d;
  out[13] = (n11 * t10 - n21 * t8 + n31 * t7) * d;
  out[14] = (n24 * t2 - n14 * t4 - n34 * t1) * d;
  out[15] = (n13 * t4 - n23 * t2 + n33 * t1) * d;
  return out;
}

/** first three rows of m (row-major 3x4: [r0.xyzw, r1.xyzw, r2.xyzw]) into out at offset o */
export function rows34(m, out = new Float32Array(12), o = 0) {
  out[o] = m[0]; out[o + 1] = m[4]; out[o + 2] = m[8]; out[o + 3] = m[12];
  out[o + 4] = m[1]; out[o + 5] = m[5]; out[o + 6] = m[9]; out[o + 7] = m[13];
  out[o + 8] = m[2]; out[o + 9] = m[6]; out[o + 10] = m[10]; out[o + 11] = m[14];
  return out;
}

/** normalize like THREE.Vector3.normalize (multiply by 1 / length, zero-length -> unchanged) */
export function normalize3(v) {
  const l = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) || 1, k = 1 / l;
  return [v[0] * k, v[1] * k, v[2] * k];
}
