// Worm kit maw test page: the maw module on a straight tube, gape / breath sliders.
import { createRayLab } from '../../../host/index.js';
import model from './mawtest.implicit.js';
import { VIEWS } from './views.js';

createRayLab({
  title: 'WORM KIT MAW',
  model,
  views: VIEWS,
  toggles: [],
  timeline: { duration: 6, animation: 'gape' },
  panel: ['gape', 'spineScale', 'breathe', 'breatheRate', 'breatheDepth', 'lod'],
  demos: [['GAPE', 'gape'], ['BREATHE', 'breathe']],
  credit: 'Sandworm model © earthtojake, MIT',
});
