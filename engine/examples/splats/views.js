// Camera views for the splat demo (metres, Y up). orbit spins about the target at `orbit` degrees per second.
export const VIEWS = {
  room: { pos: [2.35, 1.25, 2.55], target: [0, 0.62, 0], fov: 42 },
  close: { pos: [0.95, 0.78, 1.15], target: [0, 0.55, 0], fov: 34 },
  wide: { pos: [3.6, 1.85, 3.8], target: [0, 0.7, 0], fov: 50 },
  orbit: { pos: [2.35, 1.25, 2.55], target: [0, 0.62, 0], fov: 42, orbit: 12 },
};

export function rotY(pos, tgt, deg) {
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  const dx = pos[0] - tgt[0], dz = pos[2] - tgt[2];
  return [tgt[0] + dx * c + dz * s, pos[1], tgt[2] - dx * s + dz * c];
}

export function placeView(view, t) {
  const v = view || VIEWS.room;
  const ang = v.orbit ? v.orbit * t : 0;
  return { pos: ang ? rotY(v.pos, v.target, ang) : v.pos.slice(), target: v.target.slice(), fov: v.fov };
}
