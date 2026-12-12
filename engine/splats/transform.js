// Capture alignment: uniform or per-axis scale, a quaternion, and a translation, plus an optional
// frame fix so a Y-down capture (the usual COLMAP / 3DGS world) sits in this engine's Y-up metres.
// Quaternions are [x, y, z, w], the same convention as engine/scene/quat.js.
import { quat } from '../scene/quat.js';

const Y_DOWN = quat.fromAxisAngle([1, 0, 0], Math.PI); // (x, y, z) -> (x, -y, -z)

function vec3(v, d = 1) {
  if (Array.isArray(v)) return [+v[0] || 0, +v[1] || 0, +v[2] || 0];
  const s = Number.isFinite(+v) ? +v : d;
  return [s, s, s];
}

export function makeTransform({
  scale = 1,
  rotation = [0, 0, 0, 1],
  translation = [0, 0, 0],
  frame = 'y-up',
} = {}) {
  const frameQ = frame === 'y-down' ? Y_DOWN : quat.identity();
  const userQ = quat.normalize(rotation);
  return {
    scale: vec3(scale, 1),
    rotation: quat.normalize(quat.multiply(userQ, frameQ)),
    translation: vec3(translation, 0),
    frame: frame === 'y-down' ? 'y-down' : 'y-up',
  };
}

export function transformPoint(tr, p) {
  const r = quat.rotate(tr.rotation, p);
  return [
    r[0] * tr.scale[0] + tr.translation[0],
    r[1] * tr.scale[1] + tr.translation[1],
    r[2] * tr.scale[2] + tr.translation[2],
  ];
}

// Low percentile of transformed Y, and the translation that puts that plane on targetY.
// Samples at most ~20k points so a million-splat cloud stays cheap.
export function fitGround(cloud, transform = makeTransform(), { percentile = 0.02, targetY = 0 } = {}) {
  const n = cloud.count | 0;
  const step = Math.max(1, Math.floor(n / 20000));
  const ys = [];
  const pos = cloud.pos;
  for (let i = 0; i < n; i += step) {
    const p = transformPoint(transform, [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]]);
    ys.push(p[1]);
  }
  if (!ys.length) return { groundY: 0, translation: [0, targetY, 0] };
  ys.sort((a, b) => a - b);
  const groundY = ys[Math.min(ys.length - 1, Math.max(0, Math.floor((ys.length - 1) * percentile)))];
  return {
    groundY,
    translation: [
      transform.translation[0],
      transform.translation[1] + (targetY - groundY),
      transform.translation[2],
    ],
  };
}
