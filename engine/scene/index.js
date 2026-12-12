// engine/scene public API: world layer (objects in a world frame, raymarched as one field), scene graph (transforms,
// bounds), bounds tree (BVH + GLSL traversal), quaternions, baked static fields (scene/bake).
export { createWorld } from './world.js';
export { worldGlsl } from './world.glsl.js';
export { quat } from './quat.js';
export { createSceneGraph } from './graph.js';
export { createBvh, buildBVH, sphereBox } from './bvh.js';
export { bvhGlsl } from './bvh.glsl.js';
