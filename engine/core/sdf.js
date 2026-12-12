// engine/core JS mirror of the SDF kit: CPU evaluation of the same closed-form fields the GLSL kit traces (tests, picking,
// collision, bounds fitting, offline checks). Pure functions, no dependencies, runs in node and the browser.
//
// Conventions: every function takes scalar arguments, point first (x,y,z or x,y), and returns a number; nothing allocates
// in the hot path. Functions that produce more than one number write into a caller-supplied `out` array (a module-level
// scratch array is used and returned when `out` is omitted). Primitives are centred at the origin unless they take
// endpoints; callers translate/rotate the point (rigid transforms keep a field exact). Signed distance is negative inside.
// Each function is labelled "exact" (true Euclidean distance) or "bound" (never overestimates, zero exactly on the surface).
// Uniform scale: sdf(p/s)*s is exact; non-uniform scale is not.
// Everything stays an SDF: there is no polygonizer here (the engine never triangulates; the legacy mesh path stays in
// src/sdf.js only until the old tree is removed).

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

/** Tetrahedron gradient (sum k_i f(p + h k_i) = 4h grad f): unnormalized gradient estimate written into out
 *  (|grad| ~ 1 for an exact SDF away from the medial axis; use it to measure Lipschitz constants). */
export function gradTetra(sdf, x, y, z, h, out = _out3) {
  const f0 = sdf(x + h, y - h, z - h), f1 = sdf(x - h, y - h, z + h), f2 = sdf(x - h, y + h, z - h), f3 = sdf(x + h, y + h, z + h);
  const s = 0.25 / h;
  out[0] = (f0 - f1 - f2 + f3) * s; out[1] = (-f0 - f1 + f2 + f3) * s; out[2] = (-f0 + f1 - f2 + f3) * s;
  return out;
}

