// SDF-library re-skin: the unmodified primitives gallery (../primitives/sdf.implicit.js is imported, not edited) with a
// material layer: worn enamel on the specimens (a colour per specimen, chipped to bare steel on the edges, grime in the
// concave parts), cast-iron pedestals, a concrete floor that keeps the model's glowing name plates.
// The specimens turn, so their procedural materials are evaluated in each specimen's own frame through the wrapped
// model's sdl_local() (a GLSL function of the original scene): the wear turns with the part.
import primitives from '../primitives/sdf.implicit.js';
import { VIEWS as PRIM_VIEWS } from '../primitives/views.js';
import * as M from '../../matlayer/index.js';

export function createPrimitivesReskin(opts = {}) {
  // curvature taps 1.6 cm out (specimens are ~0.25 m): the worn edge band is ~4 px wide from the overview camera at
  // 1080p, and the radius stays above the 1.5 px floor down to 480x270, so every resolution shows the same wear
  const layer = M.createMaterialLayer({ curvatureRadius: 0.016, ...opts });
  const base = M.base();
  // floor: concrete under the model's own emissive lettering
  const concrete = M.pbr('concrete', { tile: 1.6, tint: [0.42, 0.43, 0.46] });
  layer.assign({ id: 1 }, M.surface({ from: concrete, emissive: M.get(base, 'emissive'),
    albedo: M.mul(M.get(concrete, 'albedo'), M.sub(1, M.mul(M.luminance(M.get(base, 'emissive')), 0.5))) }));
  // pedestals: cast iron, edges rubbed bright (wide band: the rim has to read from the overview camera)
  const iron = M.pbr('cast_iron', { tile: 0.6 });
  layer.assign({ id: 2 }, M.blend(iron, M.surface({ albedo: '#c4c6c8', roughness: 0.34, metal: 0.7 }),
    M.edgeWear({ amount: 0.62, scale: 70, breakup: 0.55, sharpness: 7 })));
  // specimens (ids 4 and the 5..5.9 blend range): enamel per specimen in the specimen's own frame
  const local = M.glsl('vec3', 'sdl_local($0, sdl_cell($0.xz))', M.P);
  const cellId = M.glsl('float', 'kit_hash12(vec2(sdl_cell($0.xz)) + 3.7)', M.P);
  const cellVal = M.glsl('float', 'kit_hash12(vec2(sdl_cell($0.xz)) * 1.37 + 11.3)', M.P);
  const hue = M.glsl('vec3', '(0.5 + 0.5 * cos(6.2831853 * ($0 * 0.85 + vec3(0.0, 0.33, 0.67))))', cellId);
  // shared noises (specimen frame): fine chip breakup, slow wear variation (some edges worn hard, some nearly intact), dust
  const chipNz = M.fbm({ p: local, scale: 75, octaves: 4 });
  const slowNz = M.fbm({ p: local, scale: 13, octaves: 2 });
  const dust = M.fbm({ p: local, scale: 28, octaves: 3, unit: true });
  const convex = M.saturate(M.mul(M.curvature, 1.6));
  // industrial enamel: the cell hue pulled toward grey, a value step per specimen, dusty matte faces, a sheen on the edges
  const enamel = M.surface({
    albedo: M.mul(M.mix(hue, [0.46, 0.47, 0.45], 0.55), M.mul(M.add(0.34, M.mul(cellVal, 0.16)), M.add(0.8, M.mul(dust, 0.4)))),
    roughness: M.clamp(M.sub(M.add(0.42, M.mul(dust, 0.22)), M.mul(convex, 0.26)), 0.16, 0.9),
    bump: { height: M.fbm({ scale: 700, octaves: 2 }), amount: 1e-5 } });
  // chips: one wear field, two thresholds: the wider one is the dark primer / rust rim, the tighter one bare bright steel.
  // Only curvature above 0.45 counts as an edge: spheres and tubes (2 h / r ~ 0.3 .. 0.4 at this tap radius) keep
  // their paint except for noise-driven scuffs, sharp edges (~1) wear through in a band about half the radius wide
  const edge = M.mul(M.smoothstep(0.45, 1.05, M.curvature), 0.55);   // under the noise amplitude: edges chip, they do not strip clean
  const wear = M.add(M.add(edge, M.mul(chipNz, 0.65)), M.mul(slowNz, 0.32));
  const rimMask = M.saturate(M.add(M.mul(M.sub(wear, 0.3), 9), 0.5));
  const chipMask = M.saturate(M.add(M.mul(M.sub(wear, 0.42), 12), 0.5));
  const primer = M.surface({ albedo: M.mix('#3a1e12', '#1c1512', M.saturate(M.add(0.5, M.mul(chipNz, 1.5)))), roughness: 0.8 });
  const steel = M.surface({ albedo: '#d2d4d6', roughness: M.add(0.3, M.mul(chipNz, 0.08)), metal: 0.6 });
  // grime / rust in the concave parts and occluded creases
  const rust = M.surface({ albedo: M.mix('#4a2410', '#16100c', M.fbm({ p: local, scale: 60, unit: true })), roughness: 0.9 });
  const grime = M.cavity({ p: local, amount: 0.62, scale: 55, breakup: 0.55, sharpness: 4, aoWeight: 2.2, gain: 1.6 });
  let m = M.blend(enamel, primer, rimMask);
  m = M.blend(m, steel, chipMask);
  m = M.blend(m, rust, M.mul(grime, 0.92));
  layer.assign({ min: 4, max: 6 }, m);
  const model = layer.apply(primitives, { name: 'SDF Library (worn enamel)' });
  // extra shot-only views: the overview / blends cameras at a quarter of the field of view, i.e. a 480x270 shot has the
  // pixel footprint (and so the curvature tap radius) of the middle of a 1920x1080 one
  const views = { ...PRIM_VIEWS,
    'library-zoom': { ...PRIM_VIEWS.library, group: 'detail', hidden: true, fov: PRIM_VIEWS.library.fov / 4 },
    'blends-zoom': { ...PRIM_VIEWS.blends, group: 'detail', hidden: true, fov: PRIM_VIEWS.blends.fov / 4 } };
  return { model, layer, base: primitives, views, baseUrl: new URL('../primitives/', import.meta.url).href,
    lab: { title: 'SDF LIBRARY · WORN ENAMEL', panel: [], demos: [] } };
}
