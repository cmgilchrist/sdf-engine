// Many-lights camera views (metres, Y up; the camera is inside the hall x -16..16, z -6..6, y 0..7). Every camera stays
// in the aisle corridor (|z| < 0.5, y about 1.7), which no emitter enters: lights.test.mjs checks 1.5 m of clearance.
export const VIEWS = {
  hall: { group: 'hall', pos: [-15.0, 1.75, 0.3], target: [4.0, 1.0, -0.2], fov: 68 },
  aisle: { group: 'hall', pos: [-7.5, 1.7, 0.0], target: [10.0, 0.3, 0.0], fov: 58 },
  close: { group: 'detail', pos: [0.6, 1.7, -0.1], target: [2.0, 0.95, 2.6], fov: 50 },
  orbit: { group: 'hall', pos: [-0.4, 1.8, 0.0], target: [0.0, 1.68, 0.0], fov: 72, orbit: 6 },
  default: { group: 'hall', hidden: true, pos: [-15.0, 1.75, 0.3], target: [4.0, 1.0, -0.2], fov: 68 },
};
