// Signed-distance-field toolkit + marching-cubes polygonizer. Everything is generated at runtime from code: no model files.
//
// Conventions: every function takes scalar arguments, point first (x,y,z or x,y), and returns a number; nothing allocates
// in the hot path. Functions that produce more than one number write into a caller-supplied `out` array (a module-level
// scratch array is used and returned when `out` is omitted). Primitives are centred at the origin unless they take
// endpoints; callers translate/rotate the point (rigid transforms keep a field exact). Signed distance is negative inside.
// Each function is labelled "exact" (true Euclidean distance) or "bound" (never overestimates, zero exactly on the surface).
// Uniform scale: sdf(p/s)*s is exact; non-uniform scale is not.
//
// polygonize() samples the field on a regular node grid (narrow-band: blocks provably far from the surface are filled
// without per-node evaluation), extracts an indexed, welded marching-cubes mesh, Newton-projects vertices onto the
// zero set and computes normals with the tetrahedron technique.
import * as THREE from 'three';
import { edgeTable, triTable } from 'three/examples/jsm/objects/MarchingCubes.js';

const SQRT3 = Math.sqrt(3);
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const _out2 = [0, 0];
const _out3 = [0, 0, 0];

// =====================================================================================================================
// Basic helpers
// =====================================================================================================================
/** Euclidean length of a 2D vector. */
export const len2 = (x, y) => Math.sqrt(x * x + y * y);
/** Euclidean length of a 3D vector. */
export const len3 = (x, y, z) => Math.sqrt(x * x + y * y + z * z);

// =====================================================================================================================
// 3D primitives — exact
// =====================================================================================================================
/** Sphere: |p| - r. Exact. */
export function sdSphere(x, y, z, r) { return Math.sqrt(x * x + y * y + z * z) - r; }

/** Box (half extents b): q = |p|-b; |max(q,0)| + min(maxcomp(q),0). Exact. */
export function sdBox(x, y, z, bx, by, bz) {
  const qx = Math.abs(x) - bx, qy = Math.abs(y) - by, qz = Math.abs(z) - bz;
  return len3(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, Math.max(qy, qz)), 0);
}

/** Round box: b = outer half extents, r = corner radius; q = |p|-b+r, box formula, then -r. Exact. */
export function sdRoundBox(x, y, z, bx, by, bz, r) {
  const qx = Math.abs(x) - bx + r, qy = Math.abs(y) - by + r, qz = Math.abs(z) - bz + r;
  return len3(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, Math.max(qy, qz)), 0) - r;
}

/** Box frame (outer half extents b; bars span |p| in [b-2e, b] per axis): p = |p|-b, q = |p+e|-e, min of three
 *  mixed box terms. Exact. */
export function sdBoxFrame(x, y, z, bx, by, bz, e) {
  const px = Math.abs(x) - bx, py = Math.abs(y) - by, pz = Math.abs(z) - bz;
  const qx = Math.abs(px + e) - e, qy = Math.abs(py + e) - e, qz = Math.abs(pz + e) - e;
  const a = len3(Math.max(px, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(px, Math.max(qy, qz)), 0);
  const b = len3(Math.max(qx, 0), Math.max(py, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, Math.max(py, qz)), 0);
  const c = len3(Math.max(qx, 0), Math.max(qy, 0), Math.max(pz, 0)) + Math.min(Math.max(qx, Math.max(qy, pz)), 0);
  return Math.min(a, Math.min(b, c));
}

/** Torus (ring radius R in the XZ plane, axis Y, tube radius r): |(|p.xz|-R, p.y)| - r. Exact. */
export function sdTorus(x, y, z, R, r) { return len2(len2(x, z) - R, y) - r; }

/** Capped torus (sc = sin/cos of the half aperture, ring ra, tube rb): sqrt(p.p + ra^2 - 2 ra k) - rb. Exact. */
export function sdCappedTorus(x, y, z, scx, scy, ra, rb) {
  const px = Math.abs(x);
  const k = scy * px > scx * y ? px * scx + y * scy : len2(px, y);
  return Math.sqrt(px * px + y * y + z * z + ra * ra - 2 * ra * k) - rb;
}

/** Link (half length le, ring radius r1, tube radius r2): q = (x, max(|y|-le,0), z); |(|q.xy|-r1, q.z)| - r2. Exact. */
export function sdLink(x, y, z, le, r1, r2) {
  const qy = Math.max(Math.abs(y) - le, 0);
  return len2(len2(x, qy) - r1, z) - r2;
}

/** Capsule (segment a-b, radius r): h = clamp(pa.ba/ba.ba,0,1); |pa - ba h| - r. Exact. */
export function sdCapsule(x, y, z, ax, ay, az, bx, by, bz, r) {
  const pax = x - ax, pay = y - ay, paz = z - az, bax = bx - ax, bay = by - ay, baz = bz - az;
  const h = clamp((pax * bax + pay * bay + paz * baz) / (bax * bax + bay * bay + baz * baz), 0, 1);
  return len3(pax - bax * h, pay - bay * h, paz - baz * h) - r;
}

/** Vertical capsule (y in [0,h], radius r): p.y -= clamp(p.y,0,h); |p| - r. Exact. */
export function sdVerticalCapsule(x, y, z, h, r) {
  const qy = y - clamp(y, 0, h);
  return len3(x, qy, z) - r;
}

/** Capped cylinder along Z (radius r, half length h, edge rounding e): rounded 2D box in (|p.xy|, z). Exact. */
export function sdCylZ(x, y, z, r, h, e = 0) {
  const dx = len2(x, y) - r + e, dy = Math.abs(z) - h + e;
  return Math.min(Math.max(dx, dy), 0) + len2(Math.max(dx, 0), Math.max(dy, 0)) - e;
}
/** Capped cylinder along Y: sdCylZ(x,z,y,...). Exact. */
export function sdCylY(x, y, z, r, h, e = 0) { return sdCylZ(x, z, y, r, h, e); }

/** Vertical capped cylinder (axis Y, radius r, half height h): d = |(|p.xz|, p.y)| - (r,h); box-2D combine. Exact. */
export function sdCappedCylinder(x, y, z, r, h) {
  const dx = len2(x, z) - r, dy = Math.abs(y) - h;
  return Math.min(Math.max(dx, dy), 0) + len2(Math.max(dx, 0), Math.max(dy, 0));
}

/** Arbitrary capped cylinder (endpoints a,b, radius r): single-sqrt formulation. Exact. */
export function sdCappedCylinderAB(x, y, z, ax, ay, az, bx, by, bz, r) {
  const bax = bx - ax, bay = by - ay, baz = bz - az, pax = x - ax, pay = y - ay, paz = z - az;
  const baba = bax * bax + bay * bay + baz * baz, paba = pax * bax + pay * bay + paz * baz;
  const X = len3(pax * baba - bax * paba, pay * baba - bay * paba, paz * baba - baz * paba) - r * baba;
  const Y = Math.abs(paba - baba * 0.5) - baba * 0.5;
  const x2 = X * X, y2 = Y * Y * baba;
  const d = Math.max(X, Y) < 0 ? -Math.min(x2, y2) : (X > 0 ? x2 : 0) + (Y > 0 ? y2 : 0);
  return Math.sign(d) * Math.sqrt(Math.abs(d)) / baba;
}

/** Rounded cylinder (axis Y, radius ra, rounding rb, half height h): d = (|p.xz|-ra+rb, |y|-h+rb); box-2D - rb. Exact. */
export function sdRoundedCylinder(x, y, z, ra, rb, h) {
  const dx = len2(x, z) - ra + rb, dy = Math.abs(y) - h + rb;
  return Math.min(Math.max(dx, dy), 0) + len2(Math.max(dx, 0), Math.max(dy, 0)) - rb;
}

/** Capped cone (axis Y, half height h, radius r1 at bottom y=-h, r2 at top y=+h). Exact. */
export function sdCappedCone(x, y, z, h, r1, r2) {
  const qx = len2(x, z), qy = y;
  const k1x = r2, k1y = h, k2x = r2 - r1, k2y = 2 * h;
  const cax = qx - Math.min(qx, qy < 0 ? r1 : r2), cay = Math.abs(qy) - h;
  const t = clamp(((k1x - qx) * k2x + (k1y - qy) * k2y) / (k2x * k2x + k2y * k2y), 0, 1);
  const cbx = qx - k1x + k2x * t, cby = qy - k1y + k2y * t;
  const s = cbx < 0 && cay < 0 ? -1 : 1;
  return s * Math.sqrt(Math.min(cax * cax + cay * cay, cbx * cbx + cby * cby));
}

/** Arbitrary capped cone (endpoints a,b, radii ra at a, rb at b). Exact. */
export function sdCappedConeAB(x, y, z, ax, ay, az, bx, by, bz, ra, rb) {
  const bax = bx - ax, bay = by - ay, baz = bz - az, pax = x - ax, pay = y - ay, paz = z - az;
  const rba = rb - ra, baba = bax * bax + bay * bay + baz * baz, papa = pax * pax + pay * pay + paz * paz;
  const paba = (pax * bax + pay * bay + paz * baz) / baba;
  const X = Math.sqrt(Math.max(papa - paba * paba * baba, 0));
  const cax = Math.max(0, X - (paba < 0.5 ? ra : rb)), cay = Math.abs(paba - 0.5) - 0.5;
  const k = rba * rba + baba, f = clamp((rba * (X - ra) + paba * baba) / k, 0, 1);
  const cbx = X - ra - f * rba, cby = paba - f;
  const s = cbx < 0 && cay < 0 ? -1 : 1;
  return s * Math.sqrt(Math.min(cax * cax + cay * cay * baba, cbx * cbx + cby * cby * baba));
}

/** Round cone (axis Y, sphere r1 at y=0, sphere r2 at y=h). Exact. */
export function sdRoundCone(x, y, z, r1, r2, h) {
  const b = (r1 - r2) / h, a = Math.sqrt(1 - b * b);
  const qx = len2(x, z), qy = y;
  const k = -b * qx + a * qy;
  if (k < 0) return len2(qx, qy) - r1;
  if (k > a * h) return len2(qx, qy - h) - r2;
  return qx * a + qy * b - r1;
}

/** Arbitrary round cone (sphere r1 at a, sphere r2 at b), single-sqrt version. Exact. */
export function sdRoundConeAB(x, y, z, ax, ay, az, bx, by, bz, r1, r2) {
  const bax = bx - ax, bay = by - ay, baz = bz - az, pax = x - ax, pay = y - ay, paz = z - az;
  const l2 = bax * bax + bay * bay + baz * baz, rr = r1 - r2, a2 = l2 - rr * rr, il2 = 1 / l2;
  const Y = pax * bax + pay * bay + paz * baz, Z = Y - l2;
  const qx = pax * l2 - bax * Y, qy = pay * l2 - bay * Y, qz = paz * l2 - baz * Y;
  const x2 = qx * qx + qy * qy + qz * qz, y2 = Y * Y * l2, z2 = Z * Z * l2;
  const k = Math.sign(rr) * rr * rr * x2;
  if (Math.sign(Z) * a2 * z2 > k) return Math.sqrt(x2 + z2) * il2 - r2;
  if (Math.sign(Y) * a2 * y2 < k) return Math.sqrt(x2 + y2) * il2 - r1;
  return (Math.sqrt(x2 * a2 * il2) + Y * rr) * il2 - r1;
}

/** Plane (unit normal n, offset h): p.n + h. Exact. */
export function sdPlane(x, y, z, nx, ny, nz, h) { return x * nx + y * ny + z * nz + h; }

/** Hexagonal prism (axis Z, hex apothem hx, half length hy): fold by k.xy, then box-2D combine. Exact. */
export function sdHexPrism(x, y, z, hx, hy) {
  const kx = -0.8660254, ky = 0.5, kz = 0.57735;
  let px = Math.abs(x), py = Math.abs(y);
  const pz = Math.abs(z);
  const m = 2 * Math.min(kx * px + ky * py, 0);
  px -= m * kx; py -= m * ky;
  const dx = len2(px - clamp(px, -kz * hx, kz * hx), py - hx) * Math.sign(py - hx), dy = pz - hy;
  return Math.min(Math.max(dx, dy), 0) + len2(Math.max(dx, 0), Math.max(dy, 0));
}

/** Octahedron (size s): region selection, then distance to an edge segment; face region m/sqrt(3). Exact. */
export function sdOctahedron(x, y, z, s) {
  const px = Math.abs(x), py = Math.abs(y), pz = Math.abs(z);
  const m = px + py + pz - s;
  let qx, qy, qz;
  if (3 * px < m) { qx = px; qy = py; qz = pz; }
  else if (3 * py < m) { qx = py; qy = pz; qz = px; }
  else if (3 * pz < m) { qx = pz; qy = px; qz = py; }
  else return m * 0.57735027;
  const k = clamp(0.5 * (qz - qy + s), 0, s);
  return len3(qx, qy - s + k, qz - k);
}

/** Cut sphere (radius r, cut by the plane y=h, keeps the cap y>h). Exact. */
export function sdCutSphere(x, y, z, r, h) {
  const w = Math.sqrt(r * r - h * h);
  const qx = len2(x, z), qy = y;
  const s = Math.max((h - r) * qx * qx + w * w * (h + r - 2 * qy), h * qx - w * qy);
  return s < 0 ? len2(qx, qy) - r : qx < w ? h - qy : len2(qx - w, qy - h);
}

// unsigned-triangle/quad helpers: squared distance from p (relative to the edge start) to edge e
function edgeDist2(ex, ey, ez, px, py, pz) {
  const t = clamp((ex * px + ey * py + ez * pz) / (ex * ex + ey * ey + ez * ez), 0, 1);
  const dx = ex * t - px, dy = ey * t - py, dz = ez * t - pz;
  return dx * dx + dy * dy + dz * dz;
}
// sign(dot(cross(e, n), p))
function sideSign(ex, ey, ez, nx, ny, nz, px, py, pz) {
  return Math.sign((ey * nz - ez * ny) * px + (ez * nx - ex * nz) * py + (ex * ny - ey * nx) * pz);
}

/** Triangle a,b,c (unsigned): edge distances if p projects outside, else plane distance. Exact. */
export function udTriangle(x, y, z, ax, ay, az, bx, by, bz, cx, cy, cz) {
  const bax = bx - ax, bay = by - ay, baz = bz - az, pax = x - ax, pay = y - ay, paz = z - az;
  const cbx = cx - bx, cby = cy - by, cbz = cz - bz, pbx = x - bx, pby = y - by, pbz = z - bz;
  const acx = ax - cx, acy = ay - cy, acz = az - cz, pcx = x - cx, pcy = y - cy, pcz = z - cz;
  const nx = bay * acz - baz * acy, ny = baz * acx - bax * acz, nz = bax * acy - bay * acx;
  let d2;
  if (sideSign(bax, bay, baz, nx, ny, nz, pax, pay, paz) + sideSign(cbx, cby, cbz, nx, ny, nz, pbx, pby, pbz) +
      sideSign(acx, acy, acz, nx, ny, nz, pcx, pcy, pcz) < 2) {
    d2 = Math.min(edgeDist2(bax, bay, baz, pax, pay, paz), Math.min(edgeDist2(cbx, cby, cbz, pbx, pby, pbz), edgeDist2(acx, acy, acz, pcx, pcy, pcz)));
  } else {
    const t = nx * pax + ny * pay + nz * paz;
    d2 = t * t / (nx * nx + ny * ny + nz * nz);
  }
  return Math.sqrt(d2);
}

/** Planar quad a,b,c,d (unsigned): edge distances if p projects outside, else plane distance. Exact. */
export function udQuad(x, y, z, ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz) {
  const bax = bx - ax, bay = by - ay, baz = bz - az, pax = x - ax, pay = y - ay, paz = z - az;
  const cbx = cx - bx, cby = cy - by, cbz = cz - bz, pbx = x - bx, pby = y - by, pbz = z - bz;
  const dcx = dx - cx, dcy = dy - cy, dcz = dz - cz, pcx = x - cx, pcy = y - cy, pcz = z - cz;
  const adx = ax - dx, ady = ay - dy, adz = az - dz, pdx = x - dx, pdy = y - dy, pdz = z - dz;
  const nx = bay * adz - baz * ady, ny = baz * adx - bax * adz, nz = bax * ady - bay * adx;
  let d2;
  if (sideSign(bax, bay, baz, nx, ny, nz, pax, pay, paz) + sideSign(cbx, cby, cbz, nx, ny, nz, pbx, pby, pbz) +
      sideSign(dcx, dcy, dcz, nx, ny, nz, pcx, pcy, pcz) + sideSign(adx, ady, adz, nx, ny, nz, pdx, pdy, pdz) < 3) {
    d2 = Math.min(Math.min(edgeDist2(bax, bay, baz, pax, pay, paz), edgeDist2(cbx, cby, cbz, pbx, pby, pbz)),
      Math.min(edgeDist2(dcx, dcy, dcz, pcx, pcy, pcz), edgeDist2(adx, ady, adz, pdx, pdy, pdz)));
  } else {
    const t = nx * pax + ny * pay + nz * paz;
    d2 = t * t / (nx * nx + ny * ny + nz * nz);
  }
  return Math.sqrt(d2);
}

// =====================================================================================================================
// 3D primitives — bounds
// =====================================================================================================================
/** Ellipsoid (radii r): k0 = |p/r|, k1 = |p/r^2|, k0(k0-1)/k1 (k1 = 0 guarded with 1e-6). Bound outside (never
 *  overestimates); inside it can overestimate, by up to ~1.4x for mildly eccentric radii and more for elongated ones. */
export function sdEllipsoid(x, y, z, rx, ry, rz) {
  const X = x / rx, Y = y / ry, Z = z / rz;
  const k0 = Math.sqrt(X * X + Y * Y + Z * Z), x1 = X / rx, y1 = Y / ry, z1 = Z / rz, k1 = Math.sqrt(x1 * x1 + y1 * y1 + z1 * z1);
  return k0 * (k0 - 1) / (k1 || 1e-6);
}

/** Triangular prism (axis Z, size hx, half length hy): max(|z|-hy, max(0.866025|x|+0.5y, -y) - 0.5hx). Bound. */
export function sdTriPrism(x, y, z, hx, hy) {
  const qx = Math.abs(x), qz = Math.abs(z);
  return Math.max(qz - hy, Math.max(qx * 0.866025 + y * 0.5, -y) - hx * 0.5);
}

// =====================================================================================================================
// 2D primitives (exact)
// =====================================================================================================================
/** Circle: |p| - r. Exact. */
export function sdCircle2(x, y, r) { return Math.sqrt(x * x + y * y) - r; }

/** 2D box (half extents b): |max(d,0)| + min(max(d.x,d.y),0), d = |p|-b. Exact. */
export function sdBox2(x, y, bx, by) {
  const dx = Math.abs(x) - bx, dy = Math.abs(y) - by;
  return len2(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0);
}

/** 2D rounded box (outer half extents b, single corner radius r): q = |p|-b+r, box formula, -r. Exact. */
export function sdRoundBox2(x, y, bx, by, r) {
  const qx = Math.abs(x) - bx + r, qy = Math.abs(y) - by + r;
  return Math.min(Math.max(qx, qy), 0) + len2(Math.max(qx, 0), Math.max(qy, 0)) - r;
}

/** Segment a-b (unsigned): h = clamp(pa.ba/ba.ba,0,1); |pa - ba h|. Exact. */
export function sdSegment2(x, y, ax, ay, bx, by) {
  const pax = x - ax, pay = y - ay, bax = bx - ax, bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
  return len2(pax - bax * h, pay - bay * h);
}

/** Polygon (any simple polygon, flat [x0,y0,x1,y1,...]): min edge distance, sign by crossing test. Exact. */
export function sdPoly2(px, py, v) {
  const n = v.length / 2; let d = (px - v[0]) ** 2 + (py - v[1]) ** 2; let s = 1;
  for (let i = 0, j = n - 1; i < n; j = i, i++) {
    const ex = v[j * 2] - v[i * 2], ey = v[j * 2 + 1] - v[i * 2 + 1];
    const wx = px - v[i * 2], wy = py - v[i * 2 + 1];
    const t = Math.min(1, Math.max(0, (wx * ex + wy * ey) / (ex * ex + ey * ey)));
    const bx = wx - ex * t, by = wy - ey * t; d = Math.min(d, bx * bx + by * by);
    const c1 = py >= v[i * 2 + 1], c2 = py < v[j * 2 + 1], c3 = ex * wy > ey * wx;
    if ((c1 && c2 && c3) || (!c1 && !c2 && !c3)) s = -s;
  }
  return s * Math.sqrt(d);
}

/** 2D rounding: d - r. Exact if d is exact. */
export const opRound2 = (d, r) => d - r;
/** 2D annulus: |d| - t. Exact if d is exact. */
export const opOnion2 = (d, t) => Math.abs(d) - t;

// =====================================================================================================================
// Operators
// =====================================================================================================================
/** Union: min(a,b). Exact in the exterior only. */
export const opUnion = (a, b) => Math.min(a, b);
/** Subtraction "a minus b": max(a,-b). Bound. */
export const opSubtract = (a, b) => Math.max(a, -b);
/** Intersection: max(a,b). Bound. */
export const opIntersect = (a, b) => Math.max(a, b);
/** Xor: max(min(a,b), -max(a,b)). Exact everywhere when a and b are exact. */
export const opXor = (a, b) => Math.max(Math.min(a, b), -Math.max(a, b));
/** Rounding / inflating: d - r. Exact if d is exact. */
export const opRound = (d, r) => d - r;
/** Onion (shell of thickness 2t): |d| - t. Exact if d is exact. */
export const opOnion = (d, t) => Math.abs(d) - t;

/** Elongation, exact-interior version: q = |p|-h; sdf(max(q,0)) + min(maxcomp(q),0). Exact for symmetric sdf. */
export function opElongate(sdf, x, y, z, hx, hy, hz) {
  const qx = Math.abs(x) - hx, qy = Math.abs(y) - hy, qz = Math.abs(z) - hz;
  return sdf(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, Math.max(qy, qz)), 0);
}

/** Revolution about Y with offset o: radial 2D coordinate |p.xz| - o (the second 2D coordinate is y). Exact. */
export const opRevolution = (x, z, o) => Math.sqrt(x * x + z * z) - o;

/** Extrusion of a 2D distance d2 along z, half thickness h. r = 0: exact catalog extrusion
 *  min(max(w.x,w.y),0) + |max(w,0)|, w = (d2, |z|-h). r > 0: rounded-edge variant (d2 and h eroded by r, rounded by r). */
export function opExtrude(d2, z, h, r = 0) {
  const wx = d2 + r, wy = Math.abs(z) - h + r;
  return Math.min(Math.max(wx, wy), 0) + len2(Math.max(wx, 0), Math.max(wy, 0)) - r;
}

/** Mirror symmetry: |x|. Bound if the object crosses the mirror plane. */
export const opSymX = (x) => Math.abs(x);

/** Limited repetition, per axis: p - s*clamp(round(p/s), lo, hi). Exact for shapes symmetric within their tile. */
export const opRepLim = (p, s, lo, hi) => p - s * clamp(Math.round(p / s), lo, hi);

/** Rotational repetition of n sectors in the xy plane (single evaluation): rotates p into the nearest sector, centred on
 *  the +x axis, writing local (x, y) to out[0..1] and the sector id to out[2]. Exact for shapes symmetric about their
 *  sector's centre line that stay inside the sector; otherwise also evaluate the neighbouring sector and take the min. */
export function opRepAngle(x, y, n, out = _out3) {
  const sp = 6.283185307179586 / n;
  const id = Math.round(Math.atan2(y, x) / sp), a = id * sp;
  const c = Math.cos(a), s = Math.sin(a);
  out[0] = c * x + s * y; out[1] = -s * x + c * y; out[2] = id;
  return out;
}

// =====================================================================================================================
// Smooth minimum family. k = blend thickness: each variant pre-multiplies k by its normalization 1/g(0), so k equals the
// maximum inflation caused by blending (smin(a,a,k) = a - k). Expanding the inputs' bounds by k bounds the result.
// h = max(k - |a-b|, 0)/k after normalization. All are bounds (never overestimate) when a and b are.
// =====================================================================================================================
/** Quadratic polynomial smooth min (k *= 4): min(a,b) - h^2 k/4. k = blend thickness; smin(a,a,k) = a - k. */
export function sminQuad(a, b, k) { k *= 4; const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - h * h * k * 0.25; }
/** Cubic polynomial smooth min (k *= 6): min(a,b) - h^3 k/6. */
export function sminCubic(a, b, k) { k *= 6; const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - h * h * h * k * (1 / 6); }
/** Quartic polynomial smooth min (k *= 16/3): min(a,b) - h^3 (4-h) k/16. */
export function sminQuartic(a, b, k) { k *= 16 / 3; const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - h * h * h * (4 - h) * k * (1 / 16); }
/** Circular smooth min (k *= 1/(1-sqrt(0.5))): min(a,b) - k/2 (1 + h - sqrt(1 - h(h-2))). */
export function sminCircular(a, b, k) { k *= 1 / (1 - Math.SQRT1_2); const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - k * 0.5 * (1 + h - Math.sqrt(1 - h * (h - 2))); }
/** Exponential smooth min (k *= 1): -k log2(2^(-a/k) + 2^(-b/k)), evaluated as min(a,b) - k log2(1 + 2^(-|a-b|/k)). */
export function sminExp(a, b, k) { return Math.min(a, b) - k * Math.log2(1 + Math.pow(2, -Math.abs(a - b) / k)); }
/** Root smooth min (k *= 2): (a + b - sqrt((b-a)^2 + k^2)) / 2. */
export function sminRoot(a, b, k) { k *= 2; const x = b - a; return 0.5 * (a + b - Math.sqrt(x * x + k * k)); }

/** Smooth max counterparts: smaxX(a,b,k) = -sminX(-a,-b,k). */
export function smaxQuad(a, b, k) { return -sminQuad(-a, -b, k); }
export function smaxCubic(a, b, k) { return -sminCubic(-a, -b, k); }
export function smaxQuartic(a, b, k) { return -sminQuartic(-a, -b, k); }
export function smaxCircular(a, b, k) { return -sminCircular(-a, -b, k); }

/** Default smooth min/max = normalized quadratic. k is the blend thickness (max inflation): smin(a,a,k) = a - k. */
export const smin = sminQuad;
export const smax = smaxQuad;

/** Smooth union: smin(a,b,k). Bound. */
export const opSmoothUnion = (a, b, k) => sminQuad(a, b, k);
/** Smooth subtraction "a minus b": smax(a,-b,k). Bound. */
export const opSmoothSubtract = (a, b, k) => -sminQuad(-a, b, k);
/** Smooth intersection: smax(a,b,k). Bound. */
export const opSmoothIntersect = (a, b, k) => -sminQuad(-a, -b, k);

/** Quadratic smooth min with material mix factor: h = 1 - min(|a-b|/(4k),1), w = h^2, m = w/2, s = wk;
 *  out = a<b ? [a-s, m] : [b-s, 1-m]. Distance equals sminQuad(a,b,k). */
export function sminBlend(a, b, k, out = _out2) {
  const h = 1 - Math.min(Math.abs(a - b) / (4 * k), 1), w = h * h, m = w * 0.5, s = w * k;
  if (a < b) { out[0] = a - s; out[1] = m; } else { out[0] = b - s; out[1] = 1 - m; }
  return out;
}
/** Cubic smooth min with material mix factor: h = 1 - min(|a-b|/(6k),1), w = h^3; as sminBlend. Distance = sminCubic. */
export function sminBlendCubic(a, b, k, out = _out2) {
  const h = 1 - Math.min(Math.abs(a - b) / (6 * k), 1), w = h * h * h, m = w * 0.5, s = w * k;
  if (a < b) { out[0] = a - s; out[1] = m; } else { out[0] = b - s; out[1] = 1 - m; }
  return out;
}

// =====================================================================================================================
// Normals
// =====================================================================================================================
/** Tetrahedron-technique normal, k = (1,-1): normalize(k.xyy f(p+k.xyy h) + k.yyx f(p+k.yyx h) + k.yxy f(p+k.yxy h)
 *  + k.xxx f(p+k.xxx h)). 4 evaluations. Odd terms do not cancel, so the error
 *  grows with h x curvature (first order): keep h small relative to feature radii. Writes (nx,ny,nz) into out. */
export function normalTetra(sdf, x, y, z, h, out = _out3) {
  const f0 = sdf(x + h, y - h, z - h), f1 = sdf(x - h, y - h, z + h), f2 = sdf(x - h, y + h, z - h), f3 = sdf(x + h, y + h, z + h);
  const gx = f0 - f1 - f2 + f3, gy = -f0 - f1 + f2 + f3, gz = -f0 + f1 - f2 + f3;
  const l = Math.sqrt(gx * gx + gy * gy + gz * gz) || 1;
  out[0] = gx / l; out[1] = gy / l; out[2] = gz / l;
  return out;
}

// Tetrahedron gradient (sum k_i f(p + h k_i) = 4h grad f), scaled to an unnormalized gradient estimate in _g.
const _g = new Float64Array(3);
function gradTetra(sdf, x, y, z, h) {
  const f0 = sdf(x + h, y - h, z - h), f1 = sdf(x - h, y - h, z + h), f2 = sdf(x - h, y + h, z - h), f3 = sdf(x + h, y + h, z + h);
  const s = 0.25 / h;
  _g[0] = (f0 - f1 - f2 + f3) * s; _g[1] = (-f0 - f1 + f2 + f3) * s; _g[2] = (-f0 + f1 - f2 + f3) * s;
}

// =====================================================================================================================
// Polygonizer
// =====================================================================================================================
// Marching-cubes corner offsets (Bourke order) and edges as [cornerA, cornerB, axis]; cornerA is always the lower end.
const CO = new Int8Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1]);
const ED = new Uint8Array([0, 1, 0, 1, 2, 1, 3, 2, 0, 0, 3, 1, 4, 5, 0, 5, 6, 1, 7, 6, 0, 4, 7, 1, 0, 4, 2, 1, 5, 2, 2, 6, 2, 3, 7, 2]);

/**
 * polygonize(sdf, bounds:{min:[x,y,z],max:[x,y,z]}, cell, opts) -> THREE.BufferGeometry (indexed, welded, position+normal)
 * sdf(x,y,z) returns signed distance (negative inside). Grid nodes at min + i*cell, i < ceil(extent/cell)+1.
 * opts.narrowBand (true): evaluate each block of opts.block (8) nodes per axis at its centre first; when
 *   |d_c| > L (halfDiagonal + 2 cell sqrt3), L = opts.lipschitz (1.5), no cell touching the block can change sign, so its
 *   nodes get the sign-correct lower bound |d_c| - L halfDiagonal instead of being evaluated, and its cells are skipped.
 *   Blocks that fail the test are split into octants and tested again, down to 2 nodes per axis, before evaluating
 *   nodes. Vertices only come from sign-change edges, so topology and interpolated positions match full evaluation
 *   (opts.narrowBand = false evaluates every node). L must bound the field's Lipschitz constant: exact SDFs and smooth
 *   ops are <= 1, unnormalized chamfer cones ~1.35-1.41, the ellipsoid bound up to ~1.4x inside for the figure radii.
 * opts.project (1, 0..2): Newton steps p -= f(p) g/|g|^2 with g the tetrahedron gradient (h = opts.normalH), total
 *   displacement from the edge-interpolated point clamped to 0.5 cell.
 * opts.normalH (cell*0.05): tetrahedron step for projection gradients and for normals (evaluated at the final position);
 *   small because the tetrahedron stencil's error is first order in h.
 * Projected vertices are clamped to the bounds box.
 */
export function polygonize(sdf, bounds, cell, opts = {}) {
  const narrow = opts.narrowBand !== false;
  const B = Math.max(1, (opts.block ?? 8) | 0);
  const L = opts.lipschitz ?? 1.5;
  const nProj = Math.max(0, Math.min(2, (opts.project ?? 1) | 0));
  const hN = opts.normalH ?? cell * 0.05;

  const [x0, y0, z0] = bounds.min, [x1, y1, z1] = bounds.max;
  const nx = Math.ceil((x1 - x0) / cell) + 1, ny = Math.ceil((y1 - y0) / cell) + 1, nz = Math.ceil((z1 - z0) / cell) + 1;
  const N = nx * ny * nz, field = new Float32Array(N);
  const sx = 1, sy = nx, sz = nx * ny;
  const nbx = Math.ceil(nx / B), nby = Math.ceil(ny / B), nbz = Math.ceil(nz / B);
  const filled = new Uint8Array(nbx * nby * nbz);

  // ---- field sampling ----
  if (narrow) {
    // Node range [i0,i1)x[j0,j1)x[k0,k1): cull from its centre value, else split into octants down to 2 nodes per axis,
    // else evaluate every node. Returns true when the range was filled without evaluation.
    const margin = 2 * cell * SQRT3;
    const sample = (i0, i1, j0, j1, k0, k1) => {
      const hx = (i1 - i0 - 1) * cell * 0.5, hy = (j1 - j0 - 1) * cell * 0.5, hz = (k1 - k0 - 1) * cell * 0.5;
      const hd = Math.sqrt(hx * hx + hy * hy + hz * hz);
      const dc = sdf(x0 + i0 * cell + hx, y0 + j0 * cell + hy, z0 + k0 * cell + hz), ad = Math.abs(dc);
      if (ad > L * (hd + margin)) {
        const m = Math.max(ad - L * hd, cell), v = dc > 0 ? m : -m;
        for (let k = k0; k < k1; k++) for (let j = j0; j < j1; j++) field.fill(v, i0 + j * sy + k * sz, i1 + j * sy + k * sz);
        return true;
      }
      if (i1 - i0 > 2 || j1 - j0 > 2 || k1 - k0 > 2) {
        const im = (i0 + i1 + 1) >> 1, jm = (j0 + j1 + 1) >> 1, km = (k0 + k1 + 1) >> 1;
        for (let a = 0; a < 2; a++) { const ka = a ? km : k0, kb = a ? k1 : km; if (ka >= kb) continue;
          for (let b = 0; b < 2; b++) { const ja = b ? jm : j0, jb = b ? j1 : jm; if (ja >= jb) continue;
            for (let c = 0; c < 2; c++) { const ia = c ? im : i0, ib = c ? i1 : im; if (ia >= ib) continue;
              sample(ia, ib, ja, jb, ka, kb); } } }
        return false;
      }
      for (let k = k0; k < k1; k++) {
        const z = z0 + k * cell;
        for (let j = j0; j < j1; j++) {
          const y = y0 + j * cell; let idx = i0 + j * sy + k * sz;
          for (let i = i0; i < i1; i++) field[idx++] = sdf(x0 + i * cell, y, z);
        }
      }
      return false;
    };
    for (let bk = 0, b = 0; bk < nbz; bk++) for (let bj = 0; bj < nby; bj++) for (let bi = 0; bi < nbx; bi++, b++) {
      if (sample(bi * B, Math.min(bi * B + B, nx), bj * B, Math.min(bj * B + B, ny), bk * B, Math.min(bk * B + B, nz))) filled[b] = 1;
    }
  } else {
    let idx = 0;
    for (let k = 0; k < nz; k++) { const z = z0 + k * cell;
      for (let j = 0; j < ny; j++) { const y = y0 + j * cell;
        for (let i = 0; i < nx; i++) field[idx++] = sdf(x0 + i * cell, y, z); } }
  }

  // ---- marching cubes (global k,j,i order; cells whose base node lies in a filled block are skipped) ----
  const edgeId = new Int32Array(N * 3).fill(-1);
  const cOff = new Int32Array(8);
  for (let c = 0; c < 8; c++) cOff[c] = CO[c * 3] * sx + CO[c * 3 + 1] * sy + CO[c * 3 + 2] * sz;
  const vals = new Float64Array(8), vert = new Int32Array(12);
  let pos = new Float64Array(3 * 16384), ind = new Uint32Array(3 * 32768), nv = 0, ni = 0;
  const o1 = 1, o2 = 1 + sy, o3 = sy, o4 = sz, o5 = 1 + sz, o6 = 1 + sy + sz, o7 = sy + sz;
  for (let k = 0; k < nz - 1; k++) {
    const rowZ = ((k / B) | 0) * nby;
    for (let j = 0; j < ny - 1; j++) {
      const rowB = (rowZ + ((j / B) | 0)) * nbx;
      for (let bi = 0; bi < nbx; bi++) {
        if (filled[rowB + bi]) continue;
        const iS = bi * B, iE = Math.min(iS + B, nx - 1);
        for (let i = iS, q = iS + j * sy + k * sz; i < iE; i++, q++) {
          const f0 = field[q], f1 = field[q + o1], f2 = field[q + o2], f3 = field[q + o3];
          const f4 = field[q + o4], f5 = field[q + o5], f6 = field[q + o6], f7 = field[q + o7];
          const ci = (f0 < 0 ? 1 : 0) | (f1 < 0 ? 2 : 0) | (f2 < 0 ? 4 : 0) | (f3 < 0 ? 8 : 0) |
            (f4 < 0 ? 16 : 0) | (f5 < 0 ? 32 : 0) | (f6 < 0 ? 64 : 0) | (f7 < 0 ? 128 : 0);
          const bits = edgeTable[ci]; if (!bits) continue;
          vals[0] = f0; vals[1] = f1; vals[2] = f2; vals[3] = f3; vals[4] = f4; vals[5] = f5; vals[6] = f6; vals[7] = f7;
          for (let e = 0; e < 12; e++) {
            if (!(bits & (1 << e))) continue;
            const a = ED[e * 3], bb = ED[e * 3 + 1], axis = ED[e * 3 + 2];
            const id = (q + cOff[a]) * 3 + axis;
            let v = edgeId[id];
            if (v < 0) {
              const va = vals[a], vb = vals[bb], t = va / (va - vb);
              const A = a * 3, Bc = bb * 3;
              if (nv * 3 + 3 > pos.length) { const np = new Float64Array(pos.length * 2); np.set(pos); pos = np; }
              const p3 = nv * 3;
              pos[p3] = x0 + (i + CO[A] + (CO[Bc] - CO[A]) * t) * cell;
              pos[p3 + 1] = y0 + (j + CO[A + 1] + (CO[Bc + 1] - CO[A + 1]) * t) * cell;
              pos[p3 + 2] = z0 + (k + CO[A + 2] + (CO[Bc + 2] - CO[A + 2]) * t) * cell;
              v = edgeId[id] = nv++;
            }
            vert[e] = v;
          }
          const o = ci * 16;
          for (let t = 0; triTable[o + t] !== -1; t += 3) {
            if (ni + 3 > ind.length) { const nn = new Uint32Array(ind.length * 2); nn.set(ind); ind = nn; }
            ind[ni++] = vert[triTable[o + t]]; ind[ni++] = vert[triTable[o + t + 2]]; ind[ni++] = vert[triTable[o + t + 1]];
          }
        }
      }
    }
  }

  // ---- projection onto the zero set + tetrahedron normals at the final position ----
  const P = new Float32Array(nv * 3), Nn = new Float32Array(nv * 3);
  const maxD = 0.5 * cell, maxD2 = maxD * maxD;
  const gx1 = x0 + (nx - 1) * cell, gy1 = y0 + (ny - 1) * cell, gz1 = z0 + (nz - 1) * cell;
  for (let v = 0, p3 = 0; v < nv; v++, p3 += 3) {
    const px = pos[p3], py = pos[p3 + 1], pz = pos[p3 + 2];
    let x = px, y = py, z = pz;
    for (let s = 0; s < nProj; s++) {
      const f = sdf(x, y, z);
      gradTetra(sdf, x, y, z, hN);
      const gx = _g[0], gy = _g[1], gz = _g[2], g2 = gx * gx + gy * gy + gz * gz;
      if (!(g2 > 1e-8)) break;
      const sc = f / g2;
      x -= gx * sc; y -= gy * sc; z -= gz * sc;
      const dx = x - px, dy = y - py, dz = z - pz, d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > maxD2) { const r = maxD / Math.sqrt(d2); x = px + dx * r; y = py + dy * r; z = pz + dz * r; }
    }
    x = clamp(x, x0, gx1); y = clamp(y, y0, gy1); z = clamp(z, z0, gz1);
    P[p3] = x; P[p3 + 1] = y; P[p3 + 2] = z;
    gradTetra(sdf, x, y, z, hN);
    const gx = _g[0], gy = _g[1], gz = _g[2], l = Math.sqrt(gx * gx + gy * gy + gz * gz) || 1;
    Nn[p3] = gx / l; Nn[p3 + 1] = gy / l; Nn[p3 + 2] = gz / l;
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(Nn, 3));
  g.setIndex(new THREE.BufferAttribute(nv > 65535 ? ind.slice(0, ni) : Uint16Array.from(ind.subarray(0, ni)), 1));
  g.computeBoundingBox(); g.computeBoundingSphere();
  return g;
}

/** Area-weighted random surface samples: returns {positions, normals} Float32Arrays (n*3). */
export function sampleSurface(geo, n, rand = Math.random) {
  const P = geo.attributes.position.array, Nn = geo.attributes.normal.array, I = geo.index.array;
  const tc = I.length / 3, cdf = new Float32Array(tc); let acc = 0;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (let t = 0; t < tc; t++) {
    a.fromArray(P, I[t * 3] * 3); b.fromArray(P, I[t * 3 + 1] * 3); c.fromArray(P, I[t * 3 + 2] * 3);
    acc += b.sub(a).cross(c.sub(a)).length() * 0.5; cdf[t] = acc;
  }
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3);
  for (let s = 0; s < n; s++) {
    const r = rand() * acc; let lo = 0, hi = tc - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (cdf[m] < r) lo = m + 1; else hi = m; }
    let u = rand(), v = rand(); if (u + v > 1) { u = 1 - u; v = 1 - v; } const w = 1 - u - v;
    const i0 = I[lo * 3] * 3, i1 = I[lo * 3 + 1] * 3, i2 = I[lo * 3 + 2] * 3;
    for (let k = 0; k < 3; k++) { pos[s * 3 + k] = P[i0 + k] * w + P[i1 + k] * u + P[i2 + k] * v; nor[s * 3 + k] = Nn[i0 + k] * w + Nn[i1 + k] * u + Nn[i2 + k] * v; }
  }
  return { positions: pos, normals: nor };
}
