// Deformation channels (engine/motion). Additive layers on a locomotion path frame
// (loco.js): each layer reads arc length and adds a bend, a radius change or a surface
// signal. Layers are summed; none of them replaces the path. The breathing channel is a
// blendable layer driven by an exertion signal (the sim maps exertion to rate and depth).
// Weight, rate and depth are its inputs. Rate is breaths per minute; depth is a fraction of the
// local radius (typically 0..0.1). `breaths` is the integrated phase (breaths since t = 0), so a
// changing rate does not pop. A constant rate is breaths = rate/60 * time (df_br_clock).
//
// What the breath does, tail -> head (lag 0.30 breaths):
//   swell of the radius, plates part (gap stretch), needles flex a little later, rim and maw pulse.
// Bound volumes are padded by df_br_pad01 * radius (the largest growth, not the instantaneous one).

export const DF_BR_LAG = 0.30;
export const DF_BR_PLATE = 3.0;

export function fract(x) { return x - Math.floor(x); }

/** 0 exhaled .. 1 full inhale. Seamless. Quick inhale, slow exhale. */
export function breathShape(c) {
  const ph = Math.PI * 2 * fract(c);
  return 0.5 - 0.5 * Math.cos(ph + 0.35 * (1 - Math.cos(ph)));
}

/** Breath count at a constant rate (breaths/min) — an idle breath. */
export function breathClock(time, rate) { return (rate / 60) * time; }

/**
 * Relative swell (fraction of local radius) at arc01 (0 tail, 1 head).
 * tailFade is 0 where the body should not breathe (a buried foot) and 1 on the body.
 */
export function breathSwell01(arc01, tailFade, breaths, weight, depth) {
  return weight * depth * tailFade * breathShape(breaths - DF_BR_LAG * arc01);
}
/** Plate-gap stretch. 1 = closed, > 1 = seams open on the inhale. */
export function breathPlate(swell01) { return 1 + DF_BR_PLATE * swell01; }
/** Maw radius scale. Peaks just after the head swell. */
export function breathMaw(breaths, weight, depth) {
  return 1 + 0.75 * weight * depth * breathShape(breaths - DF_BR_LAG - 0.05);
}
/** Rim shift as a fraction of radius. */
export function breathRim01(breaths, weight, depth) {
  return weight * depth * breathShape(breaths - DF_BR_LAG);
}
/** Needle tip lift, 0..1. layer01 = 0 at the rim, 1 at the deepest layer (more lag). */
export function breathNeedle01(layer01, breaths, weight, depth) {
  const lag = 0.10 + 0.12 * Math.min(1, Math.max(0, layer01));
  return weight * depth * breathShape(breaths - DF_BR_LAG - lag);
}
/** Bound pad as a fraction of radius: the most the body can grow at this weight and depth. */
export function breathPad01(weight, depth) { return Math.max(0, weight) * Math.max(0, depth); }

// ---------------------------------------------------------------- GLSL (the same formulas)
export const DEFORM_BREATHE_GLSL = /* glsl */ `
// ---------------------------------------------------------------- deformation channel: breathing layer (engine/motion/deform.js)
// Any tube-like body calls these. arc01 is 0 at the tail and 1 at the head.
// breaths is the integrated phase; a constant rate uses df_br_clock(time, rate) = rate/60*time.
#ifndef DF_BREATHE_DONE
#define DF_BREATHE_DONE 1
const float DF_BR_LAG = 0.30;
const float DF_BR_PLATE = 3.0;
float df_br_shape(float c) {
  float ph = 6.28318530718 * fract(c);
  return 0.5 - 0.5 * cos(ph + 0.35 * (1.0 - cos(ph)));
}
float df_br_clock(float time, float rate) { return rate * (1.0 / 60.0) * time; }
float df_br_swell01(float arc01, float tailFade, float breaths, float weight, float depth) {
  return weight * depth * tailFade * df_br_shape(breaths - DF_BR_LAG * arc01);
}
float df_br_plate(float swell01) { return 1.0 + DF_BR_PLATE * swell01; }
float df_br_maw(float breaths, float weight, float depth) {
  return 1.0 + 0.75 * weight * depth * df_br_shape(breaths - DF_BR_LAG - 0.05);
}
float df_br_rim01(float breaths, float weight, float depth) {
  return weight * depth * df_br_shape(breaths - DF_BR_LAG);
}
float df_br_needle01(float layer01, float breaths, float weight, float depth) {
  float lag = 0.10 + 0.12 * clamp(layer01, 0.0, 1.0);
  return weight * depth * df_br_shape(breaths - DF_BR_LAG - lag);
}
float df_br_pad01(float weight, float depth) { return max(weight, 0.0) * max(depth, 0.0); }
#endif
`;

// ---------------------------------------------------------------- other layers (JS, summed onto the path frame)
function smooth(t) { t = Math.min(1, Math.max(0, t)); return t * t * (3 - 2 * t); }

/**
 * Points are { x, y, z, r, arc } tail -> head, already draped on the ground.
 * Layers (all optional, weights in ctx):
 *   breathe: { breaths, weight, depth }           radius swell, tail -> head
 *   wave:    { amp, k, phase }                    lateral (horizontal) sine
 *   peristalsis: { amp, k, phase }                small travelling radius wave
 *   bulge:   { center, width, amp } | { nodes }   travelling bulge (gaussian along arc, or a createBulgeChain)
 *   strike:  { lift, gape, dir:[x,0,z], lunge?, profile?, from? }  rear-up toward the head, then the lunge
 *            profile 'smooth' (default: smoothstep over arc 0.62..0.92) | 'quintic' (from `from`, default 0.22, to the head, flat at the lip)
 * Returns the same array, mutated. Also returns nothing; reads ctx only.
 */
export function applyDeform(points, ctx) {
  const br = ctx.breathe;
  const wave = ctx.wave;
  const peri = ctx.peristalsis;
  const bulge = ctx.bulge;
  const strike = ctx.strike;
  const n = points.length;
  // tangents from neighbours, for the lateral wave
  const tx = new Array(n), tz = new Array(n);
  for (let i = 0; i < n; i++) {
    const a = points[Math.max(0, i - 1)], b = points[Math.min(n - 1, i + 1)];
    let dx = b.x - a.x, dz = b.z - a.z;
    const l = Math.hypot(dx, dz) || 1;
    tx[i] = dx / l; tz[i] = dz / l;
  }
  for (let i = 0; i < n; i++) {
    const p = points[i];
    const arc = p.arc;
    const fade = smooth(Math.min(1, Math.max(0, (arc - 0.03) / 0.16)));
    if (br && br.weight > 0 && br.depth > 0) {
      p.r *= 1 + breathSwell01(arc, fade, br.breaths, br.weight, br.depth);
    }
    if (peri && peri.amp) {
      p.r += peri.amp * Math.sin(arc * (peri.k || 14) - (peri.phase || 0));
    }
    if (bulge && bulge.nodes && bulge.nodes.length) {
      // spring chain (createBulgeChain): radius offset in metres, tail -> head. Not also the gaussian.
      const nodes = bulge.nodes;
      const nn = nodes.length;
      if (nn === 1) p.r += nodes[0];
      else {
        const x = Math.min(1, Math.max(0, arc)) * (nn - 1);
        const i0 = Math.min(nn - 2, Math.floor(x));
        const u = x - i0;
        p.r += nodes[i0] * (1 - u) + nodes[i0 + 1] * u;
      }
    } else if (bulge && bulge.amp > 0) {
      const x = (arc - bulge.center) / Math.max(bulge.width || 0.12, 1e-3);
      p.r += bulge.amp * Math.exp(-x * x);
    }
    if (wave && wave.amp) {
      const s = Math.sin(arc * (wave.k || 9) + (wave.phase || 0));
      // horizontal normal to the tangent (no vertical sliding)
      p.x += -tz[i] * wave.amp * s;
      p.z += tx[i] * wave.amp * s;
    }
    if (strike && strike.lift) {
      let k;
      if (strike.profile === 'quintic') {
        // Quintic from strike.from (default 0.22) to the head, flat at the lip, so a collar near the head is not creased.
        const a0 = strike.from != null ? strike.from : 0.22;
        const u = Math.min(1, Math.max(0, (arc - a0) / (1 - a0)));
        k = u * u * u * (u * (u * 6 - 15) + 10);
      } else {
        k = smooth(Math.min(1, Math.max(0, (arc - 0.62) / 0.3)));
      }
      p.y += strike.lift * k;
      if (strike.dir) {
        const fwd = strike.lunge != null ? strike.lunge : 0.08;
        p.x += strike.dir[0] * strike.lift * fwd * k;
        p.z += strike.dir[2] * strike.lift * fwd * k;
      }
    }
  }
  return points;
}

/** Spring-damper chain along the spine. A travelling bulge (ingest): nodes chase a moving target and overshoot. */
export function createBulgeChain(n = 12) {
  const amp = new Array(n).fill(0);
  const vel = new Array(n).fill(0);
  const w = Math.PI * 2 * 1.6;
  const k = w * w, c = 2 * 0.28 * w, kc = 0.45 * k;
  return {
    /** Step the chain toward a gaussian target centred at `center` (arc 0..1). */
    step(center, width, targetAmp, dt) {
      const T = new Array(n);
      for (let i = 0; i < n; i++) {
        const arc = n === 1 ? center : i / (n - 1);
        const x = (arc - center) / Math.max(width, 1e-3);
        T[i] = targetAmp * Math.exp(-x * x);
      }
      for (let i = 0; i < n; i++) {
        const l = i > 0 ? amp[i - 1] : amp[i];
        const r = i + 1 < n ? amp[i + 1] : amp[i];
        const f = k * (T[i] - amp[i]) - c * vel[i] + kc * (l + r - 2 * amp[i]);
        vel[i] += f * dt;
        amp[i] += vel[i] * dt;
      }
    },
    /** Radius offset (metres) at arc01, linear across the nodes. */
    at(arc01) {
      if (n === 1) return amp[0];
      const x = Math.min(1, Math.max(0, arc01)) * (n - 1);
      const i = Math.min(n - 2, Math.floor(x));
      const u = x - i;
      return amp[i] * (1 - u) + amp[i + 1] * u;
    },
    snapshot() { return { amp: amp.slice(), vel: vel.slice() }; },
    restore(s) { for (let i = 0; i < n; i++) { amp[i] = s.amp[i]; vel[i] = s.vel[i]; } },
    reset() { amp.fill(0); vel.fill(0); },
  };
}
