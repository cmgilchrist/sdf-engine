// Creature cameras: a follow rig behind the head (from onFrame's frame) and a wide high view.
const follow = (t, ctx) => {
  const h = ctx?.frame?.head; if (!h) return { pos: [10, 4, 10], target: [0, 0.5, 0], fov: 40 };
  const p = ctx.frame.pts[ctx.frame.pts.length - 6];
  const dx = h.x - p.x, dz = h.z - p.z, l = Math.hypot(dx, dz) || 1;
  return { pos: [h.x - 5.5 * dx / l + 2.5 * dz / l, h.y + 2.6, h.z - 5.5 * dz / l - 2.5 * dx / l], target: [h.x, h.y + 0.2, h.z], fov: 42 };
};
export const VIEWS = {
  follow: { group: 'world', pos: [10, 4, 10], target: [0, 0.5, 0], fov: 42, animation: 'run', camera: follow },
  wide: { group: 'world', pos: [12, 9, 14], target: [0, 0.3, 0], fov: 45, animation: 'run' },
};
