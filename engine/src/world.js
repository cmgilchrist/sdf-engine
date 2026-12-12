// World layer (chase-engine system 1): N moving SDF objects in a world frame over an optional terrain, raymarched as one
// field by vendor/implicitjs scene (createSceneRenderer / preview/raylab.js). Any asset can reuse it: vehicles, props,
// characters, ops scenes. GLSL side: src/world.glsl.js (details on bounds and culling there).
//
// API
//   import { createWorld, quat } from '../src/world.js';
//   const world = createWorld({
//     maxObjects: 8,                       // GLSL array size (compile-time; >= objects.length)
//     terrain,                             // null (no ground), createTerrain() (src/terrain.js), or any { glsl } defining
//                                          //   float terrainSDF(vec3 p) (optional extendScene(scene) / upload(sr) are used)
//     objects: [                           // each object = one GLSL function in its LOCAL frame (metres):
//       { id: 'worm', fn: 'wormSDF', bound: { center: [0, 0.5, 0], radius: 3 } },   // vec2 wormSDF(vec3 pLocal) -> (dist, matId)
//       { id: 'car',  fn: 'carSDF',  bound: { center: [0, 0.4, 0], radius: 1.2 }, shadowFn: 'carShadow' },  // optional float proxy
//     ],
//     sceneRay: true,                      // false: emit no per-ray hook (no per-ray culling, or the model calls worldSceneRay)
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

// ---------------------------------------------------------------- quaternions [x, y, z, w]
const identity = () => [0, 0, 0, 1];
function normalize(q) {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}
/** a * b (apply b first, then a) */
function multiply(a, b) {
  const [ax, ay, az, aw] = a, [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}
/** rotate vector v by unit quaternion q */
function rotate(q, v) {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)];
}
function fromAxisAngle(axis, angle) {
  const l = Math.hypot(axis[0], axis[1], axis[2]) || 1, s = Math.sin(angle / 2) / l;
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
}
/** yaw about +Y, then pitch about local +X, then roll about local +Z (radians): q = yaw * pitch * roll */
function fromYawPitchRoll(yaw, pitch = 0, roll = 0) {
  return multiply(multiply(fromAxisAngle([0, 1, 0], yaw), fromAxisAngle([1, 0, 0], pitch)), fromAxisAngle([0, 0, 1], roll));
}
/** rotation taking local +Z to `forward` and local +Y as close as possible to `up` */
function lookRotation(forward, up = [0, 1, 0]) {
  const nz = Math.hypot(...forward) || 1;
  const z = forward.map((c) => c / nz);
  let x = [up[1] * z[2] - up[2] * z[1], up[2] * z[0] - up[0] * z[2], up[0] * z[1] - up[1] * z[0]];
  let nx = Math.hypot(...x);
  if (nx < 1e-8) { x = Math.abs(z[0]) < 0.9 ? [0, z[2], -z[1]] : [-z[2], 0, z[0]]; nx = Math.hypot(...x); }   // forward || up
  x = x.map((c) => c / nx);
  const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
  // rotation matrix with columns x, y, z -> quaternion (Shepperd)
  const m00 = x[0], m11 = y[1], m22 = z[2], tr = m00 + m11 + m22;
  let q;
  if (tr > 0) { const s = Math.sqrt(tr + 1) * 2; q = [(y[2] - z[1]) / s, (z[0] - x[2]) / s, (x[1] - y[0]) / s, s / 4]; }
  else if (m00 > m11 && m00 > m22) { const s = Math.sqrt(1 + m00 - m11 - m22) * 2; q = [s / 4, (y[0] + x[1]) / s, (z[0] + x[2]) / s, (y[2] - z[1]) / s]; }
  else if (m11 > m22) { const s = Math.sqrt(1 + m11 - m00 - m22) * 2; q = [(y[0] + x[1]) / s, s / 4, (z[1] + y[2]) / s, (z[0] - x[2]) / s]; }
  else { const s = Math.sqrt(1 + m22 - m00 - m11) * 2; q = [(z[0] + x[2]) / s, (z[1] + y[2]) / s, s / 4, (x[1] - y[0]) / s]; }
  return normalize(q);
}
function slerp(a, b, k) {
  let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const bb = d < 0 ? b.map((c) => -c) : b;
  d = Math.abs(d);
  if (d > 0.9995) return normalize(a.map((c, i) => c + (bb[i] - c) * k));
  const th = Math.acos(d), s = Math.sin(th);
  const wa = Math.sin((1 - k) * th) / s, wb = Math.sin(k * th) / s;
  return a.map((c, i) => c * wa + bb[i] * wb);
}
export const quat = { identity, normalize, multiply, rotate, fromAxisAngle, fromYawPitchRoll, lookRotation, slerp };
export { identity as quatIdentity, multiply as quatMultiply, rotate as quatRotate, fromAxisAngle, fromYawPitchRoll, lookRotation, slerp as quatSlerp };

// ---------------------------------------------------------------- world
const vec3 = (v, d) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length >= 3 ? [+v[0], +v[1], +v[2]] : d.slice();

export function createWorld({ maxObjects, terrain = null, objects = [], sceneRay = true } = {}) {
  const N = Math.max(1, Math.floor(maxObjects ?? objects.length) || 1);
  if (objects.length > N) throw new Error(`createWorld: ${objects.length} objects > maxObjects ${N}`);
  const ids = new Map();
  objects.forEach((ob, i) => {
    if (!ob || !ob.id || !/^[A-Za-z_]\w*$/.test(ob.fn || '')) throw new Error(`createWorld: object ${i} needs { id, fn: '<glsl function name>' }`);
    if (ids.has(ob.id)) throw new Error(`createWorld: duplicate object id "${ob.id}"`);
    ids.set(ob.id, i);
  });
  const terrainGlsl = terrain ? (typeof terrain === 'string' ? terrain : terrain.glsl) : null;
  const { head, body } = worldGlsl({ maxObjects: N, objects, terrainGlsl, sceneRay });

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
