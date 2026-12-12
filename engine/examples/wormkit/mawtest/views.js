// Maw test views (metres, Y up): the lip at the origin, axis at y = 0.8, mouth facing +Z.
const big = (pos, tgt, fov) => ({ group: 'maw R 3.2', pos, target: tgt, fov, params: { headR: 3.2, sunAz: 165, sunEl: 12 } });
export const VIEWS = {
  bigFront: big([1.5, 4.2, 15.0], [0, 3.5, -0.6], 36),
  bigThree: big([10.0, 7.5, 10.0], [0, 3.3, -2.2], 36),
  front: { group: 'maw', pos: [0.0, 0.85, 2.3], target: [0, 0.8, -0.1], fov: 35 },
  three: { group: 'maw', pos: [1.55, 1.45, 1.55], target: [0, 0.78, -0.35], fov: 35 },
  side: { group: 'maw', pos: [2.6, 0.95, -0.35], target: [0, 0.8, -0.35], fov: 35 },
  close: { group: 'maw', pos: [0.25, 1.0, 1.6], target: [0, 0.8, -0.15], fov: 22 },
  far: { group: 'maw', pos: [3.0, 2.6, 7.5], target: [0, 0.8, -0.5], fov: 36 },
};
