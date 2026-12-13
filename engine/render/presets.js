// Quality presets as data (draft / high / ultra): compile-time #defines of each shader variant + run-time budgets.

// Quality presets, explicit budgets (tuned for 1920x1080 at 60 fps on a discrete NVIDIA RTX PRO 4000 Blackwell Laptop GPU in high while moving).
//   steps / shadowSteps           still (accumulating) primary / shadow march caps
//   movingSteps / movingShadowSteps   caps while the camera / params / time change (single samples, adaptive scale)
//   aoTaps                        ENGINE_AO_TAPS (compile-time; ultra's moving frames use the high program's taps)
//   resScale                      internal resolution of still frames (1 = full drawing buffer)
//   movingMinScale / movingMaxScale   range of the adaptive internal scale while moving
//   eps / movingEps               primary hit epsilon in pixel footprints
//   maxSamples                    accumulation stops here (no GPU work once converged)
//   priorWeight                   weight of the deterministic first still frame (avoids a flash of 1-spp noise)
//   ultra: bounces, secSteps (bounce-ray march cap), fireflyClamp
// Step rule: a model's scene.maxSteps / scene.shadowSteps say how many steps its field needs (the sandworm's
// under-estimating field declares 400 / 96; most models 160-220 / 48-80). Every preset number is a cap on top of that:
// effective = min(preset value, model value). So high/ultra still run the model's own maxSteps (up to 400), and a model
// that declares fewer steps than a preset never gets more than it asked for (moving included).
export const SCENE_QUALITY_PRESETS = Object.freeze({
  draft: Object.freeze({ defines: { ENGINE_QUALITY: 0, ENGINE_AO_TAPS: 3, ENGINE_NO_BUMP: 1, QUALITY_LOW: 1 }, aoTaps: 3,
    steps: 160, shadowSteps: 32, movingSteps: 128, movingShadowSteps: 24, resScale: 1, movingMinScale: 0.4, movingMaxScale: 1,
    eps: 1.5, movingEps: 2.0, maxSamples: 64, priorWeight: 0 }),
  high: Object.freeze({ defines: { ENGINE_QUALITY: 1, ENGINE_AO_TAPS: 5 }, aoTaps: 5,
    steps: 400, shadowSteps: 64, movingSteps: 240, movingShadowSteps: 40, resScale: 1, movingMinScale: 0.5, movingMaxScale: 1,
    eps: 0.75, movingEps: 1.25, maxSamples: 256, priorWeight: 2 }),
  ultra: Object.freeze({ defines: { ENGINE_QUALITY: 2, ENGINE_AO_TAPS: 5 }, aoTaps: 5,
    steps: 400, shadowSteps: 64, movingSteps: 240, movingShadowSteps: 40, resScale: 1, movingMinScale: 0.5, movingMaxScale: 1,
    eps: 0.75, movingEps: 1.25, maxSamples: 1024, priorWeight: 4,
    bounces: 2, secSteps: 160, fireflyClamp: 16 }),
});

export const QUALITY_PRESETS = SCENE_QUALITY_PRESETS;
export const QUALITIES = Object.keys(SCENE_QUALITY_PRESETS);

export function normalizeSceneQuality(q) {
  q = String(q ?? "").toLowerCase();
  if (q === "low") return "draft";
  return Object.prototype.hasOwnProperty.call(SCENE_QUALITY_PRESETS, q) ? q : "high";
}
export const normalizeQuality = normalizeSceneQuality;
