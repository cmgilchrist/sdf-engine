// World bench cameras (deterministic in t from the model's poseAt): a low follow camera behind the target (grazing rays
// over the dunes: the terrain march's hard case) and a wide high view.
import model from './worldbench.model.js';
const follow = (t) => { const P = model.poseAt(t); const d = Math.hypot(P.dir[0], P.dir[2]); const b = [-P.dir[0] / d, -P.dir[2] / d];
  return { pos: [P.target[0] + 6 * b[0] + 1.2, P.target[1] + 1.6, P.target[2] + 6 * b[1] + 1.5], target: [P.target[0] + 1.5, P.target[1] + 0.6, P.target[2]], fov: 45 }; };
const wide = (t) => { const P = model.poseAt(t); const c = [(P.target[0] + P.worm[0]) / 2, 0.5, (P.target[2] + P.worm[2]) / 2];
  return { pos: [c[0] + 9, 7, c[2] + 13], target: c, fov: 45 }; };
export const VIEWS = {
  follow: { group: 'world', pos: [-6, 2, 3], target: [-11, 0.6, 0], fov: 45, params: {}, animation: 'run', camera: follow },
  wide: { group: 'world', pos: [0, 7, 13], target: [-9, 0.5, 0], fov: 45, params: {}, animation: 'run', camera: wide },
};
// the sandworm sculpture (12x, 2.6 m) standing in the dunes, 3/4 front
VIEWS.sculpt = { group: 'world', pos: [5.6, 2.3, -0.9], target: [2.0, 1.3, -5.0], fov: 40, params: {}, animation: 'run' };
