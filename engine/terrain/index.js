// engine/terrain: GPU heightfield terrain (R16F texture + CPU master copy) with displacement stamps and dirty-region uploads.
//   terrain.js       createTerrain (stamp / add / decay / snapshot / restore / upload), toHalf / fromHalf
//   stamps.js        mound, furrow, crater, splash kernels
//   oplog.js         createTerrainLog: sim-recorded terrain ops with heightfield checkpoints (O(1)-ish scrub, thread transfer)
//   terrain.glsl.js  terrainGlsl (terrainSDF / terrainHeight / terrainNormal), procedural bases (dunes)
export * from './terrain.js';
export * from './terrain.glsl.js';
export * from './oplog.js';
