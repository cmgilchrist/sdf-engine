// Many lights, classic view (no ReSTIR): the scene model (./manylights.model.js) in the shared raylab with the sun
// renderer. The bulbs show as emissive dots; classicSun = 1 switches on an ambient + fill so the hall is visible.
import { createRayLab } from '../../host/index.js';
import model from './manylights.model.js';
import { VIEWS } from './views.js';

const views = Object.fromEntries(Object.entries(VIEWS).map(([k, v]) => [k, { ...v, params: { classicSun: 1, ...(v.params || {}) } }]));

createRayLab({
  title: 'MANY LIGHTS · CLASSIC',
  model,
  views,
  toggles: [],
  panel: ['gridX', 'gridZ', 'bulb', 'speed', 'moveFrac', 'classicSun'],
  demos: [],
});
