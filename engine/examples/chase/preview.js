// Chase lab page. Live controls re-simulate from t = 0 (the cache key). The same sim feeds the
// follow, wide and director cameras, and the offline video frames.
import { createRayLab } from '../../preview/raylab.js';
import model from './chase.implicit.js';
import { VIEWS } from './views.js';

createRayLab({
  title: 'CHASE',
  model,
  views: VIEWS,
  toggles: [],
  timeline: { duration: 24, animation: 'chase' },
  panel: ['targetSpeed', 'wormSpeed', 'aggression', 'seed'],
  demos: [['CHASE', 'chase']],
  credit: 'Sandworm model © earthtojake, MIT',
  onFrame: model.onFrame,
});
