// SDF Library lab page: a raymarched gallery of exact signed-distance primitives and operators (./sdf.implicit.js),
// hosted by the shared raylab (camera AUTO/FREE, quality presets). Views live in ./views.js.
import { createRayLab } from '../../preview/raylab.js';
import model from './sdf.implicit.js';
import { VIEWS } from './views.js';

createRayLab({
  title: 'SDF LIBRARY',
  model,
  views: VIEWS,
  toggles: [],
  panel: [],
  demos: [],
});
