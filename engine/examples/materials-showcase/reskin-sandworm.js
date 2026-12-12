// Sandworm re-skin: the unmodified sandworm example (../sandworm/sandworm.implicit.js is imported, not edited) with a
// material layer on top: matte weathered chitin with a slightly different tone per plate (the model's own plate ids),
// ridges polished by blown sand, pale sand caked into the seams and creases, dark grime where it is deepest.
// The original look stays underneath: every layer blends over M.base(), the model's own material().
import sandworm, * as sw from '../sandworm/sandworm.implicit.js';
import { VIEWS as SW_VIEWS } from '../sandworm/views.js';
import * as M from '../../matlayer/index.js';

export function createSandwormReskin(opts = {}) {
  // the sculpture is ~0.22 m tall: wear features are millimetres
  const layer = M.createMaterialLayer({ curvatureRadius: 0.002, ...opts });
  const base = M.base();
  const tooth = M.glsl('float', 'isTooth(sw_his($0))', M.P);           // the model's own needle mask (GLSL of the wrapped scene)
  // (SS: the model's scale global `s`, which the layer's own `out MlS s` shadows inside a material function)
  // ---- the model's own plate layout, read back from its GLSL (rest space: nothing here swims when the worm moves)
  // w: straight-worm coordinates (mm), as paint() computes them
  const w = M.glsl('vec3', '(gLong ? swF_straightW(sw_his($0)) : unbend(domain_rotateAxis(sw_his($0) - wormBase, vec3(0.0), vec3(0.0, 1.0, 0.0), -radians(lean))))', M.P);
  const onWorm = M.glsl('float', '(1.0 - easeBand(3.0 * (bodyR / 49.0), 8.0 * (bodyR / 49.0), length($0.xy) - profileR($0.z)))', w);
  // hide plates (hideParts): ring number along the spine, plate index round the ring
  const phase = M.glsl('float', 'ringPhase($0)', w);
  const ringN = M.floor(phase), ringF = M.fract(phase);
  const u = M.glsl('float', '(atan($0.y, $0.x) / tau * 13.0 + 7.0 * hash1($1, 9.0) + 0.22 * sin(3.0 * atan($0.y, $0.x) + 1.7 * $1) + 0.2 * wf($0 + vec3(4.0), 20.0 * (bodyR / 49.0)))', w, ringN);
  const hideId = M.glsl('vec3', 'vec3(hash1(mod(floor($0), 13.0) + 3.0, $1 * 7.0 + 1.0), hash1(mod(floor($0), 13.0) + 11.0, $1 * 5.0 + 2.0), max(1.0 - clamp(min(fract($0), 1.0 - fract($0)) * tau * profileR($3.z) / 13.0 / (1.7 * (bodyR / 49.0)), 0.0, 1.0), 1.0 - clamp(min($2, 1.0 - $2) * 11.5 / 2.0, 0.0, 1.0)))', u, ringN, ringF, w);
  // rim blocks (wormBody): the wrapped 15 x 6 Voronoi network on the lip torus; xy = cell coordinates, z = distance from the torus core / lipT
  const rimQ = M.glsl('vec3', 'vec3(atan($0.y, $0.x) / tau * 15.0, atan(($0.z - wormLen + 6.0 * (bodyR / 49.0)) * 1.05, length($0.xy) - (mawR + (headR - mawR) * 0.5 + 3.9 * (bodyR / 49.0))) / tau * 6.0, length(vec2(length($0.xy) - (mawR + (headR - mawR) * 0.5 + 3.9 * (bodyR / 49.0)), ($0.z - wormLen + 6.0 * (bodyR / 49.0)) * 1.05)) / ((headR - mawR) * 0.5 + 4.4 * (bodyR / 49.0)))', w);
  const rimK = M.glsl('float', '(1.0 - smoothstep(1.15, 1.5, $0.z))', rimQ);
  const rimCell = M.glsl('vec3', 'vec3(vor2($0.xy, vec2(15.0, 6.0), 7.0).id, vor2($0.xy, vec2(15.0, 6.0), 7.0).wall)', rimQ);
  const rimId = M.glsl('vec3', 'vec3(hash1($0.x + 5.0, $0.y + 13.0), hash1($0.x + 41.0, $0.y + 2.0), 1.0 - clamp($0.z * tau * min((mawR + (headR - mawR) * 0.5 + 3.9 * (bodyR / 49.0)) / 15.0, ((headR - mawR) * 0.5 + 4.4 * (bodyR / 49.0)) / 6.0) / (2.0 * (bodyR / 49.0)), 0.0, 1.0))', rimCell);
  // xy: two random numbers per plate, z: 1 in the seam between plates; faded in with the model's own plate stage (build)
  const plate = M.glsl('vec3', '(mix(vec3(0.5, 0.5, 0.0), mix($0, $1, $2), $3 * (1.0 - $4) * hPlate))', hideId, rimId, rimK, onWorm, tooth);
  const pv = M.x(plate), ph = M.y(plate), seam = M.z(plate);

  // ---- masks from the surface itself
  const concave = M.max(M.mul(M.curvature, -1), 0), convex = M.max(M.curvature, 0), occl = M.oneMinus(M.ao);
  const lowNz = M.fbm({ scale: 55, octaves: 2 });
  const crevice = M.add(M.add(M.mul(M.min(concave, 1.0), 0.45), M.mul(occl, 0.4)), M.add(M.mul(seam, 0.85), M.mul(lowNz, 0.1)));
  const deep = M.mul(M.saturate(M.add(M.mul(M.sub(M.add(M.mul(occl, 1.6), M.mul(concave, 0.5)), 1.0), 4), 0.5)), M.oneMinus(tooth));
  const sandMask = M.mul(M.saturate(M.add(M.mul(M.sub(crevice, 0.54), 5), 0.5)), M.mul(M.oneMinus(tooth), M.oneMinus(M.mul(deep, 0.9))));
  const halo = M.saturate(M.add(M.mul(M.sub(crevice, 0.36), 2.5), 0.5));
  const grimeMask = M.mul(M.max(M.mul(halo, 0.6), M.mul(deep, 0.85)), M.oneMinus(tooth));
  const polish = M.mul(M.smoothstep(0.3, 0.9, convex), M.oneMinus(tooth));

  // ---- chitin: the model's colour pulled to a muted brown, matte faces, each plate a little different, ridges sand-polished
  const tint = M.mul(M.mix([0.64, 0.49, 0.38], [0.55, 0.50, 0.44], ph), M.mix(0.84, 1.14, pv));
  const bAlb = M.get(base, 'albedo');
  const body = M.mul(M.mix(bAlb, M.luminance(bAlb), 0.25), tint);
  const chitin = M.surface({
    from: base,
    albedo: M.mix(body, M.mul(body, [1.3, 1.25, 1.18]), polish),
    roughness: M.mix(M.get(base, 'roughness'), M.mix(M.mix(0.8, 0.7, pv), 0.42, polish), M.oneMinus(tooth)), spec: 0.04,
  });
  // sand: the CC0 sand set at a scale that suits the sculpture, pale
  const sand = M.pbr('sand', { tile: 0.075, blend: 5, tint: [1.15, 0.98, 0.78], normal: 1.4 });
  const cake = M.surface({ from: sand, albedo: M.mix(M.get(sand, 'albedo'), [0.86, 0.76, 0.60], 0.7), roughness: 0.95 });
  const grime = M.surface({ albedo: '#1c130c', roughness: 0.7 });
  const dust = M.mul(M.settle({ amount: 0.4, scale: 40, breakup: 0.2, sharpness: 2 }), M.mul(M.oneMinus(tooth), 0.5));   // blown sand lying on everything that faces up
  let m = M.blend(chitin, grime, M.mul(M.streaks({ amount: 0.3, scale: 180, stretch: 22, octaves: 2 }), 0.3));
  m = M.blend(m, grime, grimeMask);
  m = M.blend(m, cake, M.max(sandMask, dust));
  // the plinth and the ground it stands on stay sandstone: all sand below ~3 cm, chitin above
  m = M.blend(sand, m, M.smoothstep(0.016, 0.034, M.add(M.y(M.P), M.mul(M.fbm({ scale: 90, octaves: 3 }), 0.006))));
  layer.assign({ id: 1 }, m);
  const model = layer.apply(sandworm, { name: 'Sandworm (weathered)' });
  // shot-only close-ups: 480x270 at these fields of view has about the pixel footprint of the 1080p studio shots
  const views = { ...SW_VIEWS,
    'rim-zoom': { ...SW_VIEWS.maw, group: 'studio', hidden: true, target: [0.002, 0.15, 0.06], fov: 13 },
    'flank-zoom': { ...SW_VIEWS.turntable, group: 'studio', hidden: true, target: [0.03, 0.11, -0.01], fov: 15 } };
  return { model, layer, base: sandworm, views, baseUrl: new URL('../sandworm/', import.meta.url).href,
    lab: {
      title: 'SANDWORM · WEATHERED', timeline: { duration: 12, animation: 'build' },
      panel: ['build', 'breathe', 'palette', 'lightAz', 'lightEl'], demos: [['BUILD LOOP', 'build'], ['BREATHE', 'breathe']],
      paletteNames: sw.PALETTES, credit: 'Sandworm model © earthtojake, MIT · sand texture: Poly Haven, CC0',
    } };
}
