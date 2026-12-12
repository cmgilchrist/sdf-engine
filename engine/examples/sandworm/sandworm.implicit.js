// SANDWORM — earthtojake's "Desert sandworm monolith", ported from GSL to GLSL ES 3.00.
// Ported parts (MIT, Copyright (c) 2026 Thompson Labs LLC / earthtojake; see ./NOTICE): the sculpture's field,
// palette and build stages, section by section from sandworm.gsl. New parts (MIT, Copyright (c) 2026 Colin M.
// Gilchrist): the hooks for breathe.js, swallow.js, longworm.js and perf.js, all behind params that default to off.
//
// Source: github.com/earthtojake/text-to-cad, models/sandworm/sandworm.gsl (MIT, Copyright (c) 2026
// Thompson Labs LLC; see ./NOTICE). This is a faithful port: his function names, constants, loops and
// build-stage timings, section by section, verified numerically against the GLSL his own toolchain emits
// (`gsl eval op:shader target:glsl-es300`; see its verification harness).
//
// Coordinates. His world is Z-up millimetres (@scene(420, 20), viewer on -Y); ours is Y-up metres.
//   his  = vec3(p.x, -p.z, p.y) * 1000.0      (ours -> his, inside map())
//   ours = vec3(h.x,  h.z, -h.y) / 1000.0     (his -> ours)
// so his "front" (-Y) is our +Z, and map() returns his distance / 1000.
//
// GSL -> GLSL notes. GSL `round` is round-half-even (roundEven); `square(x)` is x*x; `reduce`/`map` over
// list(n) are bounded for-loops; a `remap(shape, q)` is the shape's field evaluated at q;
// `transform.rotateY(f, a)` evaluates f at the point rotated by -a; `domain.rotateAxis` is Rodrigues;
// unionRound / intersectRound / differenceRound / the n-ary unionRound are his library's exact formulas
// (builtin_* in the compiled reference); `sculpture.box` crops with builtin_cropToBox.
//
// lod (0..1): 0 = the exact reference field. 1 = the same surface, cheaper: lower bounds stand in for
// parts whose surface is provably far (>= every downstream blend radius away), and sub-pixel hide detail
// (fine crazing, grit) drops out by pixel footprint and in the shadow / AO passes.
import { PALETTE } from './palette.js';
// optional elastic swallow (swallow > 0): GLSL hooks are all behind `swallow > 0.0`
import { SWALLOW_GLOBALS, SWALLOW_GLSL, swallowParams, swallowUniforms, swallowAnimation, swallowOnFrame } from './swallow.js';
// optional long worm with a tail + desert surfacing (wormLength / surfacing > 0): hooks behind gLong
import { SDFKIT_GLSL } from '../../core/index.js';
import { LONG_GLSL_DECL, LONG_GLSL, LONG_PARAMS, LONG_UNIFORMS, LONG_ANIMATIONS, onFrameLong } from './longworm.js';
// optional breathing idle (breathe > 0): hooks behind `breathe > 0.0` in profileR, hideParts, needleLayer, the rim
// the formulas are the shared deformation-channel layer (engine/motion/deform.js); breathe.js is the sandworm wrapper
import { DEFORM_BREATHE_GLSL } from '../../motion/index.js';
import { BREATHE_DECL, BREATHE_GLSL, breatheParams, breatheAnimation } from './breathe.js';
// model performance: bounds, needle-layer culling, footprint fades, shadow / AO proxy (lod > 0.5 only)
import { PERF_GLSL_FADE, PERF_GLSL_EARLY, PERF_GLSL_LATE } from './perf.js';
// the plinth + hoodoos baked into a 3D distance texture (bake.js, baked/base.r16f.bin): lod > 0.9, build >= 5.6
import { BAKE_GLSL, BAKE_TEXTURES } from './bake.js';

export const PALETTES = ['Original', 'Arrakis tan', 'Ochre dusk', 'Pale clay'];

// ---------------------------------------------------------------- palettes (sRGB, as his paint() authors them)
// His colours are sRGB values (his viewer decodes gsl_colorField with the exact sRGB EOTF before shading),
// so the alternates are sRGB too and go through the same paint() mixes, then one decode in material().
const srgb = (name) => { const n = parseInt(PALETTE[name].hex.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255); };
const PAL_SETS = [
  // 0 Original: his constants, verbatim
  { sandstone: [0.78, 0.61, 0.41], paleSpine: [0.92, 0.81, 0.63], throatDark: [0.12, 0.07, 0.04], duneSand: [0.85, 0.70, 0.50],
    rock: [0.70, 0.52, 0.34], strata: [0.80, 0.64, 0.45] },
  // 1 Arrakis tan: reference worm tan over classic tan dune sand, ochre rock
  { sandstone: srgb('WORM_TAN'), paleSpine: srgb('TOOTH_BONE'), throatDark: srgb('THROAT_DARK'), duneSand: srgb('DESERT_SAND'),
    rock: srgb('DESERT_OCHRE'), strata: srgb('DESERT_SAND_LIGHT') },
  // 2 Ochre dusk: weathered ochre crust, iron-rich erg sand, shadowed rock
  { sandstone: srgb('DESERT_OCHRE'), paleSpine: srgb('WORM_BEIGE'), throatDark: srgb('DARK_UMBER'), duneSand: srgb('DESERT_SAND_RED'),
    rock: srgb('DUNE_SHADOW'), strata: srgb('DESERT_SAND_RED') },
  // 3 Pale clay: bleached khaki hide, cream needles, pale sand
  { sandstone: srgb('KHAKI'), paleSpine: srgb('MACHINE_CREAM'), throatDark: srgb('MUD_BROWN'), duneSand: srgb('DESERT_SAND_LIGHT'),
    rock: srgb('PALE_TAN'), strata: srgb('HANGAR_WALL') },
];
const v3 = (c) => `vec3(${c.map((x) => (Math.round(x * 1e6) / 1e6).toFixed(6)).join(', ')})`;
const PAL_GLSL = ['sandstone', 'paleSpine', 'throatDark', 'duneSand', 'rock', 'strata'].map((k) =>
  `const vec3 SW_PAL_${k}[4] = vec3[4](${PAL_SETS.map((p) => v3(p[k])).join(', ')});`).join('\n');

const GLSL = /* glsl */ `
// ================================================================ palette
${PAL_GLSL}
vec3 sandstone, paleSpine, throatDark, duneSand, rockBase, strataBase;
void sw_palette() {
  int i = int(clamp(floor(palette + 0.5), 0.0, 3.0));
  sandstone = SW_PAL_sandstone[i]; paleSpine = SW_PAL_paleSpine[i]; throatDark = SW_PAL_throatDark[i];
  duneSand = SW_PAL_duneSand[i]; rockBase = SW_PAL_rock[i]; strataBase = SW_PAL_strata[i];
}

const float tau = 6.28318530718;
const float pi = 3.14159265359;

// shared SDF kit (included once for the whole model; kit_* names only)
${SDFKIT_GLSL}

// ---------------------------------------------------------------- his library builtins (exact formulas)
float intersectRound(float a, float b, float r) {
  float i1 = max(a + r, 0.0), i2 = max(b + r, 0.0);
  return min(-r, max(a, b)) + length(vec2(i1, i2));
}
float unionRound(float a, float b, float r) { return -intersectRound(-a, -b, r); }
float differenceRound(float target, float tool, float r) { return intersectRound(target, -tool, r); }
float intersectRound3(float a, float b, float c, float r) {
  float i1 = max(a + r, 0.0), i2 = max(b + r, 0.0), i3 = max(c + r, 0.0);
  return min(-r, max(max(a, b), c)) + length(vec3(i1, i2, i3));
}
// n-ary unionRound over the ten hoodoos: -(intersectRound of the negated fields)
float unionRound10(float f[10], float r) {
  float mx = -1e30, sum = 0.0;
  for (int i = ENGINE_ZERO; i < 10; i++) { float g = -f[i]; mx = max(mx, g); float a = max(g + r, 0.0); sum += a * a; }
  return -(min(mx, 1e-30 - r) + sqrt(max(sum, 1e-30)));
}
float cropToBox(vec3 p, float shape, vec3 lo, vec3 hi) {
  vec3 lowCorner = min(lo, hi) - vec3(0.01), highCorner = max(lo, hi) + vec3(0.01);
  vec3 d = abs(p - (lowCorner + highCorner) * 0.5) - (highCorner - lowCorner) * 0.5;
  float outside = length(max(d, vec3(0.0)));
  float inside = min(max(d.x, max(d.y, d.z)), 0.0);
  float capped = max(shape, outside + inside);
  if (capped <= max(shape, 0.0)) return shape;
  return (shape >= 0.0 ? 1.0 : -1.0) * max(abs(shape), capped);
}
vec3 domain_rotateAxis(vec3 v, vec3 axisOrigin, vec3 axis, float angle) {
  vec3 rel = v - axisOrigin;
  float ca = cos(angle), sa = sin(angle);
  return axisOrigin + rel * ca + cross(axis, rel) * sa + axis * dot(axis, rel) * (1.0 - ca);
}
float square(float x) { return x * x; }

float easeBand(float a, float b, float x) {
  float t = clamp((x - a) / (b - a), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

// ---------------------------------------------------------------- build-up
// build runs 0 -> 6; each unit adds one layer of the design and every in-between value is a whole shape.
//   0-2.6 base shapes pop in (plinth, body, hoodoos one by one, the rim; the maw opens like an iris);
//   2.6-4.1 hide: rings, plates, cracks, grain; 4.1-5.6 hoodoo weathering and sand ripples; 5.6-6 hold.
// A pop: 0 -> 1 with a slight overshoot, over [a, b] of build.
float popK(float x, float a, float b) {
  float u = clamp((x - a) / (b - a), 0.0, 1.0) - 1.0;
  return max(1.0 + 2.2 * u * u * u + 1.2 * u * u, 0.0001);
}
// bound for a popping part: a sphere that scales with it, pushed away before the pop starts
float popBound(vec3 p, vec3 c, float k, float r) {
  return length(p - c) - k * r + 10.0 * (1.0 - clamp(k / 0.003, 0.0, 1.0));
}

float kPlinth, kBody, kRim, mawX, sMaw, sRise, sBody, sNeedle;
float hRings, hPlate, hCrack, hGrain, sGround, sPaint;
float s, bodyR, headR, bendR, tiltFinal, tiltRad, z0, headLen, wormLen, mawR, throatR, mawDepth;
vec3 wormBase;
const float groundZ = 6.0;              // the flat sand top of the plinth
bool  gLod;                             // lod > 0.5: footprint / bound skipping allowed
float gFoot;                            // pixel footprint at the point being evaluated, mm
${SWALLOW_GLOBALS}
${LONG_GLSL_DECL}
${BREATHE_DECL}
${DEFORM_BREATHE_GLSL}
${BREATHE_GLSL}

void sw_globals() {
  kPlinth = popK(build, 0.0, 0.9);
  kBody = popK(build, 0.4, 1.7);
  kRim = popK(build, 1.1, 2.1);
  // the maw opens while the rim is still swelling: quick at first, easing out as the hide starts
  mawX = clamp((build - 1.3) / 1.2, 0.0, 1.0);
  sMaw = 1.0 - (1.0 - mawX) * (1.0 - mawX) * (1.0 - mawX);
  sRise = 1.0;                          // the rise and the bend are whole from the start
  sBody = 1.0;
  // the needles are whole inside the head before the maw opens
  sNeedle = easeBand(1.0, 1.3, build);
  // detail: hide rings > plates > cracks > grain, then hoodoo weathering and sand ripples
  hRings = easeBand(2.6, 3.275, build);
  hPlate = easeBand(2.975, 3.65, build);
  hCrack = easeBand(3.275, 3.875, build);
  hGrain = easeBand(3.575, 4.1, build);
  sGround = easeBand(4.1, 5.6, build);
  sPaint = easeBand(2.6, 5.6, build);

  s = height / 180.0;                   // everything scales with height
  bodyR = 49.0 * s;
  headR = bodyR + (55.0 * s - bodyR) * sBody;   // the head swells as the neck bends
  bendR = 94.0 * s;
  tiltFinal = radians(headTilt);
  tiltRad = tiltFinal * sBody;          // the bend, built up from a straight column
  z0 = 33.0 * s;                        // where the neck starts to bend
  headLen = 14.0 * s;                   // straight run after the bend
  wormLen = z0 + bendR * tiltFinal + headLen;   // same length straight or bent
  wormBase = vec3(0.0, 26.0 * s, -4.0 - (1.0 - sRise) * (wormLen + 40.0));   // rises out of the sand
  mawR = headR * mawOpen;
  throatR = 6.0 * s;
  mawDepth = 64.0 * s;
  gLod = lod > 0.5;
  gFoot = max(gRayT, 0.0) * gPixel * 1000.0;
  swF_globals();                        // long worm (longworm.js): gLong = false unless wormLength / surfacing > 0
  if (breathe > 0.0) br_globals();      // breathing (breathe.js): breath clock, rim / maw pulse, needle flex
}

// ---------------------------------------------------------------- noise
// One cosine wavefield, roughly -1..1 (|wf| <= 2.5), with features \`size\` mm across.
float wf(vec3 q, float size) {
  float k = tau / size;
  float w1 = cos(k * dot(q, vec3(0.802, 0.267, 0.535)) + 0.3);
  float w2 = cos(k * dot(q, vec3(-0.282, 0.845, 0.454)) + 1.9);
  float w3 = cos(k * dot(q, vec3(0.371, -0.557, 0.743)) + 4.1);
  float w4 = cos(k * dot(q, vec3(-0.640, -0.320, 0.698)) + 2.6);
  float w5 = cos(k * dot(q, vec3(0.913, -0.365, -0.183)) + 5.3);
  float w6 = cos(k * dot(q, vec3(0.124, 0.620, -0.775)) + 0.9);
  return (w1 + w2 + w3 + w4 + w5 + w6) / 2.4;
}
// Three octaves, each turned to a new axis order so the waves never align.
float fbmW(vec3 q, float size) {
  return (wf(q, size) + 0.5 * wf(vec3(q.y, q.z, q.x) * 2.03 + vec3(17, 3, 9), size) + 0.25 * wf(vec3(q.z, q.x, q.y) * 4.1 + vec3(5, 11, 2), size)) / 1.75;
}
// The point moved by up to about \`amount\` mm of smooth noise \`size\` across. (unused by the model)
vec3 warped(vec3 q, float size, float amount) {
  return q + amount * vec3(wf(q + vec3(31, 0, 0), size), wf(q + vec3(0, 47, 0), size), wf(q + vec3(0, 0, 23), size));
}
// A cheap per-cell random number in [0, 1).
float hash1(float a, float b) {
  return fract(sin(a * 12.9898 + b * 78.233) * 43758.5453);
}

// ---------------------------------------------------------------- bend
// World point (in the worm's base frame) -> straight-worm coordinates:
// x across, y toward the outside of the bend, z along the spine.
vec3 unbend(vec3 q) {
  vec2 c = vec2(q.y + bendR, q.z - z0);
  float theta = atan(c.y, c.x);
  vec2 tangent = vec2(-sin(tiltRad), cos(tiltRad));
  vec2 normal = vec2(cos(tiltRad), sin(tiltRad));
  vec2 endPt = vec2(bendR * cos(tiltRad), bendR * sin(tiltRad));
  vec2 rel = c - endPt;
  float along = dot(rel, tangent);
  vec3 arcQ = vec3(q.x, length(c) - bendR, z0 + bendR * theta);
  vec3 headQ = vec3(q.x, dot(rel, normal), z0 + bendR * tiltRad + along);
  vec3 bent = q.z < z0 ? q : (along > 0.0 ? headQ : arcQ);
  // a gentle sideways S in the rising body
  float sway = 6.0 * s * sin(pi * clamp(bent.z / z0, 0.0, 1.3));
  return vec3(bent.x - sway, bent.y, bent.z);
}
// Radius of the straight worm along its spine, swelling to the head.
float profileR(float z) {
  if (gLong) return swF_profileR(z);    // long worm: long body + tapered tail (longworm.js)
  float t = easeBand(wormLen - 66.0 * s, wormLen - 12.0 * s, z);
  float foot = 5.0 * s * exp(-z / (16.0 * s));
  if (breathe > 0.0) return bodyR + (headR - bodyR) * t + foot + br_swell(z);   // breathing swell (breathe.js)
  return bodyR + (headR - bodyR) * t + foot;
}
// Radius of the maw's funnel wall at height z (straight coordinates).
float funnelR(float z) {
  float t = clamp((z - (wormLen - mawDepth)) / mawDepth, 0.0, 1.0);
  return throatR + (mawR - throatR) * pow(t, 0.62);
}

// ---------------------------------------------------------------- hide
// Ring phase along the spine: whole numbers fall on the creases between segment rings.
float ringPhase(vec3 q) {
  float ang = atan(q.y, q.x);
  // the warp's slope along z stays under 1, so the creases never close into loops
  float warpZ = q.z + 2.9 * s * wf(q, 34.0 * s) + 3.0 * s * sin(ang + 0.6);
  if (gLong) return swF_ringPhase(wormLen - warpZ);   // long worm: rings close up toward the tail
  return (wormLen - warpZ) / (11.5 * s);
}
// Shingle profile across one ring, 0..1: low where it tucks under the ring above, a proud lower lip,
// then the crease.
float shingle(float f) {
  return (1.0 - pow(1.0 - f, 1.6)) * (1.0 - pow(f, 7.0));
}

// A 2D Voronoi network on a lattice that wraps every n.x cells across and n.y cells down: the distance
// to the nearest cell wall (cell units), that cell's wrapped id, and the point's offset from its seed.
// Nine cells to find the nearest seed, nine more for the walls round it.
vec2 cellSeed(vec2 c, vec2 n, float seed) {
  vec2 cw = c - n * floor(c / n);
  return c + 0.5 + 0.8 * (vec2(hash1(cw.x, cw.y + seed), hash1(cw.x + 17.0, cw.y + 3.0 * seed)) - 0.5);
}
struct Vor2 { float wall; vec2 id; vec2 off; };
Vor2 vor2(vec2 q, vec2 n, float seed) {
  vec2 cellBase = floor(q);
  vec3 nearest = vec3(50.0, 0.0, 0.0);              // reduce([50, 0, 0], ..., list(9))
  for (int i = ENGINE_ZERO; i < 9; i++) {
    vec2 vc = cellBase + vec2(float(i % 3) - 1.0, floor(float(i) / 3.0) - 1.0);
    vec2 vf = cellSeed(vc, n, seed);
    float dist2 = dot(vf - q, vf - q);
    float take = dist2 < nearest.x ? 1.0 : 0.0;
    nearest = nearest + take * (vec3(dist2, vc.x, vc.y) - nearest);
  }
  vec2 c1 = nearest.yz;
  vec2 f1 = cellSeed(c1, n, seed);
  float wallDist = 50.0;                            // reduce(50, ..., list(9))
  for (int i = ENGINE_ZERO; i < 9; i++) {
    vec2 vg = cellSeed(c1 + vec2(float(i % 3) - 1.0, floor(float(i) / 3.0) - 1.0), n, seed);
    float dd = dot(vg - f1, vg - f1);
    float wd = dot(0.5 * (vg + f1) - q, (vg - f1) / sqrt(max(dd, 1e-6)));
    wallDist = dd > 1e-4 ? min(wallDist, wd) : wallDist;
  }
  return Vor2(wallDist, c1 - n * floor(c1 / n), q - f1);
}

${PERF_GLSL_FADE}
// The hide, in three orders of detail:
//   1. segment rings, each shingled, broken round the body into flat plates;
//   2. cracks: sharp splits between the plates, and patches of fine crazing;
//   3. grain: wind streaks and grit, a fraction of a millimetre.
// Returns the outward relief (mm) and a crack mask (1 in a crack) for the paint, and the ring phase.
struct HideParts { float detail; float crackMask; float f; float ringN; };
// geom: called for the surface (lod may drop sub-pixel crazing / grit); false: for the paint (always whole)
HideParts hideParts(vec3 q, bool geom) {
  float brG = 1.0;
  if (breathe > 0.0) brG = br_skin(q);  // breathing (breathe.js): hide on the un-swollen skin; plate-gap stretch
  float phase;
  if (gLodE && q == gMidQ) phase = gMidPhase;   // lod: the mid bound's, at this point (perf.js)
  else phase = ringPhase(q);
  float ringN = floor(phase);
  float f = fract(phase);
  // 1. plates: each ring split at a few wandering seams, every plate a flat facet raised and tilted
  float ang = atan(q.y, q.x);
  const float nAround = 13.0;
  float u = ang / tau * nAround + 7.0 * hash1(ringN, 9.0) + 0.22 * sin(3.0 * ang + 1.7 * ringN) + 0.2 * wf(q + vec3(4, 4, 4), 20.0 * s);
  float plateK = floor(u);
  float kw = plateK - nAround * floor(plateK / nAround);
  float fu = fract(u);
  float plateW = tau * profileR(q.z) / nAround;
  // Swallow: the body swells (q is the un-stretched hide, scaled back out by g). Parting the
  // plates by the full g opens gaps that read as torn hide, so only a seam opens and the
  // shingles stay continuous on the bulge. Breathing still parts on the inhale.
  float swG = gSwG;
  if (swallow > 0.0 && swG > 1.0) swG = mix(1.0, swG, 0.12);
  if (breathe > 0.0) swG = max(swG, brG);
  if (swG > 1.0) {
    float cu = (fu - 0.5) * swG;
    gSwGap = clamp((abs(cu) - 0.5) * plateW / (0.8 * s), 0.0, 1.0);
    fu = clamp(cu + 0.5, 0.0, 1.0);
  }
  // ragged seam edges: the bevel wanders and bites into the plate in chips
  float seamD = max(min(fu, 1.0 - fu) * plateW + 0.55 * s * wf(q + vec3(7, 1, 3), 3.2 * s), 0.0);
  float hp = hash1(kw + 3.0, ringN * 7.0 + 1.0);
  float hq = hash1(kw + 11.0, ringN * 5.0 + 2.0);
  float facet = (hp - 0.5) * 2.0 * s + (hq - 0.5) * 0.2 * (fu - 0.5) * plateW;
  // each ring has its own seams, so the plates bevel to nothing at the ring creases too
  float ringEdge = clamp(min(f, 1.0 - f) * 11.5 / 1.8, 0.0, 1.0);
  // weathered faces: each plate eroded unevenly, not a smooth pillow
  float wear = 0.45 * s * wf(q + vec3(1, 5, 9), 5.0 * s);
  float kWear = sw_fade(geom, 1.0, 2.0, false);   // lod: the 2.2 mm erosion fades by footprint
  if (kWear > 0.0) wear += 0.25 * s * wf(q + vec3(6, 2, 4), 2.2 * s) * kWear;
  float plates = (facet + wear) * clamp(seamD / (1.4 * s), 0.0, 1.0) * ringEdge;
  // 2. cracks: a crisp V at each seam, and fine crazing in patches
  float split = 1.6 * s * (1.0 - clamp(seamD / (0.9 * s), 0.0, 1.0)) * ringEdge;
  float crazeOn = easeBand(0.35, 0.75, wf(q + vec3(11, 2, 7), 34.0 * s));
  // the crazing network only matters where it is switched on (exact skip); its 0.24 mm lines are
  // sub-pixel beyond ~0.6 mm footprint and invisible to shadow / AO rays (lod skip)
  float kCraze = sw_fade(geom, 0.4, 0.8, true);
  bool needFine = crazeOn > 0.0 && (!geom || (hCrack > 0.0 && kCraze > 0.0));
  float fw = 50.0;
  if (needFine) {
    float fineN = roundEven(tau * bodyR / (5.5 * s));
    fw = vor2(vec2(ang / tau * fineN, q.z / (5.5 * s)), vec2(fineN, 1000.0), 3.0).wall;
  }
  float craze = 0.35 * s * (1.0 - clamp(fw * 5.5 / 0.24, 0.0, 1.0)) * crazeOn * kCraze;
  // 3. grain (exact skip before the grain stage; lod: grit is 2.4 mm across, streaks 9 mm)
  float streak = 0.0, grit = 0.0;
  if (geom && hGrain > 0.0) {          // (the paint never reads detail)
    float kStreak = sw_fade(geom, 3.0, 6.0, false), kGrit = sw_fade(geom, 0.8, 1.6, true);   // lod: fade by footprint
    if (kStreak > 0.0) streak = 0.42 * s * wf(vec3(q.x * 2.5, q.y * 2.5, q.z * 0.6), 9.0 * s) * kStreak;
    if (kGrit > 0.0) grit = 0.22 * s * wf(q, 2.4 * s) * kGrit;
  }
  float crackMask = max(max(1.0 - clamp(seamD / (0.8 * s), 0.0, 1.0), 0.45 * (1.0 - clamp(fw * 5.5 / 0.35, 0.0, 1.0)) * crazeOn),
                        1.0 - clamp(min(f, 1.0 - f) * 11.5 / 1.2, 0.0, 1.0));
  return HideParts(plates * hPlate - (split + craze) * hCrack + (streak + grit) * hGrain, crackMask * hCrack, f, ringN);
}
// largest |detail| hideParts can return (|wf| <= 2.5), for the lod bounds
float hideDetailMax() { return (4.2 * hPlate + 1.95 * hCrack + 1.6 * hGrain) * s; }

// (his hideRelief() calls hideParts(p) itself; wormBody() also needs it, so it is passed in: same values)
float hideRelief(vec3 p, HideParts hp) {
  float slump, ringAmp;
  if (gLodE && p == gMidP) {             // lod: the mid bound's terms at this point (perf.js), same values
    slump = gMidSlump;
    ringAmp = 4.2 * s * (0.7 + 0.5 * hash1(hp.ringN, 3.0)) * (0.75 + 0.35 * gMidAmpW);
  } else {
  slump = 3.0 * s * fbmW(p, 46.0 * s);
  ringAmp = 4.2 * s * (0.7 + 0.5 * hash1(hp.ringN, 3.0)) * (0.75 + 0.35 * wf(p + vec3(3, 9, 1), 30.0 * s));
  }
  // on the inside of the bend the hide is squeezed together: flatten its relief in step
  float bendOn = easeBand(z0 - 10.0 * s, z0 + 5.0 * s, p.z) * (1.0 - easeBand(z0 + bendR * tiltRad - 5.0 * s, z0 + bendR * tiltRad + 10.0 * s, p.z));
  float squeeze = clamp((bendR + p.y) / bendR, 0.3, 1.0);
  float squeezeK = 1.0 - bendOn * (1.0 - squeeze);
  float rings = ringAmp * shingle(hp.f) * squeezeK;
  if (gLong) return ((slump + rings) * hRings + roughness * squeezeK * hp.detail) * swF_reliefK(p.z);
  return (slump + rings) * hRings + roughness * squeezeK * hp.detail;
}

// ---------------------------------------------------------------- maw spines
// Baleen needles in ordered layers. Each layer lies on a sheet z = g + needleDrop(r): one curve slid down
// the funnel, so the layers stack and never cross. In a layer the needles run straight in from the wall
// toward the throat, evenly spaced round the ring and staggered from the layer above. A point finds its
// needle in each layer from its own angle: no curve solving, no search over neighbours.
float needleDrop(float r) {
  float u = (mawR - r) / mawR;          // 0 at the maw's radius, 1 on the axis
  return -mawR * (0.12 * u + 0.30 * u * u);
}
float needleSlope(float r) {            // d needleDrop / dr
  return 0.12 + 0.60 * (mawR - r) / mawR;
}
${PERF_GLSL_EARLY}
float needleLayer(float i, float aP, float rr, float sheetZ, float slopeK) {
  float zr = wormLen - (0.8 * s + i * 3.7 * s);
  float rw = funnelR(zr) + 1.2 * s;
  float count = roundEven(spineCount * (0.3 + 0.7 * funnelR(zr) / mawR));
  float stp = tau / count;              // his "step" (a GLSL builtin name)
  float phase = i * 0.5 * stp + i * 0.37;
  float g = zr - needleDrop(rw);
  float ca = (aP - phase) / stp;
  float ci = roundEven(ca);
  float cw = ci - count * floor(ci / count);   // the same needle on both sides of the seam
  float h1 = hash1(cw, i * 13.0 + 5.0);
  float h2 = hash1(cw + 37.0, i * 3.0 + 11.0);
  float reach = 0.78 - i * 0.025;
  float tipFull = max(rw * (1.0 - reach * (0.68 + 0.42 * h1)), throatR * 0.9);
  float grow = clamp(sNeedle * 1.5 - i / 13.0 * 0.5, 0.0, 1.0);   // rim layers first
  float tipR = rw - (rw - tipFull) * max(grow, 0.001);
  float tc = clamp((rw - rr) / (rw - tipR), 0.0, 1.0);
  // tips sweep a little round the ring and hook down toward the throat
  float lat = rr * (ca - ci - 0.10 * tc * tc) * stp;
  float hook = (1.2 + 1.4 * h2) * s * tc * tc * tc;
  if (breathe > 0.0) hook -= mix(gBrFlex0, gBrFlex1, i / 13.0) * tc * tc;   // breathing: tips lift and settle
  float perp = (sheetZ - g + hook) * slopeK;
  float baseR = 0.3 * stp * rw * (0.7 + 0.55 * h2);
  float taper = pow(1.0 - tc, 1.35) * (1.0 + 0.3 * easeBand(0.2, 0.0, tc));
  float ends = max(tipR - rr, 0.0) + max(rr - rw - 2.0 * s, 0.0);
  return (length(vec3(perp, lat, ends)) - (0.03 * s + baseR * taper) * grow + (1.0 - grow) * s) * 0.8;
}
float spinesZone(vec3 p) {
  float rr = length(p.xy);
  return max(max(rr - mawR - 3.0 * s, p.z - wormLen - 2.0 * s), wormLen - mawDepth - 10.0 * s - p.z);
}
float spines(vec3 p) {
  float rr = length(p.xy);
  float aP = atan(p.y, p.x);
  float sheetZ = p.z - needleDrop(rr);
  float slopeK = 1.0 / sqrt(1.0 + square(needleSlope(rr)));
  float layers = 1e30;                  // unionSharp(map(needleLayer, list(14)))
  if (gLodE) {
    // lod: the layer nearest the point first, then only layers whose sheet bound can still beat it (same min)
    float best = 1e30, bi = 0.0;
    for (int i = ENGINE_ZERO; i < 14; i++) { float lb = sw_needleLayerLB(float(i), sheetZ, slopeK); if (lb < best) { best = lb; bi = float(i); } }
    // outward from it: bi, bi+1, bi-1, bi+2, ... (one needleLayer() call site: compilers that inline keep one copy)
    for (int k = ENGINE_ZERO; k < 27; k++) {
      float fi = bi + ((k & 1) == 1 ? float((k + 1) >> 1) : -float(k >> 1));
      if (fi < 0.0 || fi > 13.0 || (k > 0 && sw_needleLayerLB(fi, sheetZ, slopeK) >= layers)) continue;
      layers = min(layers, needleLayer(fi, aP, rr, sheetZ, slopeK));
    }
    return max(spinesZone(p), layers);
  }
  for (int i = ENGINE_ZERO; i < 14; i++) layers = min(layers, needleLayer(float(i), aP, rr, sheetZ, slopeK));
  return max(spinesZone(p), layers);
}
${SWALLOW_GLSL}
// ---------------------------------------------------------------- worm
// The hide and its maw cavity, straight. tSkip (lod): a lower bound above tSkip may stand in for the body.
float wormBody(vec3 p, float tSkip) {
  float rr = length(p.xy);
  float rad = profileR(p.z);
  // the rim: a thick torus of fractured stone, split into blocks by its own wrapped Voronoi network;
  // each block a flat facet raised and tilted its own way, bevelled hard to its cracks.
  float lipT = (headR - mawR) * 0.5 + 4.4 * s;
  float lipR = mawR + lipT - 0.5 * s;
  if (breathe > 0.0) lipR += gBrLip;    // breathing: the rim rides out with the head's swell
  float lipZ = wormLen - 6.0 * s;
  float dr = rr - lipR;
  float dz = (p.z - lipZ) * 1.05;
  const float nU = 15.0;
  const float nV = 6.0;
  float cellU = tau * lipR / nU;
  float cellV = tau * lipT / nV;
  if (gLod) {
    // lod: bounds on the relief (|wf| <= 2.5, |seed offset| <= 1.5 cells) -> lower bounds on skin and lip;
    // intersectRound/differenceRound only raise the field and unionRound(a, b, r) = min(a, b) once both >= r
    float dMax = hideDetailMax();
    float reliefMax = (7.5 + 8.19) * s * hRings + roughness * dMax;
    float chunkMax = (3.5 * s + 0.165 * (cellU + cellV)) * hPlate + 2.0 * s * hCrack + 0.35 * dMax + 0.75 * s * hGrain;
    float skinLB = (rr - rad - reliefMax) * 0.25;
    float lipLB = (length(vec2(dr, dz)) - lipT * kRim + (1.0 - kRim) * 6.0 * s - roughness * chunkMax) * 0.2;
    float lb = min(skinLB, lipLB);
    if (lb > max(tSkip, 5.0 * s)) return lb;
    if (gLodE && !gLong && swallow <= 0.0) {
      // mid bound (perf.js): smooth relief exact, plates / cracks / grain bounded; the blends are monotone, so the
      // same blend of lower bounds is a lower bound (mouth / clip only raise the field)
      float lbM = unionRound(intersectRound(sw_hideMidLB(p, rr, rad, dMax), p.z - wormLen + 3.0 * s, 6.0 * s), lipLB, 5.0 * s);
      if (lbM > max(tSkip, SW_MID_T * s)) return lbM;
    }
  }
  HideParts hp = hideParts(p, true);
  float skin = (rr - rad - hideRelief(p, hp)) * 0.25;
  float angM = atan(p.y, p.x);
  float angT = atan(dz, dr);
  float chunks = 0.0;
  if (roughness != 0.0) {               // exact skip: everything below is scaled by roughness
    float blocks = 0.0, crack = 0.0;
    if (hPlate > 0.0 || hCrack > 0.0) {  // exact skip before the plate / crack stages
      Vor2 b = vor2(vec2(angM / tau * nU, angT / tau * nV), vec2(nU, nV), 7.0);
      vec3 bv = vec3(hash1(b.id.x + 5.0, b.id.y + 13.0), hash1(b.id.x + 41.0, b.id.y + 2.0), hash1(b.id.x + 23.0, b.id.y + 31.0));
      float wallD = b.wall * min(cellU, cellV);
      float facet = 3.5 * s * bv.x + 0.22 * ((bv.y - 0.5) * b.off.x * cellU + (bv.z - 0.5) * b.off.y * cellV);
      blocks = facet * clamp((wallD - 0.3 * s) / (1.8 * s), 0.0, 1.0);
      crack = 2.0 * s * (1.0 - clamp(wallD / (1.0 * s), 0.0, 1.0));
    }
    float grain = hGrain > 0.0 ? 0.3 * s * hGrain * wf(p + vec3(2, 8, 5), 6.0 * s) : 0.0;
    chunks = blocks * hPlate - crack * hCrack + 0.35 * hp.detail + grain;
  }
  // before the maw stage the rim sits far outside its blend with the hide, so it adds nothing
  float lip = (length(vec2(dr, dz)) - lipT * kRim + (1.0 - kRim) * 6.0 * s - roughness * chunks) * 0.2;
  float cap = p.z - wormLen + 3.0 * s;
  float body = unionRound(intersectRound(skin, cap, 6.0 * s), lip, 5.0 * s);
  float fr = funnelR(p.z);
  // the rim's blocks jut into the opening, so the stone runs into the needle roots
  float jut = roughness * chunks * easeBand(wormLen - 24.0 * s, wormLen - 10.0 * s, p.z);
  // carved as a dimple that widens and deepens as the maw opens
  float mouth = max((rr - fr * sMaw + jut) * 0.5, wormLen - (mawDepth + 34.0 * s) * sMaw - p.z);
  return differenceRound(body, mouth, 0.8 * s);
}

// ---------------------------------------------------------------- base
// Hoodoos round the worm's foot: each a tapering column with a flared foot, a waist under a wider,
// harder cap rock, and shallow wind flutes down its sides. Returns (field, its pop bound).
vec2 spire(vec3 p, vec2 xy, float r, float h, vec2 lean2, float seed, float i, bool skip) {
  // each pops from a point at its own centre, one after another
  float k = popK(build, 0.8 + 0.12 * i, 1.6 + 0.12 * i);
  vec3 c = vec3(xy.x, xy.y, groundZ + 0.5 * h);
  float bound = popBound(p, c, k, 0.6 * h + 2.0 * r);
  if (skip && bound > 24.0 + 4.0 * gFoot) return vec2(bound);   // lod: far away (see outcrops)
  vec3 P = c + (p - c) / k;
  vec3 q = P - vec3(xy.x + lean2.x * (P.z - groundZ), xy.y + lean2.y * (P.z - groundZ), 0.0);
  float hh = h;
  float t = clamp((P.z - groundZ) / hh, 0.0, 1.0);
  float ang = atan(q.y, q.x);
  float capOn = easeBand(0.80, 0.86, t);
  float waist = 0.24 * exp(-square((t - 0.72) / 0.09));
  float rz = r * (1.0 - 0.30 * t) * (1.0 - waist) + 0.38 * r * exp(-square(t / 0.13)) + 0.22 * r * capOn;
  float flutes = 0.10 * r * cos(5.0 * ang + seed + 1.2 * wf(q + vec3(seed, 0.0, 0.0), 9.0)) * (1.0 - capOn);
  float side = (length(q.xy) - rz - flutes) * 0.8;
  float top = P.z - groundZ - hh;
  // a part read far outside its own size is garbage near zero: bound it by a sphere that scales with it
  return vec2(max(intersectRound(side, top, 0.18 * r) * k, bound), bound);
}
// x: unionRound of the ten hoodoos (r = 3); y: 1 when every one was far enough to stand in by its bound
vec2 outcropShapesLod(vec3 p, bool skip) {
  // lod: one bound for the whole group (perf.js) before the ten spheres: above the tallest / inside the ring
  if (skip && gLodE) { float g = sw_hoodooGroupLB(p); if (g > 24.0 + 4.0 * gFoot) return vec2(g, 1.0); }
  vec2 sp[10];
  sp[0] = spire(p, vec2(-86, 2), 8.0, 34.0, vec2(0.02, -0.02), 0.3, 0.0, skip);
  sp[1] = spire(p, vec2(-70, 44), 6.0, 22.0, vec2(0.05, 0.02), 1.9, 1.0, skip);
  sp[2] = spire(p, vec2(-44, 72), 7.0, 27.0, vec2(-0.02, 0.04), 4.1, 2.0, skip);
  sp[3] = spire(p, vec2(52, 70), 7.5, 25.0, vec2(0.02, 0.03), 2.6, 3.0, skip);
  sp[4] = spire(p, vec2(76, 30), 7.5, 38.0, vec2(-0.04, 0.01), 5.3, 4.0, skip);
  sp[5] = spire(p, vec2(72, -12), 5.0, 18.0, vec2(0.03, -0.03), 0.9, 5.0, skip);
  sp[6] = spire(p, vec2(-66, -42), 9.0, 15.0, vec2(0.02, -0.02), 3.3, 6.0, skip);
  sp[7] = spire(p, vec2(-52, -60), 5.0, 9.0, vec2(0.0, 0.0), 1.1, 7.0, skip);
  sp[8] = spire(p, vec2(68, -38), 8.0, 14.0, vec2(-0.03, -0.02), 2.2, 8.0, skip);
  sp[9] = spire(p, vec2(32, -78), 4.5, 7.0, vec2(0.0, 0.0), 4.7, 9.0, skip);
  float f[10]; float far = 1.0;
  for (int i = ENGINE_ZERO; i < 10; i++) { f[i] = sp[i].x; if (sp[i].x != sp[i].y || sp[i].y <= 24.0 + 4.0 * gFoot) far = 0.0; }
  return vec2(unionRound10(f, 3.0), skip ? far : 0.0);
}
float outcropShapes(vec3 p) { return outcropShapesLod(p, false).x; }

float outcrops(vec3 p) {
  // lod: a hoodoo whose bound is > 24 mm stands in by it. Its field is >= 3 = the union radius, so it adds
  // nothing to the round part of the union, and the rocks stay >= (24 - 3.15) * 0.42 > 8 mm wherever it
  // decides the value: outside both downstream blends (slab 2.5 mm, worm 8 mm).
  vec2 e2 = outcropShapesLod(p, gLod);
  float e = e2.x;
  if (e2.y > 0.5) return (e - 3.15 * sGround) * 0.42;   // ground term >= -3.15 (|wf| <= 2.5)
  // bedding at two uneven spacings, recessed only where a softer bed comes through
  float bedA = fract((p.z + 1.4 * wf(p, 14.0)) / 5.3);
  float bedB = fract((p.z + 0.9 * wf(p + vec3(3, 1, 2), 11.0)) / 2.7 + 0.3);
  float softA = easeBand(-0.2, 0.5, wf(p + vec3(8, 3, 1), 18.0));
  float undercut = 0.9 * softA * (1.0 - easeBand(0.0, 0.25, bedA) * (1.0 - easeBand(0.85, 1.0, bedA))) + 0.25 * (1.0 - easeBand(0.0, 0.3, bedB) * (1.0 - easeBand(0.8, 1.0, bedB)));
  // broad wind scour and a few vertical joints
  float scour = 1.4 * (0.5 + 0.5 * fbmW(vec3(p.x, p.y, p.z * 0.4), 12.0));
  float joint = 0.9 * (1.0 - easeBand(0.0, 0.14, abs(wf(vec3(p.x, p.y, p.z * 0.15), 16.0))));
  return (e + sGround * (undercut + scour + joint - 1.6 + 0.2 * wf(p, 3.5))) * 0.42;
}

// Wind ripples: a long gentle windward face and a short steep lee, crests wandering, dying out where the
// sand piles against the worm.
float ripples(vec3 p) {
  float warp = 2.6 * wf(p, 24.0) + 1.2 * wf(p + vec3(5, 2, 8), 9.0);
  float u = (p.x * 0.42 + p.y * 0.91 + warp) / 5.2;
  float f = fract(u);
  float tri = f < 0.72 ? f / 0.72 : (1.0 - f) / 0.28;
  float ripOn = (0.55 + 0.45 * easeBand(-0.4, 0.4, wf(p + vec3(9, 1, 4), 40.0))) * easeBand(44.0, 58.0, length(p.xy - wormBase.xy));
  return 0.85 * ripOn * easeBand(0.0, 1.0, tri);
}

// ---------------------------------------------------------------- colour
// Shade of the needle a point sits on: deeper layers darker, each needle darker toward its flanks so the
// gaps read dark, a little variation needle to needle. Finds the nearest layer's sheet, then the needle.
float needleShade(vec3 q) {
  float rr = length(q.xy);
  float aP = atan(q.y, q.x);
  float sheetZ = q.z - needleDrop(rr);
  vec3 best = vec3(50.0, 0.0, 0.0);     // reduce([50, 0, 0], ..., list(14))
  for (int k = ENGINE_ZERO; k < 14; k++) {
    float ik = float(k);
    float zr = wormLen - (0.8 * s + ik * 3.7 * s);
    float dd = abs(sheetZ - (zr - needleDrop(funnelR(zr) + 1.2 * s)));
    float take = dd < best.x ? 1.0 : 0.0;
    best = best + take * (vec3(dd, ik, 0.0) - best);
  }
  float i = best.y;
  float zr = wormLen - (0.8 * s + i * 3.7 * s);
  float count = roundEven(spineCount * (0.3 + 0.7 * funnelR(zr) / mawR));
  float stp = tau / count;
  float ca = (aP - (i * 0.5 * stp + i * 0.37)) / stp;
  float ci = roundEven(ca);
  float h1 = hash1(ci - count * floor(ci / count), i * 13.0 + 5.0);
  float flank = square(2.0 * abs(ca - ci));
  return (1.0 - 0.05 * i) * (0.8 + 0.3 * h1) * (1.0 - 0.6 * flank);
}

// One colour field for the whole piece (sRGB), from cheap stand-ins for each part.
vec3 paint(vec3 q) {
  vec3 rot = domain_rotateAxis(q - wormBase, vec3(0.0), vec3(0.0, 1.0, 0.0), -radians(lean));
  vec3 w = gLong ? swF_straightW(q) : unbend(rot);
  vec3 swW = w; float swCav = 0.0;
  if (swallow > 0.0 && !gLong) { vec4 sd = swPaintDomain(w); w = sd.xyz; swCav = sd.w; }   // stretched hide (swallow.js)
  float rr = length(w.xy);
  float fr = funnelR(w.z);
  float depthIn = wormLen - w.z;
  // the hide: lighter on the plates, dark in the creases between rings
  float ang = atan(w.y, w.x);
  HideParts hp = hideParts(w, false);
  float plate = shingle(hp.f);
  float blotch = 0.5 + 0.5 * wf(w, 9.0 * s);
  vec3 hideCol = sandstone * (0.6 + 0.3 * plate + 0.1 * blotch) * (1.0 - 0.4 * hp.crackMask);
  // the maw: walls darken quickly with depth; spines stay pale near the rim
  float inMaw = easeBand(wormLen - mawDepth - 30.0 * s, wormLen - mawDepth - 22.0 * s, w.z) * (1.0 - easeBand(fr + 1.5 * s, fr + 4.5 * s, rr));
  vec3 wall = mix(mix(hideCol * 0.8, throatDark, easeBand(3.0 * s, 12.0 * s, depthIn)), vec3(0.01, 0.006, 0.004), easeBand(mawDepth * 0.6, mawDepth + 8.0 * s, depthIn));
  float spineT = clamp(0.25 * easeBand(0.5 * mawR, 0.05 * mawR, rr) + 0.9 * easeBand(8.0 * s, 58.0 * s, depthIn), 0.0, 1.0);
  float fib = 0.82 + 0.18 * wf(vec3(ang * 40.0, depthIn * 0.3, 0.0), 3.0);
  // roots sit in the rim's shadow: darker where the needles leave the wall
  float rootShade = 0.45 + 0.55 * easeBand(fr - 0.5 * s, fr - 9.0 * s, rr);
  vec3 spineCol = mix(paleSpine * fib * needleShade(w) * rootShade * (0.88 + 0.14 * easeBand(fr, 0.3 * fr, rr)), throatDark * 1.3, spineT);
  float isSpine = (1.0 - easeBand(fr - 0.6 * s, fr + 0.4 * s, rr)) * easeBand(-1.0 * s, 1.0 * s, depthIn);
  vec3 mawCol = mix(mix(wall, spineCol, isSpine), vec3(0.008, 0.005, 0.003), easeBand(mawDepth * 0.75, mawDepth + 4.0 * s, depthIn));
  vec3 wormCol = mix(hideCol, mawCol, inMaw);
  if (swallow > 0.0 && !gLong) wormCol = swSkinColour(wormCol, swW, inMaw, swCav);
  if (gLong) return swF_paintGround(q, wormCol, rr - profileR(w.z));   // stage floor / desert (longworm.js)
  // the base: dune sand, rocks a little darker
  float onWorm = 1.0 - easeBand(4.0 * s, 9.0 * s, rr - profileR(w.z));
  vec3 ground = duneSand * (0.92 + 0.05 * wf(q, 40.0) + 0.03 * sGround * easeBand(0.2, 0.6, ripples(q)));
  vec3 rockCol = rockBase * (0.82 + 0.18 * (0.5 + 0.5 * wf(vec3(q.x, q.y, q.z * 3.0), 5.0)));
  float rim = easeBand(-0.6, 0.6, length(vec2(q.x / 98.0, (q.y + 4.0) / 90.0)) * 90.0 - 87.0);
  vec3 strata = strataBase * (0.85 + 0.15 * sin(q.z * 2.4 + 1.5 * wf(q, 30.0)));
  // (lod: hoodoos > 24 mm away read >= 3 here, where easeBand(2, -1, .) is already 0)
  vec3 groundCol = mix(mix(ground, rockCol, easeBand(2.0, -1.0, outcropShapesLod(q, gLod).x)), strata, rim * easeBand(groundZ - 1.0, groundZ - 3.0, q.z));
  return mix(groundCol, wormCol, onWorm * easeBand(0.0, 3.0, q.z - groundZ + 6.0));
}
// before the paint stage the piece is plain clay; from the needles on it takes the paint's light and
// dark (the throat, the creases), then the paint itself. That light and dark includes the hide's ring bands
// (shingle(hp.f) in paint()), so the clay shows ring-like stripes from build 1.85 on, before the geometric rings (hRings, 2.6+)
vec3 sculptureColor(vec3 q) {
  vec3 painted = paint(q);
  float clayLum = clamp(dot(painted, vec3(0.3, 0.59, 0.11)) / 0.5, 0.15, 1.15);
  vec3 clay = vec3(0.64, 0.62, 0.58) * (1.0 + (clayLum - 1.0) * easeBand(1.85, 3.35, build));
  return mix(clay, painted, sPaint);
}

// 1 on the maw's teeth, 0 elsewhere: their finish is smoother than the hide's.
float isToothW(vec3 w) {
  float rr = length(w.xy);
  float fr = funnelR(w.z);
  return (1.0 - easeBand(fr - 0.6 * s, fr + 0.4 * s, rr)) * easeBand(-1.0 * s, 1.0 * s, wormLen - w.z) * easeBand(wormLen - mawDepth + 4.0 * s, wormLen - mawDepth + 14.0 * s, w.z);
}
float isTooth(vec3 q) {
  vec3 rot = domain_rotateAxis(q - wormBase, vec3(0.0), vec3(0.0, 1.0, 0.0), -radians(lean));
  return isToothW(gLong ? swF_straightW(q) : unbend(rot));
}

// ---------------------------------------------------------------- assembly
// while the maw opens the needles exist only just inside the hole, so none poke through the closed face;
// once it is fully open the clip falls far outside them
float mawClip(vec3 p) {
  float rr = length(p.xy);
  return max((rr - funnelR(p.z) * sMaw) * 0.5, wormLen - (mawDepth + 34.0 * s) * sMaw - p.z) - 0.6 * s - 30.0 * s * easeBand(0.9, 1.0, sMaw);
}
float wormStraight(vec3 p, float tSkip) {
  if (swallow > 0.0) return swWormStraight(p, tSkip);   // optional elastic swallow (swallow.js)
  float clip = mawClip(p);
  float sp;
  // lod: spines() >= its zone; past the 0.5 s blend the zone stands in for the 14 layers
  if (gLod && max(spinesZone(p), clip) > max(tSkip, 0.5 * s)) sp = max(spinesZone(p), clip);
  else sp = max(spines(p), clip);
  return unionRound(wormBody(p, tSkip), sp, 0.5 * s);
}


${BAKE_GLSL}
// the plinth and the hoodoos (his sculpture() lines as a function, so the baked base can stand in; bake.js bakes these lines)
float swBaseExact(vec3 pb) {
  vec3 slabC = vec3(0, -4, 3);
  vec3 sq = slabC + (pb - slabC) / kPlinth;
  float slabWhole = intersectRound3(sq.z - groundZ, (length(vec2(sq.x / 98.0, (sq.y + 4.0) / 90.0)) - 1.0) * 90.0, -sq.z, 2.0);
  float slab = max(slabWhole * kPlinth, popBound(pb, slabC, kPlinth, 105.0));
  float rocks = outcrops(pb);
  return unionRound(slab, rocks, 2.5);
}

// The whole piece in his frame (Z up, mm).
float sculpture(vec3 p) {
  // long worm (longworm.js, gLong): floor / sand + spine lookup; his plinth sinks by swSink (pb); the worm is
  // the same wormStraight() call below on the spine-frame coordinates (one call site keeps the shader small)
  vec3 pb = p; float swGround = 1e5; SwF swL;
  if (gLong) { pb = p + vec3(0.0, 0.0, swSink); swGround = swF_ground(p, swL); }
  float baseAll = 1e5;
  // lod: the baked base (bake.js; conservative), the exact base within SW_BAKE_REFINE of its surface; shadow / AO: texture only
  bool swBkExact = true, swBkLazy = false;
  if (gLodE && build >= 5.6 && swBaseTexReady > 0.5 && !gLong) {
    if (gPass >= 2) { baseAll = sw_baseBakedPure(pb); swBkExact = false; }
    else { baseAll = sw_baseBaked(pb, swBkExact); swBkLazy = !swBkExact; }
  }
  if (swBkExact && (!gLong || swF_baseNear(pb))) baseAll = swBaseExact(pb);

  // wormWhole = translate(rotateY(wormBent, lean), wormBase); the body swells from bodyC and fuses down
  vec3 bodyC = vec3(0, -25, 100);
  vec3 bq = bodyC + (p - bodyC) / kBody;
  vec3 straightQ; float foldScale, tSkip;
  if (gLong) {
    if (swF_wormFar(swL)) return swF_post(swGround, baseAll, swL.lb);   // far: the chunk bound stands in
    straightQ = swL.w; foldScale = swL.fold; tSkip = (2.0 * gFoot + 4.0 * s) / foldScale;
  } else {
  vec3 wq = bq - wormBase;
  float la = radians(lean);
  vec3 rq = vec3(wq.x * cos(la) - wq.z * sin(la), wq.y, wq.z * cos(la) + wq.x * sin(la));
  straightQ = unbend(rq);
  float inBend = straightQ.z > z0 && straightQ.z < z0 + bendR * tiltRad ? 1.0 : 0.0;
  foldScale = inBend > 0.0 ? clamp((bendR + straightQ.y) / bendR, 0.3, 1.0) : 1.0;
  // lod threshold in straight space: past the worm/base blend (8 mm) wherever the base is near, and past
  // the march's hit tolerance (footprint)
  float tWorld = (baseAll < 8.5 ? 8.5 : 0.0) + 2.0 * gFoot;
  tSkip = tWorld / max(foldScale * kBody, 1e-4);
  }
  float wormBent;
  // lod: far from the worm (hide, rim, needles) its fast lower bound (perf.js) stands in, when no blend with the base
  // is possible there: his field is past the 8 mm blend, or the base is further than the bound + 8 mm
  vec2 wlb = (gLodE && !gLong && swallow <= 0.0) ? sw_wormFastLB(straightQ) * (foldScale * kBody) : vec2(-1.0);
  if (wlb.x > 8.5 + 2.0 * gFoot && (wlb.y > 8.5 || baseAll - 8.0 >= wlb.x)) wormBent = wlb.x / kBody;
  else wormBent = wormStraight(straightQ, tSkip) * foldScale;
  if (gLong) return swF_post(swGround, baseAll, wormBent);
  float wormAbove = max(wormBent, -bq.z);   // only the part above the plinth's underside swells in
  float wormSolid = max(wormAbove * kBody, popBound(p, bodyC, kBody, 185.0));

  if (swBkLazy && wormSolid < 8.0 && baseAll < 8.5) baseAll = swBaseExact(pb);   // baked base: the worm/base fillet stays exact
  float sculpt = max(unionRound(baseAll, wormSolid, 8.0), -p.z);
  // swallow: the hinged needles and the bulged head leave his 112 mm crop; the default box is unchanged
  if (swallow > 0.0) return cropToBox(p, sculpt, vec3(-200.0, -220.0, 0.0), vec3(200.0, 160.0, 260.0));
  return cropToBox(p, sculpt, vec3(-112, -112, 0), vec3(112, 112, 222));
}

${LONG_GLSL}
// ---------------------------------------------------------------- engine interface (Y-up metres)
vec3 sw_his(vec3 p) { return vec3(p.x, -p.z, p.y) * 1000.0; }

vec2 map(vec3 pos) {
  sw_globals();
#ifdef ENGINE_QUALITY
  // lod: shadow / AO rays past their first SW_NEAR m see the smooth proxy (perf.js; lighting only, never the hit surface)
  if (gRayKind >= 2 && gRayS >= SW_NEAR && gLodE && !gLong && swallow <= 0.0) return vec2(sw_mapProxy(pos), 1.0);
#endif
  float d = sculpture(sw_his(pos)) / 1000.0;
  // AO pass only: his hide / rim / hoodoo fields are scaled to ~0.25-0.34 of the true distance, which an AO probe reads as
  // near-total occlusion everywhere; undo most of that scale so AO darkens real crevices only (lighting only, field unchanged)
  if (gPass == 3) d *= 3.0;
  if (swallow > 0.0 && !gLong) { float dp = swPreyWorld(sw_his(pos)) / 1000.0; if (dp < d) return vec2(dp, 3.0); }   // the prey
  // (no tooth id: material() reads only the prey id 3, and isToothW() on every primary step cost ~10 pow per step)
  return vec2(d, 1.0);
}

${PERF_GLSL_LATE}
bool sceneBounds(vec3 ro, vec3 rd, out float t0, out float t1) {
  if (swF_on()) return swF_bounds(ro, rd, t0, t1);   // long worm: stage floor / desert (longworm.js)
  // sculpture.box [[-112,-112,0],[112,112,222]] mm, cropped by his cropToBox (+0.01 mm), in our frame.
  // Swallow opens that box (see sculpture) so the unhinged needles and the prey are inside the march.
  if (swallow > 0.0) return engineBoxClip(ro, rd, vec3(-0.201, -0.002, -0.161), vec3(0.201, 0.261, 0.341), t0, t1);
  return engineBoxClip(ro, rd, vec3(-0.11202, -0.00002, -0.11202), vec3(0.11202, 0.22202, 0.11202), t0, t1);
}

vec3 sw_srgbToLinear(vec3 c) {          // exact sRGB EOTF, as his viewer's gsl_srgbToLinear
  vec3 lo = c / 12.92, hi = pow((c + 0.055) / 1.055, vec3(2.4));
  return mix(hi, lo, vec3(lessThanEqual(c, vec3(0.04045))));
}

void material(float id, vec3 pos, vec3 n, inout Mat m) {
  sw_globals();
  sw_palette();
  vec3 q = sw_his(pos);
  if (swallow > 0.0 && id > 2.5) { swPreyMaterial(q, m); return; }   // the prey (swallow.js)
  m.albedo = sw_srgbToLinear(clamp(sculptureColor(q), 0.0, 1.0));
  // material.blend(material.make(0.92, 0, 1.5), material.make(0.38, 0, 1.5), isTooth(p)):
  // roughness, metalness, IOR 1.5 -> F0 0.04
  float t = isTooth(q);
  m.roughness = 0.92 + (0.38 - 0.92) * t;
  m.metal = 0.0;
  m.spec = 0.04;
  m.sss = 0.0;
  m.bump = 0.0;
  // needles sit deep in the maw where AO would swallow all fill; the video's iris reads bright (lighting only)
  m.occ = mix(m.occ, max(m.occ, 0.95), t);
  if (swallow > 0.0) m.roughness = mix(m.roughness, 0.5, gSwGap);   // stretched skin is glossier
  if (gLong) swF_material(q, m);        // stage-floor glow (longworm.js)
}

// Studio: black void, a key light placed relative to the camera (lightAz/lightEl), his viewer's dim warm
// sky / cool ground hemisphere as fill, matte, no rim.
void environment(inout Env e) {
  vec3 right = uCamRot[0], back = uCamRot[2];
  vec3 bh = normalize(vec3(back.x, 0.0, back.z) + vec3(0.0, 0.0, 1e-6));
  vec3 rh = normalize(vec3(right.x, 0.0, right.z) + vec3(1e-6, 0.0, 0.0));
  float az = radians(lightAz), el = radians(lightEl);
  e.sunDir = normalize(cos(el) * (cos(az) * bh + sin(az) * rh) + vec3(0.0, sin(el), 0.0));
  // tuned to the reference video (ref-final-front/back): a bright warm key over the camera's right shoulder,
  // a strong warm fill so the face and the needle iris read, little contrast in the shade
  // white balance follows his clay -> sandstone warm-up (sPaint): neutral studio light on the pale clay, warm on the sandstone
  sw_globals();
  e.sunColor = mix(vec3(1.86, 1.78, 1.62), vec3(1.95, 1.6, 1.22), sPaint) * 0.80;
  e.skyColor = mix(vec3(0.27, 0.255, 0.235), vec3(0.29, 0.225, 0.155), sPaint) * 1.38;
  e.bounceColor = mix(vec3(0.06, 0.05, 0.04), vec3(0.06, 0.04, 0.025), sPaint) * 5.5;   // floor-glow bounce lifts the undersides as in the video
  e.fogDensity = 0.0;
  e.exposure = 1.0;
  e.shadowSoftness = 3.0;
  e.vignette = 0.2;
  e.rim = 0.0;
  if (swF_on()) swF_env(e);             // long worm: desert light, or stage fog (longworm.js)
}

// The pool of light the piece stands in (the video's stage glow): a faint warm ellipse on an invisible
// floor at the plinth's underside, seen wherever the ray passes the floor before any surface.
vec4 atmosphere(vec3 ro, vec3 rd, float tHit, Env e) {
  if (swF_on()) return swF_atmos(ro, rd, tHit, e);   // long worm: desert sky, and the same sky over the stage
  if (rd.y >= -1e-4) return vec4(0.0);
  float tf = -ro.y / rd.y;
  if (tf <= 0.0 || tf >= tHit) return vec4(0.0);
  vec3 f = ro + rd * tf;
  float r = length(f.xz - vec2(0.0, -0.004));
  return vec4(vec3(1.0, 0.66, 0.36) * (0.010 * exp(-square(r / 0.14)) + 0.004 * exp(-square(r / 0.24))), 0.0);
}
`;

// ---------------------------------------------------------------- build animation (12 s loop)
// Timed against the reference video (frame by frame): build(t) through these keys, linear between.
export const BUILD_KEYS = [
  [0.0, 0.0],   // bare stage, only the floor glow
  [0.2, 0.9],   // plinth whole
  [0.6, 1.3],   // body whole, hoodoos popping, face still closed
  [1.0, 2.3],   // maw open, rim swelling
  [1.3, 2.8],   // hide rings
  [3.0, 6.0],   // plates, cracks, grain, weathering, paint: finished
  [9.3, 6.0],   // hold through the orbit
  [9.8, 4.7],
  [10.2, 3.6],
  [10.4, 3.0],
  [10.8, 2.6],
  [11.1, 1.6],
  [11.4, 1.2],
  [11.7, 0.6],
  [12.0, 0.0],
];
export function buildAt(t) {
  const k = BUILD_KEYS;
  t = ((t % 12) + 12) % 12;
  for (let i = 1; i < k.length; i++) {
    if (t <= k[i][0]) { const [t0, b0] = k[i - 1], [t1, b1] = k[i]; return b0 + (b1 - b0) * (t - t0) / (t1 - t0); }
  }
  return 0;
}

export default {
  schema: 'implicit.js/0.1.0',
  name: 'Sandworm',
  description: "earthtojake's desert sandworm monolith (GSL, MIT), ported to GLSL: a worm rearing out of a sandstone plinth, 1,214 baleen needles in 14 layers, ~220 hide plates, 90 rim blocks, ten hoodoos.",
  units: 'm',
  params: {
    height: { type: 'number', label: 'Height (mm)', min: 150, max: 200, step: 1, default: 180 },
    lean: { type: 'number', label: 'Lean (deg)', min: -8, max: 8, step: 0.1, default: 5 },
    headTilt: { type: 'number', label: 'Head tilt (deg)', min: 70, max: 100, step: 0.1, default: 90 },
    mawOpen: { type: 'number', label: 'Maw open', min: 0.6, max: 0.84, step: 0.01, default: 0.78 },
    spineCount: { type: 'number', label: 'Spine count', min: 40, max: 160, step: 1, default: 104 },
    roughness: { type: 'number', label: 'Roughness', min: 0, max: 1.5, step: 0.1, default: 1 },
    build: { type: 'number', label: 'Build (0 stage .. 6 finished)', min: 0, max: 6, step: 0.01, default: 6 },
    palette: { type: 'number', label: 'Palette', min: 0, max: 3, step: 1, default: 0 },
    lightAz: { type: 'number', label: 'Key azimuth (deg)', min: -180, max: 180, step: 1, default: -15 },
    lightEl: { type: 'number', label: 'Key elevation (deg)', min: 5, max: 85, step: 1, default: 58 },
    lod: { type: 'number', label: 'LOD (0 exact, 1 fast)', min: 0, max: 1, step: 1, default: 1 },
    ...swallowParams,
    ...LONG_PARAMS,
    ...breatheParams,
  },
  animations: {
    build: {
      label: 'Build 0 > 6 > 0 (as the reference video)', duration: 12, loop: true,
      update({ elapsed, set }) { set('build', buildAt(elapsed)); },
    },
    swallow: swallowAnimation,
    breathe: breatheAnimation,
    ...LONG_ANIMATIONS,
  },
  // his @scene(420) cube, in metres (the sceneBounds() clip is the tighter sculpture.box)
  bounds: [[-0.21, -0.21, -0.21], [0.21, 0.21, 0.21]],
  onFrame(ctx) { swallowOnFrame(ctx); onFrameLong(ctx); },
  scene: { uniforms: { ...swallowUniforms, ...LONG_UNIFORMS },maxDist: 50, maxSteps: 400, shadowSteps: 96, exposure: 1.0, background: [0, 0, 0], aoRadius: 0.006, shadowBias: 0.0015, shadowProxyStart: 0.008, textures3d: BAKE_TEXTURES },
  glsl: GLSL,
};
