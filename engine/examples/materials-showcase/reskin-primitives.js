// SDF-library re-skin: the unmodified primitives gallery (../primitives/sdf.implicit.js is imported, not edited) with a
// material layer: worn enamel on the specimens (a colour per specimen, chipped to bare steel on the edges, grime in the
// concave parts), cast-iron pedestals, a concrete floor that keeps the model's glowing name plates.
// The specimens turn, so their procedural materials are evaluated in each specimen's own frame through the wrapped
// model's sdl_local() (a GLSL function of the original scene): the wear turns with the part.
import primitives from '../primitives/sdf.implicit.js';
import { VIEWS as PRIM_VIEWS } from '../primitives/views.js';
import * as M from '../../matlayer/index.js';

export function createPrimitivesReskin(opts = {}) {
  const layer = M.createMaterialLayer({ curvatureRadius: 0.006, ...opts });
  const base = M.base();
  // floor: concrete under the model's own emissive lettering
  const concrete = M.pbr('concrete', { tile: 1.6, tint: [0.42, 0.43, 0.46] });
  layer.assign({ id: 1 }, M.surface({ from: concrete, emissive: M.get(base, 'emissive'),
    albedo: M.mul(M.get(concrete, 'albedo'), M.sub(1, M.mul(M.luminance(M.get(base, 'emissive')), 0.5))) }));
  // pedestals: cast iron, edges rubbed bright
  const iron = M.pbr('cast_iron', { tile: 0.6 });
  layer.assign({ id: 2 }, M.blend(iron, M.surface({ albedo: '#a9acb0', roughness: 0.3, metal: 1 }), M.edgeWear({ amount: 0.42, scale: 90, sharpness: 6 })));
  // specimens (ids 4 and the 5..5.9 blend range): enamel per specimen in the specimen's own frame
  const local = M.glsl('vec3', 'sdl_local($0, sdl_cell($0.xz))', M.P);
  const cellId = M.glsl('float', 'kit_hash12(vec2(sdl_cell($0.xz)) + 3.7)', M.P);
  const hue = M.glsl('vec3', '(0.5 + 0.5 * cos(6.2831853 * ($0 * 0.85 + vec3(0.0, 0.33, 0.67))))', cellId);
  const enamel = M.surface({
    albedo: M.mul(M.mix(hue, [0.5, 0.5, 0.5], 0.35), M.add(0.5, M.mul(M.fbm({ p: local, scale: 9, octaves: 3 }), 0.08))),
    roughness: 0.32, bump: { height: M.fbm({ scale: 700, octaves: 2 }), amount: 1e-5 } });
  const steel = M.surface({ albedo: '#8d9094', roughness: M.add(0.3, M.mul(M.fbm({ p: local, scale: 160, octaves: 2 }), 0.08)), metal: 1 });
  const chips = M.edgeWear({ p: local, amount: 0.5, scale: 110, breakup: 0.8, sharpness: 7 });
  const rust = M.surface({ albedo: M.mix('#5a2c14', '#2c170c', M.fbm({ p: local, scale: 60, unit: true })), roughness: 0.85 });
  let m = M.blend(enamel, steel, chips);
  m = M.blend(m, rust, M.mul(M.cavity({ p: local, amount: 0.45, scale: 70 }), 0.9));
  layer.assign({ min: 4, max: 6 }, m);
  const model = layer.apply(primitives, { name: 'SDF Library (worn enamel)' });
  return { model, layer, base: primitives, views: PRIM_VIEWS, baseUrl: new URL('../primitives/', import.meta.url).href,
    lab: { title: 'SDF LIBRARY · WORN ENAMEL', panel: [], demos: [] } };
}
