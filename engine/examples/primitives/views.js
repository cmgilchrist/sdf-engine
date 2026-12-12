// SDF Library camera views (metres, Y up): same framings as the gallery shots; specimens turn with time.
export const VIEWS = {
  library: { group: 'board', pos: [-1.0, 3.9, 4.5], target: [-0.95, 0.0, 0.1], fov: 46 },
  primitives: { group: 'board', pos: [-0.45, 2.3, 1.75], target: [-0.45, 0.05, -0.95], fov: 52 },
  operators: { group: 'board', pos: [-0.45, 2.1, 1.75], target: [-0.45, 0.1, 0.4], fov: 50 },
  blends: { group: 'board', pos: [-0.45, 1.6, 3.2], target: [-0.45, 0.1, 1.35], fov: 50 },
  blend: { group: 'detail', pos: [-0.85, 0.7, 2.2], target: [-0.31, 0.24, 1.43], fov: 30 },
  default: { group: 'board', hidden: true, pos: [-1.0, 3.9, 4.5], target: [-0.95, 0.0, 0.1], fov: 46 },
};
