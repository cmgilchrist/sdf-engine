// Splat-count and fill-rate presets. High is the 1920x1080 target (~1M splats); draft and ultra
// scale the same knobs so High can be tightened after an RTX measurement without a code change.
// sdfScale is the SDF renderer's moving internal resolution (1 = native). Splats always raster
// at the canvas resolution; the SDF depth they test against is the raymarch's hit distance.

export const SPLAT_PRESETS = {
  draft: {
    maxSplats: 100_000,
    shDegree: 0,
    maxRadius: 28,
    sigma: 2.2,
    sort: 'worker',
    sortHoldMs: 120,
    depthBias: 0.004,
    depthSlope: 0.002,
    sdfScale: 0.75,
  },
  high: {
    maxSplats: 1_000_000,
    shDegree: 1,
    maxRadius: 48,
    sigma: 2.6,
    sort: 'worker',
    sortHoldMs: 0,
    depthBias: 0.002,
    depthSlope: 0.001,
    sdfScale: 1,
  },
  ultra: {
    maxSplats: 1_000_000,
    shDegree: 3,
    maxRadius: 96,
    sigma: 3.0,
    sort: 'worker',
    sortHoldMs: 0,
    depthBias: 0.0015,
    depthSlope: 0.0008,
    sdfScale: 1,
  },
};

export function splatPreset(name, over = {}) {
  const base = SPLAT_PRESETS[name] || SPLAT_PRESETS.high;
  return { ...base, ...over, name: SPLAT_PRESETS[name] ? name : 'high' };
}
