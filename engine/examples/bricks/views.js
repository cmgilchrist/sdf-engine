// Sculpture-field cameras (metres, Y up). Orbit is one revolution over `duration` seconds.
export const VIEWS = {
  wide: { group: 'field', pos: [16, 11, 22], target: [0, 0.6, 0], fov: 42 },
  close: { group: 'field', pos: [3.2, 1.55, 4.6], target: [0.15, 0.5, 0.05], fov: 36 },
  orbit: { group: 'field', pos: [18, 9.5, 20], target: [0, 0.7, 0], fov: 40, orbit: 12, duration: 30, loop: true },
};

export function orbitPos(view, t) {
  const v = view || {};
  const pos = v.pos || [4, 2, 6];
  const tgt = v.target || [0, 0.5, 0];
  const deg = (v.orbit || 0) * (t || 0);
  if (!deg) return { pos: pos.slice(), target: tgt.slice(), fov: v.fov || 40 };
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  const dx = pos[0] - tgt[0], dz = pos[2] - tgt[2];
  return {
    pos: [tgt[0] + dx * c + dz * s, pos[1], tgt[2] - dx * s + dz * c],
    target: tgt.slice(),
    fov: v.fov || 40,
  };
}
