// Splat-count and fill-rate presets. High is the 1920x1080 target (~1M splats); draft and ultra
// scale the same knobs so High can be tightened after an NVIDIA RTX PRO 4000 Blackwell Laptop GPU measurement without a code change.
// sdfScale is the SDF renderer's moving internal resolution (1 = native). Splats always raster
// at the canvas resolution; the SDF depth they test against is the raymarch's hit distance.

// maxRadius is the largest footprint radius as a fraction of the frame height (and never more than
// MAX_RADIUS_PX); a larger gaussian has its covariance clamped. sigma is the quad extent in standard
// deviations: 3.33 reaches alpha 1/255 for an opaque splat, less trades the tail for fill rate.
// near / nearFade (metres) clip splats at the lens and fade them in behind it.
export const MAX_RADIUS_PX = 1024;
export const SPLAT_NEAR = 0.2;
export const SPLAT_NEAR_FADE = 0.6;

export const SPLAT_PRESETS = {
  draft: {
    maxSplats: 100_000,
    shDegree: 0,
    maxRadius: 0.25,
    sigma: 2.4,
    sort: 'worker',
    sortHoldMs: 120,
    depthBias: 0.004,
    depthSlope: 0.002,
    sdfScale: 0.75,
  },
  high: {
    maxSplats: 1_000_000,
    shDegree: 1,
    maxRadius: 0.5,
    sigma: 3.33,
    sort: 'worker',
    sortHoldMs: 0,
    depthBias: 0.002,
    depthSlope: 0.001,
    sdfScale: 1,
  },
  ultra: {
    maxSplats: 1_000_000,
    shDegree: 3,
    maxRadius: 1,
    sigma: 3.33,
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
