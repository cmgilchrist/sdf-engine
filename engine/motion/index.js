// engine/motion: deterministic motion for SDF scenes. Plain ES modules, no DOM (except simhost's optional Web Worker).
//   prng.js      seedable PRNG with snapshot-able state (createRng, mulberry32)
//   sim.js       fixed-step sim: createSim(seed, params, { init, step }) with snapshot / restore (PRNG included)
//   behavior.js  steering: steerSeek / steerFlee / steerArrive, integrateHeading, approach (+ portableBehavior on dmath)
//   dmath.js     portable deterministic sin / cos / exp / log / atan2 ... (same bits in node and every browser)
//   loco.js      locomotion: head-history trail followed by arc length, depth channel (spineHeight), headingDir
//   deform.js    deformation channels summed on the path frame: breathing (JS + GLSL), wave, peristalsis, bulge, strike
//   anim.js      layer stack (weights / blend) + stock layers: breathLayer, ingestLayer (ingest + travelling bulge)
//   timeline.js  createSimCache (keyframe snapshot cache, O(keyEvery) scrub), createTimeline (play / pause / scrub clock),
//                camera trackers (followTracker, followCam, wideCam)
//   simhost.js   createSimHost: the same sim in a Web Worker (sim.worker.js), adopted by the page; local fallback
//   hash.js      hashValue: deterministic fingerprints of snapshots (determinism tests: test/determinism.mjs)
export * from './prng.js';
export * from './vec.js';
export * from './dmath.js';
export { createSim } from './sim.js';
export * from './behavior.js';
export * from './loco.js';
export * from './deform.js';
export * from './anim.js';
export * from './timeline.js';
export * from './simhost.js';
export * from './hash.js';
