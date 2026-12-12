// Dry machine lab page: the benchtop mill alone, driven by its 20 s machining script (./machine.js).
import { createRayLab } from '../../host/index.js';
import model from './dry.model.js';
import { VIEWS } from './views.js';
import { createMachine } from './machine.js';

const machine = createMachine();

createRayLab({
  title: 'BENCHTOP MILL · DRY',
  model,
  views: VIEWS,
  toggles: [],
  panel: [],
  demos: [],
  onFrame(ctx) {
    const s = machine.apply(((ctx.t % machine.duration) + machine.duration) % machine.duration);
    ctx.setUniform('mcHead', s.uniforms.mcHead);
    ctx.setUniform('mcHeadVel', s.uniforms.mcHeadVel);
    return s;
  },
});
