// engine/scene world layer (moved from src/world.js; unchanged behaviour): N moving SDF objects in a world frame over an optional terrain, raymarched as one
// field by vendor/implicitjs scene (createSceneRenderer / preview/raylab.js). Any asset can reuse it: vehicles, props,
// characters, ops scenes. GLSL side: src/world.glsl.js (details on bounds and culling there).
//
// API
//   import { createWorld, quat } from '../scene/world.js';
//   const world = createWorld({
//     maxObjects: 8,                       // GLSL array size (compile-time; >= objects.length)
//     terrain,                             // null (no ground), createTerrain() (src/terrain.js), or any { glsl } defining
//                                          //   float terrainSDF(vec3 p) (optional extendScene(scene) / upload(sr) are used)
//     objects: [                           // each object = one GLSL function in its LOCAL frame (metres):
//       { id: 'worm', fn: 'wormSDF', bound: { center: [0, 0.5, 0], radius: 3 } },   // vec2 wormSDF(vec3 pLocal) -> (dist, matId)
//       { id: 'car',  fn: 'carSDF',  bound: { center: [0, 0.4, 0], radius: 1.2 }, shadowFn: 'carShadow' },  // optional float proxy
//       // cut: true -> the functions take (vec3 pLocal, float cut), cut = the distance the world holds so far at the point
//       // (terrain and the objects listed before; local units). A value >= cut is never used, so the function may stop early
//       // and return anything >= cut there; below cut it must return its exact value (same image, less work). List such
//       // objects last.
//     ],
//     sceneRay: true,                      // false: emit no per-ray hook (no per-ray culling, or the model calls worldSceneRay)
//     shadowEnd: false,                    // true: emit worldShadowEnd(ang) for the engine's sceneShadowEnd hook (world.glsl.js)
//   });
//   model.scene = world.extendScene({ maxSteps, ... })      // + world.uniforms (objPosScale / objQuat / objBound [N] vec4, objCount
//                                                          //   int) + terrain.extendScene (R16F textures2d + <name>Range uniform)
//   model.glsl = world.glslHead (optional: helpers + terrain, if the object fns need them) + objectFns + world.glsl + material();
//            with  vec2 map(vec3 p) { return worldMapV(p); }
//   world.set(id, { pos: [x, y, z], quat: [x, y, z, w], scale: 1, bound?: { center, radius }, visible?: bool })
//            partial updates keep the other fields; the local bound centre is rotated / scaled / moved to the world bound.
//   world.upload(sr)        // in the model's onFrame(ctx): pushes only the arrays that changed (sr.setUniform restarts
//                           // accumulation on change); a renderer seen for the first time gets everything. Also calls
//                           // terrain.upload(sr) (dirty heightfield rows only) when the terrain has one.
// The terrain GLSL (terrain.glsl: terrainSDF, terrainHeight, ...) is included by world.glslHead / world.glsl: do not add it again.
//   world.get(id) -> { pos, quat, scale, bound, visible, worldBound }, world.index(id), world.reset(), world.objects
// Quaternions are [x, y, z, w]; helpers: quat.fromAxisAngle, fromYawPitchRoll, lookRotation (local +Z forward, +Y up),
//   multiply, rotate, normalize, slerp, identity. Everything is a pure function of the set() calls (deterministic replay).
// A model with its own engine per-ray hook: createWorld({ sceneRay: false }) (or #define WORLD_NO_SCENE_RAY before
// world.glsl) and call worldSceneRay(ro, rd, tmin, tmax, kind) from its own hook.
import { worldGlsl } from './world.glsl.js';
import { quat, identity, normalize, rotate } from './quat.js';

export { quat };
export { identity as quatIdentity, multiply as quatMultiply, rotate as quatRotate, fromAxisAngle, fromYawPitchRoll, lookRotation, slerp as quatSlerp } from './quat.js';

// ---------------------------------------------------------------- world
const vec3 = (v, d) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length >= 3 ? [+v[0], +v[1], +v[2]] : d.slice();

export function createWorld({ maxObjects, terrain = null, objects = [], sceneRay = true, shadowEnd = false } = {}) {
  const N = Math.max(1, Math.floor(maxObjects ?? objects.length) || 1);
  if (objects.length > N) throw new Error(`createWorld: ${objects.length} objects > maxObjects ${N}`);
  const ids = new Map();
  objects.forEach((ob, i) => {
    if (!ob || !ob.id || !/^[A-Za-z_]\w*$/.test(ob.fn || '')) throw new Error(`createWorld: object ${i} needs { id, fn: '<glsl function name>' }`);
    if (ids.has(ob.id)) throw new Error(`createWorld: duplicate object id "${ob.id}"`);
    ids.set(ob.id, i);
  });
  const terrainGlsl = terrain ? (typeof terrain === 'string' ? terrain : terrain.glsl) : null;
  const { head, body } = worldGlsl({ maxObjects: N, objects, terrainGlsl, sceneRay, shadowEnd });

  const posScale = new Float32Array(N * 4), quatArr = new Float32Array(N * 4), boundArr = new Float32Array(N * 4);
  const state = objects.map(() => null);
  const dirty = { objPosScale: true, objQuat: true, objBound: true };
  let version = 1;
  const seen = new WeakMap();   // sr -> version last uploaded to it
  let renderers = 0;

  function initial(ob) {
    const b = ob.bound || { center: [0, 0, 0], radius: 1 };
    return { pos: [0, 0, 0], quat: identity(), scale: 1, bound: { center: vec3(b.center, [0, 0, 0]), radius: +b.radius || 0 }, visible: ob.visible !== false };
  }
  function write(i) {
    const s = state[i];
    const wc = rotate(s.quat, s.bound.center.map((c) => c * s.scale));
    const r = s.visible ? s.bound.radius * Math.abs(s.scale) : 0;
    const vals = [
      [posScale, [s.pos[0], s.pos[1], s.pos[2], s.scale], 'objPosScale'],
      [quatArr, s.quat, 'objQuat'],
      [boundArr, [s.pos[0] + wc[0], s.pos[1] + wc[1], s.pos[2] + wc[2], r], 'objBound'],
    ];
    for (const [arr, v, name] of vals) {
      for (let k = 0; k < 4; k++) {
        const x = Math.fround(v[k]);
        if (arr[i * 4 + k] !== x) { arr[i * 4 + k] = x; dirty[name] = true; }
      }
    }
    if (dirty.objPosScale || dirty.objQuat || dirty.objBound) version++;
    s.worldBound = { center: [boundArr[i * 4], boundArr[i * 4 + 1], boundArr[i * 4 + 2]], radius: boundArr[i * 4 + 3] };
  }
  function reset() {
    objects.forEach((ob, i) => { state[i] = initial(ob); write(i); });
    for (let i = objects.length; i < N; i++) { quatArr[i * 4 + 3] = 1; posScale[i * 4 + 3] = 1; }   // unused slots: off
    dirty.objPosScale = dirty.objQuat = dirty.objBound = true; version++;
  }
  function index(id) {
    const i = ids.get(id);
    if (i === undefined) throw new Error(`world: unknown object "${id}"`);
    return i;
  }
  function set(id, { pos, quat: q, scale, bound, visible } = {}) {
    const i = index(id), s = state[i];
    if (pos) s.pos = vec3(pos, s.pos);
    if (q) s.quat = normalize([+q[0], +q[1], +q[2], +q[3]]);
    if (scale != null) { if (!(+scale > 0)) throw new Error(`world.set(${id}): scale must be > 0`); s.scale = +scale; }
    if (bound) s.bound = { center: vec3(bound.center, s.bound.center), radius: bound.radius != null ? +bound.radius : s.bound.radius };
    if (visible != null) s.visible = !!visible;
    write(i);
    return world;
  }
  function get(id) {
    const s = state[index(id)];
    return { pos: s.pos.slice(), quat: s.quat.slice(), scale: s.scale, bound: { center: s.bound.center.slice(), radius: s.bound.radius },
      visible: s.visible, worldBound: { center: s.worldBound.center.slice(), radius: s.worldBound.radius } };
  }
  function upload(sr) {
    if (!sr?.setUniform) return false;
    if (terrain && typeof terrain.upload === 'function') terrain.upload(sr);   // dirty rows + range (no-op when unchanged)
    const first = !seen.has(sr);
    if (!first && seen.get(sr) === version) return false;
    // the dirty flags are per world, so a second renderer fed by the same world gets full uploads (cheap: 3 x N vec4)
    if (first) renderers++;
    const all = first || renderers > 1;
    if (all || dirty.objPosScale) sr.setUniform('objPosScale', posScale);
    if (all || dirty.objQuat) sr.setUniform('objQuat', quatArr);
    if (all || dirty.objBound) sr.setUniform('objBound', boundArr);
    if (first) sr.setUniform('objCount', objects.length);
    dirty.objPosScale = dirty.objQuat = dirty.objBound = false;
    seen.set(sr, version);
    return true;
  }

  const world = {
    maxObjects: N,
    objects: objects.map((ob, i) => ({ id: ob.id, fn: ob.fn, index: i })),
    glsl: body,          // after the object functions (contains the head when glslHead was not included earlier)
    glslHead: head,      // optional, before the object functions: terrain GLSL + helpers (worldToLocal, worldQuatRot, ...)
    uniforms: {
      objPosScale: { type: 'vec4', count: N },
      objQuat: { type: 'vec4', count: N },
      objBound: { type: 'vec4', count: N },
      objCount: { type: 'int' },
    },
    arrays: { objPosScale: posScale, objQuat: quatArr, objBound: boundArr },
    terrain,
    // merge world.uniforms (+ the terrain's textures2d / range uniform via terrain.extendScene) into a scene block; new object
    extendScene(scene = {}) {
      const sc = { ...scene, uniforms: { ...(scene.uniforms || {}), ...world.uniforms } };
      return terrain && typeof terrain.extendScene === 'function' ? terrain.extendScene(sc) : sc;
    },
    set, get, index, upload, reset,
  };
  reset();
  return world;
}
