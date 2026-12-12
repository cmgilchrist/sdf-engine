// Many-lights camera views (metres, Y up; the camera is inside the hall x -16..16, z -6..6, y 0..7).
export const VIEWS = {
  hall: { group: 'hall', pos: [-15.2, 3.1, 1.3], target: [4.0, 1.7, 0.0], fov: 62 },
  aisle: { group: 'hall', pos: [-13.0, 1.6, 0.0], target: [10.0, 1.5, 0.0], fov: 55 },
  close: { group: 'detail', pos: [3.0, 1.7, -1.2], target: [4.6, 0.9, 2.6], fov: 55 },
  orbit: { group: 'hall', pos: [0.0, 3.0, 4.6], target: [0.0, 1.4, 0.0], fov: 70, orbit: 6 },
  default: { group: 'hall', hidden: true, pos: [-15.2, 3.1, 1.3], target: [4.0, 1.7, 0.0], fov: 62 },
};
