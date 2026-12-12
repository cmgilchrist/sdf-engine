// Chase page with perf A/B toggles: the chase lab page on chase-ab.model.js.
import { createRayLab } from '../../preview/raylab.js';
import model from './chase-ab.model.js';
import { VIEWS } from '../chase/views.js';
createRayLab({
  title: 'CHASE · perf A/B', model, views: VIEWS, toggles: [],
  timeline: { duration: 24, animation: 'chase' },
  panel: ['wperf', 'wlod', 'wshadow', 'targetSpeed', 'wormSpeed', 'aggression', 'seed'],
  demos: [['CHASE', 'chase']],
  credit: 'Sandworm model © earthtojake, MIT',
  onFrame: model.onFrame,
});
