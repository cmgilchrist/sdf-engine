// Coolant machine camera views (metres, Y up; enclosure open toward +z and up). duration = the machining script length.
export const VIEWS = {
  hero: { group: 'machine', pos: [0.40, 0.62, 1.02], target: [0.0, 0.19, 0.0], fov: 36, duration: 20 },
  tool: { group: 'machine', pos: [0.17, 0.30, 0.36], target: [0.0, 0.20, 0.0], fov: 40, duration: 20 },
  wall: { group: 'machine', pos: [0.24, 0.36, 0.50], target: [-0.14, 0.26, -0.22], fov: 50, duration: 20 },
  top: { group: 'machine', pos: [0.0, 1.05, 0.30], target: [0.0, 0.08, 0.02], fov: 40, duration: 20 },
};
