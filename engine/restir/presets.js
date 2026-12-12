// Quality presets of the ReSTIR direct-lighting pipeline as data (draft / high / ultra): the cost-scaling knobs.
// Every field can be overridden per scene (model.scene.restir), per renderer (opts) or at run time (rr.set({ ... })).
//   scale            internal resolution relative to the drawing buffer (G-buffer, reservoirs, denoiser); the TAA resolve
//                    upsamples to full resolution
//   steps            primary march cap (min with the model's scene.maxSteps)
//   shadowSteps      shadow-ray march cap (min with the model's scene.shadowSteps)
//   aoTaps           ambient-occlusion taps of the ambient term (compile-time)
//   candidates       initial light candidates per pixel and frame (RIS, M of a fresh reservoir)
//   initVis          1: shadow ray for the initial sample before reuse (paper's visibility reuse); 0: only the final ray
//   temporal         1: temporal reuse;  mCap: history length cap in units of `candidates` (M-capping)
//                    (the paper uses 20 without a denoiser; a low cap turns samples over faster, so the frames the
//                    denoiser accumulates are less correlated: measured better against the reference, docs/RESTIR.md)
//   spatialSamples   neighbours merged by the spatial pass (0 = spatial reuse off);  spatialRadius: px at 1080p
//   spatialPasses    spatial reuse iterations (only the last one traces the final visibility ray)
//   bias             'biased' (1/M weights + heuristics) | 'unbiased' (1/Z contribution MIS with visibility rays)
//   shadows          'cone' (lights sampled at their centre, analytic penumbra of the light's angular radius: noise-free
//                    soft shadows) | 'area' (emitters sampled on their surface, binary visibility: exact soft shadows)
//   denoise          1: temporal accumulation + a-trous;  atrous: iterations;  atrousRadius: 1 (3x3) | 2 (5x5)
//   maxHistory       temporal accumulation length cap (frames);  clampK: variance-guided history clamp (0 = off)
//   sigmaL / sigmaN / sigmaZ   luminance, normal and plane-distance edge-stopping
//   plainSamples     shadow rays per pixel of mode 'plain' (independent light samples, no reuse)
//   taa              1: jittered primary rays + the engine's TAA resolve at output resolution;  taaFeedback: history weight
//   refSamples / refCandidates   mode 'reference': shadow rays per pixel and frame, RIS candidates per ray
//   fireflyClamp     largest demodulated illumination one frame may add per channel
export const RESTIR_PRESETS = Object.freeze({
  draft: Object.freeze({
    scale: 0.67, steps: 128, shadowSteps: 24, aoTaps: 3, candidates: 4, initVis: 0, temporal: 1, mCap: 5,
    spatialSamples: 3, spatialRadius: 24, spatialPasses: 1, bias: 'biased', shadows: 'cone',
    denoise: 1, atrous: 5, atrousRadius: 1, maxHistory: 24, clampK: 3, sigmaL: 4, sigmaN: 48, sigmaZ: 1,
    plainSamples: 1, fireflyClamp: 32, taa: 1, taaFeedback: 0.9, refSamples: 4, refCandidates: 16 }),
  high: Object.freeze({
    scale: 1, steps: 200, shadowSteps: 40, aoTaps: 5, candidates: 8, initVis: 1, temporal: 1, mCap: 5,
    spatialSamples: 4, spatialRadius: 28, spatialPasses: 1, bias: 'biased', shadows: 'cone',
    denoise: 1, atrous: 5, atrousRadius: 1, maxHistory: 32, clampK: 3, sigmaL: 4, sigmaN: 64, sigmaZ: 1,
    plainSamples: 2, fireflyClamp: 32, taa: 1, taaFeedback: 0.9, refSamples: 4, refCandidates: 16 }),
  ultra: Object.freeze({
    scale: 1, steps: 400, shadowSteps: 64, aoTaps: 5, candidates: 16, initVis: 1, temporal: 1, mCap: 10,
    spatialSamples: 5, spatialRadius: 30, spatialPasses: 2, bias: 'unbiased', shadows: 'area',
    denoise: 1, atrous: 5, atrousRadius: 2, maxHistory: 48, clampK: 3, sigmaL: 4, sigmaN: 64, sigmaZ: 1,
    plainSamples: 4, fireflyClamp: 64, taa: 1, taaFeedback: 0.9, refSamples: 4, refCandidates: 16 }),
});
export const RESTIR_QUALITIES = Object.keys(RESTIR_PRESETS);
export const RESTIR_MODES = Object.freeze(['restir', 'plain', 'reference']);

export function normalizeRestirQuality(q) {
  q = String(q ?? '').toLowerCase();
  if (q === 'low') return 'draft';
  return Object.prototype.hasOwnProperty.call(RESTIR_PRESETS, q) ? q : 'high';
}

// Effective settings: preset <- scene.restir <- opts <- run-time overrides (later wins; unknown keys are ignored).
export function resolveRestirSettings(quality, ...layers) {
  const out = { ...RESTIR_PRESETS[normalizeRestirQuality(quality)] };
  for (const l of layers) for (const k of Object.keys(out)) if (l && l[k] != null) out[k] = l[k];
  out.scale = Math.min(1, Math.max(0.25, +out.scale || 1));
  out.candidates = Math.max(1, Math.min(64, Math.round(out.candidates)));
  out.spatialSamples = Math.max(0, Math.min(8, Math.round(out.spatialSamples)));
  out.spatialPasses = Math.max(1, Math.min(3, Math.round(out.spatialPasses)));
  out.atrous = Math.max(0, Math.min(6, Math.round(out.atrous)));
  out.atrousRadius = out.atrousRadius >= 2 ? 2 : 1;
  out.plainSamples = Math.max(1, Math.min(16, Math.round(out.plainSamples)));
  out.refSamples = Math.max(1, Math.min(32, Math.round(out.refSamples)));
  out.refCandidates = Math.max(1, Math.min(64, Math.round(out.refCandidates)));
  out.aoTaps = out.aoTaps >= 5 ? 5 : 3;
  out.bias = out.bias === 'unbiased' ? 'unbiased' : 'biased';
  out.shadows = out.shadows === 'area' ? 'area' : 'cone';
  return out;
}
