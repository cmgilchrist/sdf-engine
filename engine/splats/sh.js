// View-dependent colour from spherical harmonics, the real-valued basis used by 3D Gaussian Splatting
// (Kerbl et al. 2023). Coefficients are vec3 RGB, index 0 = DC. The +0.5 bias is included, matching
// the degree-0 colour stored in the .splat format. This is a direct evaluation of the published basis,
// not a copy of the Inria implementation.

export const SH_C0 = 0.28209479177387814;
export const SH_C1 = 0.4886025119029199;
export const SH_C2 = [1.0925484305920792, -1.0925484305920792, 0.31539156525252005, -1.0925484305920792, 0.5462742152960396];
export const SH_C3 = [-0.5900435899266435, 2.890611442640554, -0.4570457994644658, 0.3731763325901154, -0.4570457994644658, 1.445305721320277, -0.5900435899266435];

export function shDegreeFromRest(nRestFloats) {
  if (!nRestFloats) return 0;
  if (nRestFloats % 3 !== 0) return 0;
  const k = nRestFloats / 3 + 1;
  const d = Math.round(Math.sqrt(k) - 1);
  return (d + 1) * (d + 1) === k ? d : 0;
}

export function shCoeffsFor(degree) { return (degree + 1) * (degree + 1); }

// coeff is an array of [r,g,b] (length >= 1) or a flat Float32Array of length K*3, RGB per coefficient.
export function evalSh(degree, coeff, dir) {
  const at = (i) => (coeff instanceof Float32Array || ArrayBuffer.isView(coeff))
    ? [coeff[i * 3], coeff[i * 3 + 1], coeff[i * 3 + 2]]
    : coeff[i];
  const acc = [0, 0, 0];
  const add = (s, c) => { if (!c) return; acc[0] += s * c[0]; acc[1] += s * c[1]; acc[2] += s * c[2]; };
  add(SH_C0, at(0));
  const x = dir[0], y = dir[1], z = dir[2];
  if (degree > 0) {
    add(-SH_C1 * y, at(1));
    add(SH_C1 * z, at(2));
    add(-SH_C1 * x, at(3));
    if (degree > 1) {
      const xx = x * x, yy = y * y, zz = z * z, xy = x * y, yz = y * z, xz = x * z;
      add(SH_C2[0] * xy, at(4));
      add(SH_C2[1] * yz, at(5));
      add(SH_C2[2] * (2 * zz - xx - yy), at(6));
      add(SH_C2[3] * xz, at(7));
      add(SH_C2[4] * (xx - yy), at(8));
      if (degree > 2) {
        add(SH_C3[0] * y * (3 * xx - yy), at(9));
        add(SH_C3[1] * xy * z, at(10));
        add(SH_C3[2] * y * (4 * zz - xx - yy), at(11));
        add(SH_C3[3] * z * (2 * zz - 3 * xx - 3 * yy), at(12));
        add(SH_C3[4] * x * (4 * zz - xx - yy), at(13));
        add(SH_C3[5] * z * (xx - yy), at(14));
        add(SH_C3[6] * x * (xx - 3 * yy), at(15));
      }
    }
  }
  return [acc[0] + 0.5, acc[1] + 0.5, acc[2] + 0.5];
}

// Degree-0 colour only (what a .splat file stores). dc is the raw f_dc triplet.
export function shDcColor(dc) {
  return [0.5 + SH_C0 * dc[0], 0.5 + SH_C0 * dc[1], 0.5 + SH_C0 * dc[2]];
}
