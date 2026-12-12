// Sandworm re-skin: the unmodified sandworm example (../sandworm/sandworm.implicit.js is imported, not edited) with a
// material layer on top: weathered chitin (edges polished by blown sand, darker in the lee), sand caked into the
// creases and settled on everything that faces up, dark run-off streaks down the flanks.
// The original look stays underneath: every layer blends over M.base(), the model's own material().
import sandworm, * as sw from '../sandworm/sandworm.implicit.js';
import { VIEWS as SW_VIEWS } from '../sandworm/views.js';
import * as M from '../../matlayer/index.js';

export function createSandwormReskin(opts = {}) {
  // the sculpture is ~0.22 m tall: wear features are millimetres
  const layer = M.createMaterialLayer({ curvatureRadius: 0.0014, ...opts });
  const base = M.base();
  const tooth = M.glsl('float', 'isTooth(sw_his($0))', M.P);           // the model's own needle mask (GLSL of the wrapped scene)
  // chitin: the model's colour, deepened and glossier; convex ridges are sand-polished and lighter
  const plates = M.worley({ scale: 520, jitter: 0.8 });
  const polish = M.saturate(M.add(M.mul(M.curvature, 1.4), M.mul(M.fbm({ scale: 300, octaves: 3 }), 0.5)));
  const chitin = M.surface({
    from: base,
    albedo: M.mul(M.get(base, 'albedo'), M.mix(M.mix([0.20, 0.13, 0.09], [0.30, 0.20, 0.13], plates.cell), [0.95, 0.70, 0.45], polish)),
    roughness: M.mix(0.46, 0.2, polish), spec: 0.05,
    bump: { height: M.mul(M.smoothstep(0.0, 0.12, plates.edge), 0.6), amount: 1.6e-4, eps: 1.2e-4 },
  });
  // sand: the CC0 sand set at a scale that suits the sculpture, tinted towards the model's sandstone
  const sand = M.pbr('sand', { tile: 0.075, blend: 5, tint: [1.15, 0.98, 0.78], normal: 1.4 });
  const caked = M.max(M.cavity({ amount: 0.5, scale: 240, breakup: 0.7, aoWeight: 1.1, sharpness: 2.5 }),
    M.settle({ amount: 0.45, scale: 170, breakup: 0.5, sharpness: 4 }));
  const stains = M.surface({ albedo: '#120c07', roughness: 0.55 });
  let m = M.blend(chitin, stains, M.mul(M.streaks({ amount: 0.34, scale: 260, stretch: 22 }), 0.55));
  m = M.blend(m, sand, M.mul(caked, M.oneMinus(tooth)), { heightBlend: 0.25 });
  // the plinth and the ground it stands on stay sandstone: all sand below ~3 cm, chitin above
  m = M.blend(sand, m, M.smoothstep(0.016, 0.034, M.add(M.y(M.P), M.mul(M.fbm({ scale: 90, octaves: 3 }), 0.006))));
  layer.assign({ id: 1 }, m);
  const model = layer.apply(sandworm, { name: 'Sandworm (weathered)' });
  return { model, layer, base: sandworm, views: SW_VIEWS, baseUrl: new URL('../sandworm/', import.meta.url).href,
    lab: {
      title: 'SANDWORM · WEATHERED', timeline: { duration: 12, animation: 'build' },
      panel: ['build', 'breathe', 'palette', 'lightAz', 'lightEl'], demos: [['BUILD LOOP', 'build'], ['BREATHE', 'breathe']],
      paletteNames: sw.PALETTES, credit: 'Sandworm model © earthtojake, MIT · sand texture: Poly Haven, CC0',
    } };
}
