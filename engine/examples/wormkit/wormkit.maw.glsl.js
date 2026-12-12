// Worm kit: the maw. A port of the sandworm sculpture's mouth (sandworm/sandworm.implicit.js: wormBody() rim / cap /
// funnel, needleLayer() / spines(), needleShade() and the maw part of paint()) onto the kit's straight head coordinates,
// with a gape control, the breathing hooks and distance LOD.
//
// Coordinates ("straight head coords"): w.xy = offset in the cross-section plane (metres), w.z = arc length from the LIP
// PLANE (0 at the lip, < 0 into the body / down the throat, > 0 in front of the mouth). The sculpture's z - wormLen is
// w.z here. Everything scales with the head radius R: u = R / 55 is one sculpture millimetre (his s = 1, height 180,
// headR = 55, throatR = 6, mawDepth = 64, mawR = 0.78 headR).
//
// Defined before this code by the kit core (wormkit.glsl.js): uniforms wkMaw (x gape 0..1, y maw pulse, z rim
// pulse 0..1, w needle count scale) and wkBreath (x breaths, y weight, z depth); wk_fp() (pixel footprint in local
// metres, 0 = full detail); wk_hash(a, b) (his hash1); wk_wf(q, size) (his 6-cosine wavefield); the sRGB palette
// WK_SANDSTONE / WK_PALESPINE / WK_THROAT; df_br_* (engine/motion deform.js); kit_* (engine/core sdfkit.glsl.js); engine globals.
// Internal names here are wkm_*.
//
// Parts and ids:
//   10 hide   the body's own field, capped at the lip (round intersection, 6u)
//   14 rim    a thick torus of fractured stone: 15 x 6 blocks on a staggered (brick) grid with wandering seams, each block
//             a flat facet raised and tilted its own way, bevelled hard to a V crack. One cell per sample, no neighbours.
//   11 wall   the funnel mouth carved in (differenceRound 0.8u); its top edge follows the rim blocks (the stone runs
//             into the needle roots)
//   13 tooth  layers 0-1 (102 teeth): half as many per ring, twice as thick, conical, hooked, ivory, smoother
//   12 needle layers 2-13 (1009 needles): his baleen needles
// The 14 layers lie on sheets z = g_i + K * needleDrop(r) (his ordered layers: one curve slid down the funnel, so the
// layers stack and never cross). A sample picks its layers from its own sheet coordinate (a linear estimate, then a
// bracket) and in a layer only the needle nearest by angle (as he does) - no loops over all layers or needles.
// While the maw opens the rings dilate with the carved wall (evaluated at rr / sMaw).
//
// Gape (wkMaw.x): 0 closed - the rim puckers shut over a shallow dimple (his maw early in the build, sMaw = 0.1), the
// needles retracted inside the dimple's clip; 0.5 = his open maw exactly (mawR = 0.78 R); 1 = fully open: mawR = 0.92 R,
// the stretched rim flares to ~1.15 R, the throat widens to 0.42 R, layer spacing x1.5 deeper, needles fold back toward
// the wall (steeper sheets, shorter reach), teeth stand upright (flatter sheets, less hook). Every term is continuous in
// the gape; ring counts are fixed (his counts on the reference funnel), so nothing pops.
//
// Bounds (the field never oversteps). Lipschitz factors: needles / teeth 0.8 (his) x sMaw (the dilation), mouth 0.5
// (his) with the rim-block jut term at 0.15 inside a thin shell only, rim relief 0.18 (his 0.2) inside its relief shell
// only; outside each shell the 1-Lipschitz base field minus the relief's maximum stands in (a valid lower bound that
// steps at full speed). Layers that are not evaluated are covered by a sheet-distance lower bound (sheets are >= 0.75 x
// the layer spacing apart, checked over the gape range; hook + radius bounded), so the union stays a lower bound.
//
// LOD: needles fade out by footprint (gone when their base radius is under ~0.5 px), teeth later (~0.25 px); as they go
// a thin sheet on the first needle layer's surface thickens in (and the funnel wall takes their averaged colour), so the
// iris still reads from far away. The material should keep AO off the needles / teeth (m.occ >= 0.95, as the sculpture
// does): they sit deep in the funnel and their AO pass skips them. Shadow / AO passes (gPass >= 2): rim + cavity
// only. Per-sample cost inside the needle zone: per group (teeth, needles) 4-6 sheet heights (one pow each) and 1-2
// needle evaluations (at most 3 needles + 2 teeth where the two groups meet); the far iris sheet is one more sheet.
// Outside the zone / the rim shell: a torus bound and the funnel only.

const roundEven = (x) => { const f = Math.floor(x), d = x - f; if (d > 0.5) return f + 1; if (d < 0.5) return f; return f % 2 === 0 ? f : f + 1; };
const NL = 14, N_TEETH = 2;
// his funnel radius at each layer's root height over his mawR (reference shape): fixes each ring's needle count
const FREF = Array.from({ length: NL }, (_, i) => {
  const mawR = 42.9, throatR = 6, depth = 64, z = -(0.8 + 3.7 * i);
  const t = Math.min(1, Math.max(0, (z + depth) / depth));
  return (throatR + (mawR - throatR) * Math.pow(t, 0.62)) / mawR;
});

/**
 * Distinct instanced components of the maw (for a report table). Counts do not change with gape or breath.
 * @param {{ spineCount?: number, needleScale?: number }} opts spineCount (default 104 * needleScale, needleScale = wkMaw.w)
 * @returns {{ teeth, needles, rimBlocks, toothRings, needleRings, total, rings: {layer, kind, count}[] }}
 */
export function wkMawCounts(opts = {}) {
  const N = opts.spineCount ?? 104 * (opts.needleScale ?? 1);
  let teeth = 0, needles = 0;
  const rings = [];
  for (let i = 0; i < NL; i++) {
    let c = Math.max(3, roundEven(N * (0.3 + 0.7 * FREF[i])));
    if (i < N_TEETH) { c = Math.max(3, roundEven(c * 0.5)); teeth += c; } else needles += c;
    rings.push({ layer: i, kind: i < N_TEETH ? 'tooth' : 'needle', count: c });
  }
  return { teeth, needles, rimBlocks: 15 * 6, toothRings: N_TEETH, needleRings: NL - N_TEETH, total: teeth + needles, rings };
}

export const WK_MAW_GLSL = /* glsl */ `
// ================================================================ worm kit: maw (examples/wormkit/wormkit.maw.glsl.js)
#ifndef WKM_DONE
#define WKM_DONE 1
const float WKM_FREF[${NL}] = float[${NL}](${FREF.map((v) => v.toFixed(5)).join(', ')});
const float WKM_TEETH = ${N_TEETH}.0;      // layers 0 .. WKM_TEETH-1 are teeth

float wkm_ease(float a, float b, float x) { float t = clamp((x - a) / (b - a), 0.0, 1.0); return t * t * (3.0 - 2.0 * t); }
// his library's round booleans (exact formulas)
float wkm_intersectRound(float a, float b, float r) {
  return min(-r, max(a, b)) + length(vec2(max(a + r, 0.0), max(b + r, 0.0)));
}
float wkm_unionRound(float a, float b, float r) { return -wkm_intersectRound(-a, -b, r); }

// ---------------------------------------------------------------- per-call shape (gape, breath)
struct WkM {
  float R, u, kC, kO;            // kC: closed -> his maw (gape 0 -> 0.5), kO: his maw -> fully open (0.5 -> 1)
  float mawR, throatR, depth, sp; // funnel top / bottom radius, depth, layer spacing (metres)
  float sMaw, sNeedle;           // his mouth carve scale and needle growth (closed: 0.1 / 0)
  float dropN, dropT;            // sheet steepness: needles fold back, teeth stand up
  float N, flexMax;              // needle count (104 * scale), largest breathing tip lift
  float lipR, lipT, lipH, lipZ;  // rim torus: ring radius, radial / axial half-size, height
  float chunkHi, chunkLo;        // rim relief range (outward max, inward max)
};
WkM wkm_setup(float R) {
  WkM m;
  m.R = R; m.u = R / 55.0;
  float g = clamp(wkMaw.x, 0.0, 1.0);
  m.kC = wkm_ease(0.0, 0.5, g);
  m.kO = wkm_ease(0.5, 1.0, g);
  float pulse = wkMaw.y > 0.0 ? wkMaw.y : 1.0;    // breathing: funnel, needles, mouth and rim all follow
  m.mawR = R * mix(0.78, 0.92, m.kO) * pulse;
  m.throatR = mix(6.0 * m.u, 0.42 * R, m.kO) * pulse;
  m.depth = 64.0 * m.u * (1.0 + 0.5 * m.kO);
  m.sp = 3.7 * m.u * (1.0 + 0.5 * m.kO);
  m.sMaw = mix(0.1, 1.0, m.kC);
  m.sNeedle = wkm_ease(0.12, 0.5, g);
  m.dropN = 1.0 + 1.2 * m.kO;
  m.dropT = 1.0 - 0.6 * m.kO;
  m.N = 104.0 * (wkMaw.w > 0.0 ? wkMaw.w : 1.0);
  m.flexMax = 30.0 * m.u * df_br_pad01(wkBreath.y, wkBreath.z);
  // his rim: lipT = (headR - mawR) / 2 + 4.4, lipR = mawR + lipT - 0.5, at z = -6, axial half-size lipT / 1.05.
  // Closing, the rim's opening shrinks to 0.2 mawR: the torus fattens inward and puckers the mouth shut.
  float mo = m.mawR * mix(0.2, 1.0, m.kC);
  m.lipT = (R - mo) * 0.5 + 4.4 * m.u;
  m.lipH = 9.95 * m.u * mix(1.45, 1.0, m.kC) * mix(1.0, 0.85, m.kO);
  m.lipR = mo + m.lipT - 0.5 * m.u + R * wkBreath.z * wkMaw.z;   // breathing: the rim rides out with the swell
  m.lipZ = -6.0 * m.u;
  float cellMax = 28.0 * m.u;
  m.chunkHi = 3.2 * m.u + 0.055 * min(cellMax, 28.0 * m.u) + 0.75 * m.u;
  m.chunkLo = 2.0 * m.u + 0.75 * m.u;
  return m;
}

float wkm_funnelR(WkM m, float z) {          // his funnelR: the mouth wall's radius at height z
  float t = clamp((z + m.depth) / m.depth, 0.0, 1.0);
  return m.throatR + (m.mawR - m.throatR) * pow(t, 0.62);
}
float wkm_drop(WkM m, float r) {             // his needleDrop: 0 at the maw's radius, falling toward the axis
  float q = (m.mawR - r) / m.mawR;
  return -m.mawR * (0.12 * q + 0.30 * q * q);
}
float wkm_slope(WkM m, float r) { return 0.12 + 0.60 * (m.mawR - r) / m.mawR; }   // d needleDrop / dr

// ---------------------------------------------------------------- rim
// Ellipse-torus field (1-Lipschitz lower bound) of the rim before its relief.
float wkm_rimBase(WkM m, float rr, float z) {
  vec2 q = vec2((rr - m.lipR) / m.lipT, (z - m.lipZ) / m.lipH);
  return (length(q) - 1.0) * min(m.lipT, m.lipH);
}
// Rim blocks: 15 round the mouth x 6 round the tube, rows staggered, seams wandering. One cell per sample.
// Returns (relief outward in metres, crack mask 0..1, block hash).
vec3 wkm_rimCells(WkM m, vec3 w, float rr, float angM, float detail) {
  float dr = rr - m.lipR, dz = w.z - m.lipZ;
  float angT = atan(dz / m.lipH, dr / m.lipT);
  float b = angT / KIT_TAU * 6.0 + 0.22 * sin(4.0 * angM + 1.3) + 0.12 * sin(11.0 * angM + 0.4);
  float jb = floor(b), fv = b - jb;
  float row = jb - 6.0 * floor(jb / 6.0);
  float a = angM / KIT_TAU * 15.0 + 15.0 * wk_hash(row, 7.0) + 0.22 * sin(b * KIT_TAU / 3.0 + 0.7 + 2.0 * row);
  float ja = floor(a), fu = a - ja;
  float col = ja - 15.0 * floor(ja / 15.0);
  vec3 h = vec3(wk_hash(col + 5.0, row + 13.0), wk_hash(col + 41.0, row + 2.0), wk_hash(col + 23.0, row + 31.0));
  float cellU = KIT_TAU * max(rr, m.u) / 15.0;                     // block width at this radius
  float cellV = KIT_TAU * sqrt(0.5 * (m.lipT * m.lipT + m.lipH * m.lipH)) / 6.0;
  float wallD = min(min(fu, 1.0 - fu) * cellU / 1.4, min(fv, 1.0 - fv) * cellV / 1.25);   // / seam wander slope
  // raised and tilted (tilt across at most ~14u, so the big puckered blocks do not overhang)
  float facet = 3.2 * m.u * h.x + 0.22 * ((h.y - 0.5) * (fu - 0.5) * min(cellU, 14.0 * m.u) + (h.z - 0.5) * (fv - 0.5) * min(cellV, 14.0 * m.u));
  float blocks = facet * clamp((wallD - 0.3 * m.u) / (2.0 * m.u), 0.0, 1.0);
  float crack = 2.0 * m.u * (1.0 - clamp(wallD / (1.2 * m.u), 0.0, 1.0));
  float wear = detail > 0.0 ? 0.3 * m.u * wk_wf(w + vec3(2.0, 8.0, 5.0) * m.u, 6.0 * m.u) * detail : 0.0;
  return vec3(blocks - crack + wear, 1.0 - clamp(wallD / (0.8 * m.u), 0.0, 1.0), h.x);
}

// ---------------------------------------------------------------- needle layers
// Sheet height of layer i (his g = zr - needleDrop(rw)) with steepness K; rw = the layer's root radius.
float wkm_layerG(WkM m, float i, float K, out float rw) {
  float zr = -(0.8 * m.u + i * m.sp);
  rw = wkm_funnelR(m, zr) + 1.2 * m.u;
  return zr - K * wkm_drop(m, rw);
}
// Nearest two layers in [lo, hi] to sheet coordinate sz: (i nearer, |sz - g| nearer, i other, |sz - g| other).
// inside: 1 when ga >= sz >= gb (bracketed), 0 when sz lies above or below every sheet of the group.
vec4 wkm_pick(WkM m, float sz, float K, float lo, float hi, out float inside) {
  float rw;
  float gLo = wkm_layerG(m, lo, K, rw), gHi = wkm_layerG(m, hi, K, rw);
  float i0 = clamp(floor(lo + (gLo - sz) / max(gLo - gHi, 1e-6) * (hi - lo)), lo, hi - 1.0);
  float ga = wkm_layerG(m, i0, K, rw), gb = wkm_layerG(m, i0 + 1.0, K, rw);
  for (int k = ENGINE_ZERO; k < 2; k++) {    // the linear estimate is within a layer; bracket sz between ga >= sz >= gb
    if (sz > ga && i0 > lo) { i0 -= 1.0; gb = ga; ga = wkm_layerG(m, i0, K, rw); }
    else if (sz < gb && i0 + 1.0 < hi) { i0 += 1.0; ga = gb; gb = wkm_layerG(m, i0 + 1.0, K, rw); }
  }
  float da = abs(sz - ga), db = abs(sz - gb);
  inside = (sz <= ga && sz >= gb) ? 1.0 : 0.0;
  return da <= db ? vec4(i0, da, i0 + 1.0, db) : vec4(i0 + 1.0, db, i0, da);
}
float wkm_count(WkM m, float i, bool tooth) {
  float c = max(roundEven(m.N * (0.3 + 0.7 * WKM_FREF[int(i)])), 3.0);
  return tooth ? max(roundEven(c * 0.5), 3.0) : c;
}
// One needle (or tooth) of layer i: the one nearest the point by angle. His needleLayer(), plus the tooth shape,
// the gape terms, the breathing flex and the footprint fade (fade 0..1, fp = footprint).
float wkm_needle(WkM m, float i, bool tooth, float aP, float rr, float sz, float slopeK, float fade, float fp) {
  float u = m.u;
  float rw;
  float g = wkm_layerG(m, i, tooth ? m.dropT : m.dropN, rw);
  float cnt = wkm_count(m, i, tooth);
  float stp = KIT_TAU / cnt;
  float phase = i * 0.5 * stp + i * 0.37;
  float ca = (aP - phase) / stp;
  float ci = roundEven(ca);
  float cw = ci - cnt * floor(ci / cnt);     // the same needle on both sides of the seam
  float h1 = wk_hash(cw, i * 13.0 + 5.0);
  float h2 = wk_hash(cw + 37.0, i * 3.0 + 11.0);
  float tipFull;
  if (tooth) tipFull = rw * (1.0 - (0.24 + 0.12 * h1) * (1.0 + 0.25 * m.kO));
  else tipFull = max(rw * (1.0 - (0.78 - i * 0.025) * (1.0 - 0.4 * m.kO) * (0.68 + 0.42 * h1)), m.throatR * 0.9);
  float grow = clamp(m.sNeedle * 1.5 - i / 13.0 * 0.5, 0.0, 1.0);   // rim layers first
  float tipR = rw - (rw - tipFull) * max(grow, 0.001);
  float tc = clamp((rw - rr) / (rw - tipR), 0.0, 1.0);
  // tips sweep a little round the ring and hook down toward the throat; breathing lifts them
  float lat = rr * (ca - ci - (tooth ? 0.05 : 0.10) * tc * tc) * stp;
  float hook = tooth ? (2.6 + 1.8 * h2) * u * tc * tc * (1.0 - 0.5 * m.kO) : (1.2 + 1.4 * h2) * u * tc * tc * tc;
  hook -= 30.0 * u * df_br_needle01(i / 13.0, wkBreath.x, wkBreath.y, wkBreath.z) * tc * tc;
  float perp = (sz - g + hook) * slopeK;
  float baseR = tooth ? 0.36 * stp * rw * (0.8 + 0.3 * h2) : 0.3 * stp * rw * (0.7 + 0.55 * h2);
  float taper = tooth ? (1.0 - tc) * (1.0 + 0.15 * wkm_ease(0.3, 0.0, tc))
                      : pow(1.0 - tc, 1.35) * (1.0 + 0.3 * wkm_ease(0.2, 0.0, tc));
  float ends = max(tipR - rr, 0.0) + max(rr - rw - 2.0 * u, 0.0);
  return (length(vec3(perp, lat, ends)) - (0.03 * u + baseR * taper) * grow * fade + (1.0 - grow) * u + (1.0 - fade) * fp) * 0.8;
}
// Footprint fades: needles (base radius ~0.85u) gone under ~0.5 px, teeth (~1.7u) under ~0.25 px.
float wkm_fadeN(WkM m, float fp) { return fp > 0.0 ? wkm_ease(0.5, 1.0, 0.85 * m.u / fp) : 1.0; }
float wkm_fadeT(WkM m, float fp) { return fp > 0.0 ? wkm_ease(0.25, 0.6, 1.7 * m.u / fp) : 1.0; }

// The layers of a group (teeth or needles) that can hold the nearest surface + a lower bound for the rest.
// Bracket ga >= sz >= gb (layers iA, iB = iA + 1). A needle reaches below its sheet by its hook plus its radius
// (B: max over the needle of hook + radius; the tips hook while they thin) and above it by its radius plus the
// breathing lift (Rb). Sheets are >= 0.75 sp apart (checked over the gape range). Candidates: iA, iB, iA - 1 (a hooked
// tip of the layer above can droop to the point's sheet) and, for the thick teeth, iB + 1; every other layer is
// covered by the rest bound. Nearest first, each skipped once its own bound cannot win: typically 1-2 evaluations.
float wkm_group(WkM m, bool tooth, float aP, float rr, float z, float fade, float fp) {
  float u = m.u;
  float K = tooth ? m.dropT : m.dropN;
  float sz = z - K * wkm_drop(m, rr);
  float sl = K * wkm_slope(m, rr);
  float slopeK = inversesqrt(1.0 + sl * sl);
  float lo = tooth ? 0.0 : WKM_TEETH, hi = tooth ? WKM_TEETH - 1.0 : 13.0;
  float inside;
  vec4 pk = wkm_pick(m, sz, K, lo, hi, inside);
  float iA = min(pk.x, pk.z);
  float dA = pk.x < pk.z ? pk.y : pk.w, dB = pk.x < pk.z ? pk.w : pk.y;
  float sc = max(1.0, m.mawR / (42.9 * u));
  float B = (tooth ? 4.5 : 2.65) * u * sc;                                 // hook + radius
  float Rb = (tooth ? 3.5 : 1.4) * u * sc * fade + 0.03 * u + m.flexMax;   // radius + lift
  if (inside < 0.5) { B = max(B, Rb); Rb = B; }           // outside the stack: either side may face the point
  float sp = 0.75 * m.sp;
  float nb = tooth ? 2.0 : 1.0;                           // layers evaluated below the point
  float d = 1e5;
  if (iA - 2.0 >= lo) d = min(d, ((dA + 2.0 * sp) * slopeK - B) * 0.8);
  if (iA + nb + 1.0 <= hi) d = min(d, ((dB + nb * sp) * slopeK - Rb) * 0.8);
  vec4 lb = vec4((dA * slopeK - B) * 0.8, (dB * slopeK - Rb) * 0.8, ((dA + sp) * slopeK - B) * 0.8, ((dB + sp) * slopeK - Rb) * 0.8);
  vec4 li = vec4(iA, iA + 1.0, iA - 1.0, iA + 2.0);
  if (lb.y < lb.x) { lb.xy = lb.yx; li.xy = li.yx; }
  for (int k = ENGINE_ZERO; k < 4; k++) {   // one wkm_needle() call site
    float i = li[k];
    if (i < lo || i > hi || (k == 3 && !tooth) || lb[k] >= d) continue;
    d = min(d, wkm_needle(m, i, tooth, aP, rr, sz, slopeK, fade, fp));
  }
  return d;
}

// Far LOD stand-in for the needles: a thin sheet on the first needle layer's surface, from the wall to the needles'
// mean tip radius, thickening in as they fade out (k = 1 - fade), so the iris still reads where needles are sub-pixel.
float wkm_iris(WkM m, float rr, float z, float k) {
  float u = m.u, rw;
  float g = wkm_layerG(m, WKM_TEETH, m.dropN, rw);
  float sz = z - m.dropN * wkm_drop(m, rr);
  float sl = m.dropN * wkm_slope(m, rr);
  float rTip = rw * (1.0 - (0.78 - WKM_TEETH * 0.025) * (1.0 - 0.4 * m.kO) * 0.85);
  float ends = max(rTip - rr, 0.0) + max(rr - rw - 2.0 * u, 0.0);
  float grow = clamp(m.sNeedle * 1.5 - WKM_TEETH / 13.0 * 0.5, 0.0, 1.0);
  return (length(vec2((sz - g) * inversesqrt(1.0 + sl * sl), ends)) - 0.8 * u * k * grow + (1.0 - grow) * u) * 0.8;
}

// ---------------------------------------------------------------- interface
// Lower bound of the distance to everything the maw adds: the rim (with its 5u blend into the hide) and the needle /
// tooth zone (his spinesZone).
float wk_mawZone(vec3 w, float R) {
  WkM m = wkm_setup(R);
  float rr = length(w.xy);
  float rim = wkm_rimBase(m, rr, w.z) - m.chunkHi - 5.0 * m.u;
  float sp = max(max(rr - m.mawR - 3.0 * m.u, w.z - 2.0 * m.u - m.flexMax), -(m.depth + 10.0 * m.u) - w.z);
  return min(rim, sp);
}

// skin: the body's field without any cap. Returns (field, id): 10 hide, 11 wall, 12 needle, 13 tooth, 14 rim.
vec2 wk_maw(float skin, vec3 w, float R) {
  WkM m = wkm_setup(R);
  float u = m.u;
  float rr = length(w.xy);
  float angM = atan(w.y, w.x);
  float fp = wk_fp();
  bool lit = gPass >= 2;                     // shadow / AO: rim + cavity only, no fine wear
  float fr = wkm_funnelR(m, w.z);
  float frS = fr * m.sMaw;

  // rim relief: evaluated inside its shell, or where the mouth cuts the rim (the jut)
  float e = wkm_rimBase(m, rr, w.z);
  float jutK = m.kC * wkm_ease(-24.0 * u, -10.0 * u, w.z);
  float jutMax = max(m.chunkHi, m.chunkLo) * m.kC * wkm_ease(-34.0 * u, -20.0 * u, w.z);
  float chunks = 0.0;
  bool nearRim = e < m.chunkHi + 0.5 * u;
  bool nearJut = jutK > 0.0 && abs(rr - frS) < 2.0 * jutMax + u;
  if (nearRim || nearJut) {
    float detail = lit ? 0.0 : (fp > 0.0 ? 1.0 - wkm_ease(1.0 * u, 2.0 * u, fp) : 1.0);
    chunks = wkm_rimCells(m, w, rr, angM, detail).x;
  }
  // AO pass (lighting only, never the hit surface): a probe reads the 0.18-scaled relief as near-total occlusion and
  // blackens the rim's face, so it sees the relief at ~0.7 of its true distance instead
  float kRel = gPass == 3 ? 0.7 : 0.18;
  float lip;
  if (e > m.chunkHi) lip = max(e - m.chunkHi, (e - chunks) * kRel);
  else if (e < -m.chunkLo) lip = min(e + m.chunkLo, (e - chunks) * kRel);
  else lip = (e - chunks) * kRel;

  // hide capped at the lip, rim fused on (his blends)
  float bodyCap = wkm_intersectRound(skin, w.z + 3.0 * u, 6.0 * u);
  float body = wkm_unionRound(bodyCap, lip, 5.0 * u);
  float id = lip < bodyCap ? 14.0 : 10.0;

  // the funnel mouth, carved as a dimple that widens and deepens as the maw opens; its rim edge follows the blocks
  float radial = rr - frS;
  float mr;
  float kJut = gPass == 3 ? 0.5 : 0.15;
  if (abs(radial) > jutMax) mr = sign(radial) * max((abs(radial) - jutMax) * 0.5, abs(radial + chunks * jutK) * kJut);
  else mr = (radial + chunks * jutK) * kJut;
  float mouth = max(mr, -(m.depth + 34.0 * u) * m.sMaw - w.z);
  float f = wkm_intersectRound(body, -mouth, 0.8 * u);
  if (-mouth > body) id = 11.0;

  // teeth and needles (primary / normal passes), inside the mouth's clip (none poke through the closed face).
  // While the maw opens the rings dilate with the carved wall: they are evaluated at rr / sMaw (a radial stretch,
  // so their field is scaled by sMaw <= 1 to stay a lower bound).
  if (!lit && m.sNeedle > 0.0) {
    float zone = max(max(rr - m.mawR * m.sMaw - 3.0 * u, w.z - 2.0 * u - m.flexMax), -(m.depth + 10.0 * u) - w.z);
    float clip = max(radial * 0.5, -(m.depth + 34.0 * u) * m.sMaw - w.z) - 0.6 * u - 30.0 * u * wkm_ease(0.9, 1.0, m.sMaw);
    float lb = max(zone, clip);
    float fT = wkm_fadeT(m, fp), fN = wkm_fadeN(m, fp);
    if (lb < max(f, 0.5 * u) + 0.5 * u) {
      float aP = angM;
      float rrN = rr / m.sMaw, k = m.sMaw;
      float dT = 1e5, dN = 1e5;
      // teeth end >= 0.44 mawR from the axis: (tipR - rr) bounds them there
      if (fT > 0.0 && (0.44 * m.mawR - rrN - 0.03 * u) * 0.8 * k < f + 0.5 * u) dT = wkm_group(m, true, aP, rrN, w.z, fT, fp) * k;
      if (fN > 0.0) dN = wkm_group(m, false, aP, rrN, w.z, fN, fp) * k;
      if (fN < 1.0) dN = min(dN, wkm_iris(m, rrN, w.z, 1.0 - fN) * k);
      float sp = max(min(dT, dN), lb);
      float f2 = wkm_unionRound(f, sp, 0.5 * u);
      if (sp < f) id = dT < dN ? 13.0 : 12.0;
      f = f2;
    }
  }
  return vec2(f, id);
}

// sRGB albedo for maw ids 11..14 (his paint(): walls darken fast with depth, needles pale near the rim going dark
// deeper, teeth ivory and smoother, the rim the hide's colour with dark cracks). rough: his 0.92 hide, 0.38 teeth.
vec3 wk_mawPaint(vec3 w, float R, float id, vec3 hideCol, out float rough) {
  WkM m = wkm_setup(R);
  float u = m.u;
  float rr = length(w.xy);
  float ang = atan(w.y, w.x);
  float depthIn = -w.z;
  float fr = wkm_funnelR(m, w.z);
  rough = 0.92;
  if (id > 13.5 || (id < 11.5 && depthIn < 14.0 * u)) {
    vec3 rc = wkm_rimCells(m, w, rr, ang, 0.0);
    vec3 rimC = hideCol * (0.9 + 0.2 * rc.z) * (1.0 - 0.6 * rc.y);
    if (id > 13.5) return rimC;
    hideCol = mix(hideCol, rimC, wkm_ease(0.0, 4.0 * u, depthIn + 6.0 * u));
  }
  float spineT = clamp(0.25 * wkm_ease(0.5 * m.mawR, 0.05 * m.mawR, rr) + 0.9 * wkm_ease(14.0 * u, 62.0 * u * (1.0 + 0.5 * m.kO), depthIn), 0.0, 1.0);
  float deepK = wkm_ease(m.depth * 0.75, m.depth + 4.0 * u, depthIn);
  vec3 black = vec3(0.008, 0.005, 0.003);
  if (id < 11.5) {
    rough = 0.85;
    vec3 wall = mix(mix(hideCol * 0.8, WK_THROAT, wkm_ease(3.0 * u, 12.0 * u, depthIn)), vec3(0.01, 0.006, 0.004),
                    wkm_ease(m.depth * 0.6, m.depth + 8.0 * u, depthIn));
    // far LOD: where the needles have faded out the wall carries their averaged colour, so the iris still reads
    float cover = (1.0 - wkm_fadeN(m, wk_fp())) * m.sNeedle * wkm_ease(1.0 * u, 4.0 * u, depthIn);
    vec3 avg = mix(WK_PALESPINE * 0.55, WK_THROAT * 1.3, spineT);
    avg = mix(avg, black, wkm_ease(m.depth * 0.85, m.depth + 10.0 * u, depthIn));
    return mix(wall, avg, cover * 0.9);
  }
  bool tooth = id > 12.5;
  rr /= m.sMaw;                              // the rings dilate with the opening (see wk_maw)
  fr = wkm_funnelR(m, w.z);
  // which needle: the nearest layer's sheet, then the needle by angle (his needleShade)
  float K = tooth ? m.dropT : m.dropN, inside;
  vec4 pk = tooth ? wkm_pick(m, w.z - K * wkm_drop(m, rr), K, 0.0, WKM_TEETH - 1.0, inside)
                  : wkm_pick(m, w.z - K * wkm_drop(m, rr), K, WKM_TEETH, 13.0, inside);
  float i = pk.x;
  float cnt = wkm_count(m, i, tooth);
  float stp = KIT_TAU / cnt;
  float ca = (ang - (i * 0.5 * stp + i * 0.37)) / stp;
  float ci = roundEven(ca);
  float h1 = wk_hash(ci - cnt * floor(ci / cnt), i * 13.0 + 5.0);
  float flank = 4.0 * (ca - ci) * (ca - ci);
  float shade = (1.0 - 0.05 * i) * (0.8 + 0.3 * h1) * (1.0 - 0.6 * flank);
  float fib = 0.82 + 0.18 * wk_wf(vec3(ang * 40.0, depthIn * 0.3 / u, 0.0), 3.0);
  // roots sit in the rim's shadow: darker where the needles leave the wall
  float rootShade = 0.45 + 0.55 * wkm_ease(fr - 0.5 * u, fr - 9.0 * u, rr);
  vec3 col;
  if (tooth) {
    rough = 0.38;
    vec3 ivory = vec3(0.88, 0.80, 0.64);
    float tipK = wkm_ease(fr - 1.0 * u, fr - 12.0 * u, rr);              // root -> tip
    col = ivory * (0.9 + 0.1 * fib) * shade * mix(0.45, 1.0, tipK);
  } else {
    rough = 0.45;
    col = mix(WK_PALESPINE * fib * shade * rootShade * (0.88 + 0.14 * wkm_ease(fr, 0.3 * fr, rr)), WK_THROAT * 1.3, spineT);
  }
  return mix(col, black, deepK);
}
#endif
`;
