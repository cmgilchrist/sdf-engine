// New code (not part of the port): Copyright (c) 2026 Colin M. Gilchrist, MIT (see /LICENSE).
// It extends earthtojake's ported sandworm (sandworm.implicit.js, MIT, see ./NOTICE) without changing the port.
// SANDWORM — BREATHING idle animation (optional).
//
// breathe = 0: off. Every hook in sandworm.implicit.js sits behind an explicit `breathe > 0.0` branch, so the
// verified port's field / colour / material are bit-for-bit unchanged.
// breathe = 1: a slow breath driven by iTime (the engine's timeline time; deterministic in t for shots / video):
//   * body swell: the straight worm's radius (profileR) grows by up to breatheDepth * bodyR, a wave that starts at
//     the tail (low z, just above the sand) and reaches the head ~0.3 breath later. Quick inhale (~40 % of the
//     cycle), slower exhale. Faded out toward the sand line so the foot does not pump against the plinth.
//   * hide: hideParts() reads the hide in the un-swollen frame (radial scale), so the relief and paint ride on the
//     skin instead of swimming through it, and the plates keep their size while the seams between them open
//     (the swallow's gSwG mechanism): the plates part on the inhale and close on the exhale.
//   * rim + maw: the rim torus rides out with the head's swell; the maw opening (mawR, throatR: all funnel /
//     needle geometry scales with it, so needle counts never change) pulses by 0.75 * breatheDepth, a little later.
//   * needles: tips lift toward the mouth and settle back, lagging the maw; the deepest layers lag the most.
// Cost: a handful of sin/cos per eval (globals once per map(), br_swell twice per hide eval).
// Lipschitz: the swell's slope along z is <= ~0.1 mm/mm at depth 0.1 (ease-in over 36 s mm + the travelling
// wave), the domain scale's Jacobian stays < 1.1; both well inside the hide field's 0.25 scale.

export const BREATHE_RATE_DEFAULT = 10;          // breaths per minute
export const BREATHE_LOOP_BREATHS = 2;           // the animation loop: 2 breaths at the default rate = 12 s
export const BREATHE_LOOP_SECONDS = (BREATHE_LOOP_BREATHS * 60) / BREATHE_RATE_DEFAULT;
// largest change of the worm's geometry (mm in his frame) over every slider: breatheDepth max 0.1 x bodyR (49 s)
// at height 200 (s = 200/180); the maw pulse (0.075 x mawR <= 3.9 mm) and needle lift (3 s = 3.3 mm) are smaller. Pad worm bounding volumes by this (metres: / 1000). GLSL: breatheSwellMax().
export const BREATHE_SWELL_MAX_MM = 0.1 * 49 * (200 / 180);   // 5.444 mm
export const BREATHE_SWELL_MAX_M = BREATHE_SWELL_MAX_MM / 1000;

export const breatheParams = {
  breathe: { type: 'number', label: 'Breathe (0 off, 1 on)', min: 0, max: 1, step: 1, default: 0 },
  breatheRate: { type: 'number', label: 'Breath rate (per min)', min: 4, max: 20, step: 0.5, default: BREATHE_RATE_DEFAULT },
  breatheDepth: { type: 'number', label: 'Breath depth', min: 0, max: 0.1, step: 0.005, default: 0.04 },
};

export const breatheAnimation = {
  label: `Breathe (idle, ${BREATHE_LOOP_BREATHS} breaths)`, duration: BREATHE_LOOP_SECONDS, loop: true,
  update({ set }) { set('breathe', 1); },        // the breath itself runs on iTime (seamless at the default rate)
};

// ---------------------------------------------------------------- GLSL
// globals: declared after SWALLOW_GLOBALS (before sw_globals, which calls br_globals())
export const BREATHE_DECL = /* glsl */ `
#ifndef ENGINE_QUALITY
// stand-alone compile (the verification harness declares only his sliders): breathing is off
const float breathe = 0.0, breatheRate = ${BREATHE_RATE_DEFAULT.toFixed(1)}, breatheDepth = 0.04;
#endif
float gBrT;                             // breathing: breath clock (breaths since t = 0)
float gBrAmp;                           // breathing: full body swell, mm (0 for the long worm)
float gBrLip;                           // breathing: radial shift of the rim torus, mm
float gBrFlex0, gBrFlex1;               // breathing: needle tip lift, rim layer / deepest layer, mm
float gBrPad = 0.0;                     // breathing: bound padding, mm (set by br_globals)
// bound padding (mm, his frame): exactly 0.0 when breathe == 0; otherwise >= body swell (br_swell), rim shift
// (gBrLip; the rim's outer edge is headR + 8.3 s + gBrLip, the lipT change cancels), maw / funnel / throat radius
// change and the needle tip lift (gBrFlex * tc^2 <= gBrFlex)
#define SW_BREATHE_PAD (breathe > 0.0 ? gBrPad : 0.0)
`;

export const BREATHE_GLSL = /* glsl */ `
// ================================================================ BREATHING (breathe > 0 only; see breathe.js)
// The formulas are the deformation-channel layer (engine/motion/deform.js, df_br_*). Weight is the Breathe toggle
// (0 or 1). Rate and depth are the sliders. gLong still kills the body swell, as before.
// body swell at straight-worm height z, mm. arc is unclamped so the phase matches the old z/wormLen term.
float br_swell(float z) {
  float arc01 = z / max(wormLen, 1e-3);
  float fade = easeBand(4.0 * s, 40.0 * s, z);
  float w = gLong ? 0.0 : breathe;
  return bodyR * df_br_swell01(arc01, fade, df_br_clock(iTime, breatheRate), w, breatheDepth);
}
// hide frame: the point moved back onto the un-swollen skin (radial scale) -> relief and paint ride on the skin;
// returns the plate-gap stretch (> 1 on the inhale) for hideParts' gSwG mechanism
float br_skin(inout vec3 q) {
  float sw = br_swell(q.z);
  q.xy *= bodyR / (bodyR + sw);
  return df_br_plate(sw / max(bodyR, 1e-3));
}
void br_globals() {                     // after mawR / throatR are set
  float w = gLong ? 0.0 : breathe;
  float breaths = df_br_clock(iTime, breatheRate);
  gBrT = breaths;
  gBrAmp = df_br_pad01(w, breatheDepth) * bodyR;
  gBrLip = bodyR * df_br_rim01(breaths, w, breatheDepth);
  float mk = df_br_maw(breaths, w, breatheDepth);
  mawR *= mk;                           // funnel, needles, mouth and rim all follow (counts use funnelR / mawR)
  throatR *= mk;
  gBrFlex0 = 30.0 * s * df_br_needle01(0.0, breaths, w, breatheDepth);
  gBrFlex1 = 30.0 * s * df_br_needle01(1.0, breaths, w, breatheDepth);
  float a = 30.0 * s * df_br_pad01(w, breatheDepth);
  gBrPad = max(gBrAmp, max(0.75 * breatheDepth * w * mawR, a));   // mawR here already includes the pulse
}
// largest outward growth of the worm (mm, his frame) at the current params: pad worm bounds by this
float breatheSwellMax() { return SW_BREATHE_PAD; }
`;
