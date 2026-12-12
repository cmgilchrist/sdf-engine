// World bench page: the world-layer perf systems on a chase-like scene, hosted by the shared raylab.
import { createRayLab } from '../../preview/raylab.js';
import model from './worldbench.model.js';
import { VIEWS } from './views.js';
createRayLab({
  title: 'WORLD BENCH', model, views: VIEWS, toggles: [],
  timeline: { duration: 16, animation: 'run' },
  panel: ['wperf', 'wlod', 'wshadow'],
  onFrame: model.onFrame,
});
