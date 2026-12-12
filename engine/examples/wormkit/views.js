// Worm kit bench cameras, deterministic in t (read from the onFrame result). follow uses the chase follow distances.
const norm2 = (x, z) => { const l = Math.hypot(x, z) || 1; return [x / l, z / l]; };

// heading: the front half of the body, smoother than the head tangent on the S-curve
function heading(fr) {
  const pts = fr.pts, h = pts[pts.length - 1], m = pts[Math.floor(pts.length * 0.5)];
  return norm2(h.x - m.x, h.z - m.z);
}

function follow(t, ctx) {
  const fr = ctx?.frame;
  if (!fr) return null;
  const h = fr.head, [fx, fz] = heading(fr), rx = -fz, rz = fx;
  const y = Math.max(h.y, h.ground + 0.5) + 0.35;
  return {
    pos: [h.x - fx * 9.2 + rx * 3.6, y + 4.0, h.z - fz * 9.2 + rz * 3.6],
    target: [h.x + fx * 3.8, y + 0.55, h.z + fz * 3.8],
    fov: 36,
  };
}

function maw(t, ctx) {
  const fr = ctx?.frame;
  if (!fr) return null;
  const h = fr.head, [fx, fz] = heading(fr), rx = -fz, rz = fx;
  return { pos: [h.x + fx * 2.3 + rx * 1.5, h.y + 0.75, h.z + fz * 2.3 + rz * 1.5], target: [h.x, h.y + 0.05, h.z], fov: 40 };
}

function body(t, ctx) {
  const fr = ctx?.frame;
  if (!fr) return null;
  const pts = fr.pts, i = Math.floor(pts.length * 0.5), m = pts[i];
  const [tx, tz] = norm2(pts[i + 1].x - pts[i - 1].x, pts[i + 1].z - pts[i - 1].z);
  return { pos: [m.x - tz * 2.6 - tx * 0.8, m.y + 1.5, m.z + tx * 2.6 - tz * 0.8], target: [m.x, m.y + 0.1, m.z], fov: 40 };
}

function wide(t, ctx) {
  const fr = ctx?.frame;
  if (!fr) return null;
  const m = fr.pts[Math.floor(fr.pts.length * 0.55)];
  return { pos: [m.x + 5, 8.5, m.z + 13.5], target: [m.x, 0.4, m.z], fov: 44 };
}

const base = { group: 'worm', duration: 20, loop: true, params: {} };

export const VIEWS = {
  follow: { ...base, pos: [-20, 5, 4], target: [-10, 1, 0], fov: 36, camera: follow },
  maw: { ...base, pos: [-8, 1.5, 2], target: [-10, 1, 0], fov: 40, camera: maw },
  body: { ...base, pos: [-16, 2, 3], target: [-16, 0.3, 0], fov: 40, camera: body },
  wide: { ...base, pos: [-12, 9, 14], target: [-14, 0.4, 0], fov: 44, camera: wide },
};
