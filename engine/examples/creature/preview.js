// Creature example page: engine-only creature (locomotion + deformation over terrain).
import { createRayLab } from '../../preview/raylab.js';
import model from './creature.model.js';
import { VIEWS } from './views.js';

createRayLab({ title: 'CREATURE', model, views: VIEWS, toggles: [], timeline: { duration: 20, animation: 'run' }, panel: [], demos: [['RUN', 'run']], onFrame: model.onFrame });
