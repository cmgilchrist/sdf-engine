// Worm kit bench page: one worm over the chase dunes. Sliders: gape, ring-count multiplier, LOD, worm scale.
import { createRayLab } from '../../host/index.js';
import model, { BENCH_DURATION } from './wormkit.bench.implicit.js';
import { VIEWS } from './views.js';

createRayLab({
  title: 'WORM KIT',
  model,
  views: VIEWS,
  toggles: [],
  timeline: { duration: BENCH_DURATION, animation: 'slither' },
  panel: ['gape', 'rings', 'wkLod', 'wormScale'],
  demos: [['SLITHER', 'slither']],
  credit: 'Sandworm model © earthtojake, MIT',
  onFrame: model.onFrame,
});
