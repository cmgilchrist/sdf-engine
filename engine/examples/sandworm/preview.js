// Sandworm lab page: earthtojake's GSL sandworm ported to one raymarched SDF, hosted by the shared raylab
// (camera AUTO/FREE, PARAMS panel, quality presets, timeline). Views live in ./views.js.
import { createRayLab } from '../../preview/raylab.js';
import model, * as sandworm from './sandworm.implicit.js';
import { VIEWS } from './views.js';

createRayLab({
  title: 'SANDWORM',
  model,
  views: VIEWS,
  toggles: [],
  timeline: { duration: 12, animation: 'build' },
  // phase-2 and breathe params appear once the model declares them; unknown ids are skipped
  panel: ['height', 'lean', 'headTilt', 'mawOpen', 'spineCount', 'roughness', 'build', 'breathe', 'breatheRate', 'breatheDepth', 'length', 'wormLength', 'wave', 'surfacing', 'swallow', 'preyKind', 'palette', 'lightAz', 'lightEl'],
  demos: [['BUILD LOOP', 'build'], ['LENGTH', 'length'], ['SURFACING', 'surfacing'], ['SWALLOW', 'swallow'], ['BREATHE', 'breathe']],
  paletteNames: sandworm.PALETTES || ['Original', 'Arrakis tan', 'Ochre dusk', 'Pale clay'],
  credit: 'Sandworm model © earthtojake, MIT',
  onFrame: sandworm.onFrame || model.onFrame,
});
