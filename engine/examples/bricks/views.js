// Sculpture-plaza cameras (metres, Y up) for the default 32 x 32 field (about 90 m square).
// Orbit is one revolution over `duration` seconds, inside the field and above the tallest pieces.
export const VIEWS = {
  wide: { group: 'field', pos: [-34, 7.5, 46], target: [0, -1, 0], fov: 44 },
  close: { group: 'field', pos: [-5.6, 1.7, -2.8], target: [8, 1.25, 0.6], fov: 42 },
  orbit: { group: 'field', pos: [16, 5.6, 20], target: [0, 1.2, 0], fov: 42, orbit: 12, duration: 30, loop: true },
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
