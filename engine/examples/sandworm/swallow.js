// New code (not part of the port): Copyright (c) 2026 Colin M. Gilchrist, MIT (see /LICENSE).
// It extends earthtojake's ported sandworm (sandworm.implicit.js, MIT, see ./NOTICE) without changing the port.
// SANDWORM — ELASTIC SWALLOW (optional feature added on top of the ported sandworm).
//
// swallow = 0: off, the model is the verified port, unchanged (every hook below sits behind `swallow > 0`).
// swallow in (0, 1]: progress through a 10 s swallow event (tau = swallow * 10 s):
//   0-3 s   the prey (preyKind 0 = a tracked crate / vehicle, 1 = an animal-sized capsule) is drawn toward the maw,
//           the head gapes and the needle layers unhinge (each layer rotates about its root hinge, folding down
//           and out toward the throat wall), rim layers first;
//   3-4.3 s gulp: the prey slides into the maw; the lips stretch to a thin membrane round it;
//   4.3-8.8 s the bulge travels down the spine in peristaltic pushes, lagging the prey with spring overshoot and a
//           contraction ring (necking) behind it, into the sand; the needles snap back (overshoot) and the maw closes.
//
// Geometry (all in his straight-worm frame: the worm is built straight along +Z and bent by unbend(); the prey travels
// along that z axis from in front of the face down into the body):
//   * body radius R(z) = smax(chain radius (spring-damper, CPU), prey envelope + wall): the worm (hide, rim, maw,
//     needles) is evaluated in a radially stretched domain q = (p.xy / g(z), p.z), g = R / profileR, and the distance
//     is divided by that deformation's Lipschitz factor  L = max(1, 1/g) + r |g'| / g  (no overstepping);
//   * hollow membrane: the prey's own SDF offset by a small gap is carved out of the stretched body, so the wall is
//     ~(wall - gap) thick where the body is stretched round the prey (an onion of the prey);
//   * hide plates keep their size in surface coordinates (u = arc length along the ring, v = angle round the spine):
//     where the hide stretches the plates spread apart and a recessed, pinker stretched skin shows between them
//     (hideParts reads gSwG; paint() reads gSwGap);
//   * the prey is its own SDF (material id 3), unioned outside the crop box so it can approach from the front.
//
// CPU side: swallowOnFrame(ctx) integrates a spring-damper chain (32 nodes along the spine + 14 needle hinges) from
// tau = 0 with a fixed dt, so it is deterministic in the params (and so in t): uniforms swChain[32] =
// (z, radius, stretch, needle-hinge angle of layer i (i < 14)) in units of s (= height / 180, mm), swPrey = (z, pitch,
// yaw, gape).

export const SW_DURATION = 10;            // seconds of event per unit of `swallow`
const WALL = 5.0, NODES = 32, LAYERS = 14;

export const swallowParams = {
  swallow: { type: 'number', label: 'Swallow (0 off, progress)', min: 0, max: 1, step: 0.001, default: 0 },
  preyKind: { type: 'number', label: 'Prey (0 crate, 1 animal)', min: 0, max: 1, step: 1, default: 0 },
};
export const swallowUniforms = { swChain: { type: 'vec4', count: NODES }, swPrey: { type: 'vec4' } };

// ---------------------------------------------------------------- prey (s units)
// front extent (toward -z, the way it travels), back extent, used by the schedule
const PREY = [{ front: 56, back: 56 }, { front: 92, back: 58 }];
// radial envelope of the prey at axial offset dz (>= its cross-section everywhere): same formula as swEnv() in GLSL
function envJS(kind, dz) {
  // smoothstep bell, not a near-rectangular superellipse: a 1 mm flank makes |g'| so large the
  // march tunnels and the bulge renders as debris. The crate still sits inside the swelling.
  if (kind < 0.5) {
    const u = Math.min(Math.max(Math.abs(dz) / 88, 0), 1);
    return 61 * (1 - u * u * (3 - 2 * u));
  }
  const eb = Math.sqrt(Math.max(52 * 52 - Math.max(Math.abs(dz) - 6, 0) ** 2, 0));
  const eh = Math.sqrt(Math.max(38 * 38 - (dz + 56) ** 2, 0));
  return Math.max(eb, eh);
}
const easeBand = (a, b, x) => { const t = Math.min(Math.max((x - a) / (b - a), 0), 1); return t * t * (3 - 2 * t); };
const smax = (a, b, k) => { const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.max(a, b) + h * h * k * 0.25; };

// prey centre along the straight spine (s units), pitch, yaw, at event time tau (s).
// Keys are monotone down the throat. tau = 3.5: trailing face at the lip. tau = 4.7–5.5: the
// centre is in the neck behind the maw and the hide is swollen around it.
function preyPose(tau, W, kind) {
  const { front: Lf } = PREY[kind];
  // t=3.5: trailing face at the lip (crate in the maw). t=4.7–5.5: centre in the neck
  // just behind the maw, so the swell changes that silhouette. Then down the body.
  const keys = [[0.0, W + Lf + 86], [1.5, W + Lf * 0.2], [3.5, W - 55], [5.0, W - 75], [8.2, W * 0.08], [10.0, -Lf - 34]];
  let z = keys[keys.length - 1][1];
  if (tau <= keys[0][0]) z = keys[0][1];
  else for (let i = 1; i < keys.length; i++) {
    if (tau <= keys[i][0]) { z = keys[i - 1][1] + (keys[i][1] - keys[i - 1][1]) * easeBand(keys[i - 1][0], keys[i][0], tau); break; }
  }
  const loose = 1 - easeBand(0.2, 1.7, tau);
  return { z, pitch: 0.28 * loose * Math.cos(1.4 * tau + 0.4), yaw: 0.18 * loose * Math.sin(1.1 * tau) };
}

// in s units: his profileR (bodyR 49, headR 55)
function profileRJS(z, W) {
  const t = easeBand(W - 66, W - 12, z);
  return 49 + 6 * t + 5 * Math.exp(-z / 16);
}

let cache = { key: '', chain: null, prey: null };
export function swallowState(params) {
  const sw = +params.swallow || 0;
  const kind = (+params.preyKind || 0) > 0.5 ? 1 : 0;
  const tilt = ((+params.headTilt || 90) * Math.PI) / 180;
  const key = `${sw}|${kind}|${tilt}`;
  if (cache.key === key) return cache;
  const W = 33 + 94 * tilt + 14;                    // wormLen / s
  const { front: Lf, back: Lb } = PREY[kind];
  const z0 = -12, z1 = W + 8;
  const zN = Array.from({ length: NODES }, (_, i) => z0 + (i * (z1 - z0)) / (NODES - 1));
  const R0 = zN.map((z) => profileRJS(z, W));
  const R = R0.slice(), V = new Array(NODES).fill(0);
  const zr = Array.from({ length: LAYERS }, (_, i) => W - (0.8 + i * 3.7));
  const A = new Array(LAYERS).fill(0), AV = new Array(LAYERS).fill(0);
  // body springs: 1.8 Hz, damping 0.22 (the bulge tracks the prey and still overshoots)
  const wB = 2 * Math.PI * 1.8, kB = wB * wB, cB = 2 * 0.22 * wB, kC = 0.55 * kB;
  // hinges: 2.0 Hz, damping 0.28. They open as the prey reaches a layer and stay open while it is in the maw.
  const wH = 2 * Math.PI * 2.0, kH = wH * wH, cH = 2 * 0.28 * wH;
  const dt = 1 / 240, tau = sw * SW_DURATION;
  const steps = Math.round(tau / dt);
  const T = new Array(NODES), F = new Array(NODES);
  let pose = preyPose(0, W, kind);
  for (let n = 0; n < steps; n++) {
    const tt = n * dt;
    pose = preyPose(tt, W, kind);
    const zp = pose.z;
    const gape = easeBand(W + Lf + 70, W + Lf + 8, zp) * (1 - easeBand(W - Lb - 6, W - Lb - 45, zp));
    const inBody = easeBand(W - Lb + 10, W - Lb - 20, zp) * (1 - easeBand(-Lf * 0.2, -Lf - 30, zp));
    for (let i = 0; i < NODES; i++) {
      const z = zN[i];
      // prey envelope + a thick wall, so the hide visibly bulges around the crate
      let t = smax(R0[i], envJS(kind, z - zp) + WALL + 32, 18);
      t += R0[i] * 0.22 * gape * easeBand(W - 50, W - 6, z);
      t -= R0[i] * 0.16 * inBody * Math.exp(-(((z - (zp + Lb + 14)) / 10) ** 2));
      T[i] = t;
    }
    for (let i = 0; i < NODES; i++) {
      const l = i > 0 ? R[i - 1] - R0[i - 1] : 0, r = i < NODES - 1 ? R[i + 1] - R0[i + 1] : 0, c = R[i] - R0[i];
      F[i] = kB * (T[i] - R[i]) - cB * V[i] + kC * (l + r - 2 * c);
    }
    for (let i = 0; i < NODES; i++) { V[i] += F[i] * dt; R[i] += V[i] * dt; }
    for (let i = 0; i < LAYERS; i++) {
      const zri = zr[i], lead = zp - Lf, trail = zp + Lb;
      // 0 while the crate is still in front of the layer, 1 once the nose reaches it,
      // held open until the tail of the crate has passed well down the throat
      const approach = easeBand(zri + 78, zri + 22, lead);
      const hold = 1 - easeBand(zri - 8, zri - 78, trail);
      const open = approach * hold;
      // rim layers flare furthest, past the lip; deeper layers open less, so the stack reads as a trumpet
      const flare = 1.9 * (1 - 0.35 * i / (LAYERS - 1));
      AV[i] += (kH * (flare * open - A[i]) - cH * AV[i]) * dt;
      A[i] += AV[i] * dt;
    }
  }
  if (steps > 0) pose = preyPose(tau, W, kind);
  const chain = new Float32Array(NODES * 4);
  for (let i = 0; i < NODES; i++) chain.set([zN[i], R[i], R[i] / R0[i], i < LAYERS ? A[i] : 0], i * 4);
  const gape = easeBand(W + Lf + 70, W + Lf + 8, pose.z);
  cache = { key, chain, prey: [pose.z, pose.pitch, pose.yaw, gape] };
  return cache;
}

export function swallowOnFrame(ctx) {
  const st = swallowState(ctx.params || {});
  ctx.setUniform('swChain', st.chain);
  ctx.setUniform('swPrey', st.prey);
}

export const swallowAnimation = {
  label: 'Swallow (elastic, 10 s)', duration: SW_DURATION, loop: true,
  update({ elapsed, set }) {
    set('build', 6);
    set('swallow', Math.min(Math.max(elapsed / SW_DURATION, 0.0005), 1));
  },
};

// ---------------------------------------------------------------- GLSL
// globals read by the port's hideParts() / paint(); declared before them
export const SWALLOW_GLOBALS = /* glsl */ `
#ifndef ENGINE_QUALITY
// stand-alone compile (the verification harness declares only his sliders): the swallow is off
const float swallow = 0.0, preyKind = 0.0;
vec4 swChain[${NODES}]; vec4 swPrey;
#endif
float gSwG = 1.0;                       // swallow: radial stretch of the hide at the point (1 = none)
float gSwGap = 0.0;                     // swallow: 1 on stretched skin between plates (set by hideParts)
`;

export const SWALLOW_GLSL = /* glsl */ `
// ================================================================ ELASTIC SWALLOW (swallow > 0 only; see swallow.js)
const float SW_WALL = ${WALL.toFixed(1)};           // membrane thickness (x s, mm)
const float SW_GAP = 1.5;            // prey clearance inside the membrane (x s, mm)
float wormBody(vec3 p, float tSkip);
float mawClip(vec3 p);
vec3 sw_srgbToLinear(vec3 c);

float swSmax(float a, float b, float k) { float h = max(k - abs(a - b), 0.0) / k; return max(a, b) + h * h * k * 0.25; }
float swSmin(float a, float b, float k) { return -swSmax(-a, -b, k); }
float swRoundBox(vec3 p, vec3 b, float r) { vec3 q = abs(p) - (b - r); return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - r; }
float swCapsuleZ(vec3 p, float z0, float z1, float r) { return length(vec3(p.xy, p.z - clamp(p.z, z0, z1))) - r; }

// radial envelope of the prey (s units) at axial offset dz from its centre (>= its cross-section)
float swEnv(float dz) {
  if (preyKind < 0.5) {
    float u = clamp(abs(dz) / 88.0, 0.0, 1.0);
    return 61.0 * (1.0 - u * u * (3.0 - 2.0 * u));
  }
  float eb = sqrt(max(52.0 * 52.0 - square(max(abs(dz) - 6.0, 0.0)), 0.0));
  float eh = sqrt(max(38.0 * 38.0 - square(dz + 56.0), 0.0));
  return max(eb, eh);
}
// prey local frame (s units): centre on the spine at swPrey.x, pitched / yawed while it is loose
vec3 swPreyLocal(vec3 p) {
  vec3 q = (p - vec3(0.0, 0.0, swPrey.x * s)) / s;
  float cp = cos(swPrey.y), sp = sin(swPrey.y), cy = cos(swPrey.z), sy = sin(swPrey.z);
  q = vec3(q.x, cp * q.y + sp * q.z, -sp * q.y + cp * q.z);
  return vec3(cy * q.x - sy * q.z, q.y, sy * q.x + cy * q.z);
}
// prey SDF in s units with a part id (0 hull / fur, 1 tracks / belly, 2 cab glass / eyes, 3 tank / snout)
vec2 swPreyParts(vec3 q) {
  if (preyKind < 0.5) {
    // a tracked crawler / crate: hull, cab at the front top, two tracks, a tank on the back
    float hull = swRoundBox(q - vec3(0.0, -2.0, 0.0), vec3(40.0, 24.0, 50.0), 7.0);
    float cab = swRoundBox(q - vec3(0.0, 28.0, -26.0), vec3(24.0, 12.0, 17.0), 4.0);
    float glass = swRoundBox(q - vec3(0.0, 31.0, -26.0), vec3(25.0, 6.0, 18.0), 2.0);
    vec3 qt = vec3(abs(q.x) - 41.0, q.y + 22.0, q.z);
    float track = swRoundBox(qt, vec3(8.0, 13.0, 48.0), 6.0);
    track += 0.5 * smoothstep(0.3, 0.7, abs(fract(q.z / 5.0) - 0.5) * 2.0);   // tread lugs
    float tank = swCapsuleZ(q - vec3(0.0, 24.0, 0.0), 6.0, 40.0, 12.0);
    vec2 r = vec2(hull, 0.0);
    if (track < r.x) r = vec2(track, 1.0);
    if (cab < r.x) r = vec2(cab, 0.0);
    if (r.y == 0.0 && cab < 0.6 && glass < 0.3) r.y = 2.0;   // the window band round the cab
    if (tank < r.x) r = vec2(tank, 3.0);
    return vec2(min(min(hull, cab), min(track, tank)) * 0.6, r.y);   // (seams / lugs: Lipschitz < 1.6)
  }
  // an animal: a fat capsule body, head, snout and ears
  float body = swCapsuleZ(q * vec3(1.0, 1.08, 1.0), -6.0, 6.0, 52.0) / 1.08;
  vec3 qh = q - vec3(0.0, 6.0, -54.0);
  float head = length(qh) - 26.0;
  float snout = (length((q - vec3(0.0, -2.0, -76.0)) / vec3(12.0, 11.0, 15.0)) - 1.0) * 11.0;
  float ears = length(vec3(abs(q.x) - 11.0, q.y - 30.0, q.z + 58.0)) - 6.5;
  float d = swSmin(swSmin(body, head, 14.0), snout, 8.0);
  d = swSmin(d, ears, 4.0);
  float id = q.y < -30.0 + 6.0 * sin(q.z * 0.1) ? 1.0 : 0.0;
  if (length(vec3(abs(q.x) - 15.0, q.y - 12.0, q.z + 72.0)) < 5.0) id = 2.0;
  if (snout < head && snout < body) id = 3.0;
  return vec2(d * 0.92, id);
}
float swPreyD(vec3 p) { return swPreyParts(swPreyLocal(p)).x * s; }

// stretched body radius (mm) at straight z: spring chain (clamped at its ends), smooth-maxed with prey + wall
float swRw(float z) {
  float zs = z / s;
  float za = swChain[0].x, zb = swChain[${NODES - 1}].x;
  float f = clamp((zs - za) / (zb - za), 0.0, 1.0) * ${(NODES - 1).toFixed(1)};
  int i = int(min(floor(f), ${(NODES - 2).toFixed(1)}));
  float g = mix(swChain[i].z, swChain[i + 1].z, f - float(i));
  return swSmax(g * profileR(z), (swEnv(zs - swPrey.x) + SW_WALL + 32.0) * s, 18.0 * s);
}
// (g, dg/dz per mm)
vec2 swStretch(float z) {
  float h = 2.0 * s;
  float r0 = profileR(z);
  float g = swRw(z) / r0;
  float gp = swRw(z + h) / profileR(z + h), gm = swRw(z - h) / profileR(z - h);
  return vec2(g, (gp - gm) / (2.0 * h));
}

// his spines(), every layer unhinged: rotated (in the r-z half plane) about its root hinge (rw, zr) by swChain[i].w,
// tips folding down and out toward the throat wall. The needle shapes are his needleLayer(), unchanged.
float swSpines(vec3 p) {
  float rr = length(p.xy);
  float aP = atan(p.y, p.x);
  float layers = 1e30;
  for (int i = ENGINE_ZERO; i < 14; i++) {
    float a = swChain[i].w;
    float r1 = rr, z1 = p.z;
    if (abs(a) > 1e-4) {
      float zr = wormLen - (0.8 * s + float(i) * 3.7 * s);
      float rw = funnelR(zr) + 1.2 * s;
      vec2 rel = vec2(rr - rw, p.z - zr);
      float ca = cos(a), sa = sin(a);
      r1 = rw + ca * rel.x + sa * rel.y;
      z1 = zr - sa * rel.x + ca * rel.y;
    }
    float sheetZ = z1 - needleDrop(r1);
    float slopeK = 1.0 / sqrt(1.0 + square(needleSlope(r1)));
    layers = min(layers, needleLayer(float(i), aP, r1, sheetZ, slopeK));
  }
  // not intersected with the closed mouth zone: the hinges swing the needles out past that zone
  return layers;
}

// wormStraight() with the swallow: stretched domain, hinged needles, the membrane hollowed round the prey
float swWormStraight(vec3 p, float tSkip) {
  vec2 st = swStretch(p.z);
  float g = st.x;
  vec3 q = vec3(p.xy / g, p.z);
  float L = max(1.0, 1.0 / g) + length(q.xy) * abs(st.y) / g;
  gSwG = g;
  float tq = tSkip * L;
  float clip = mawClip(q);
  // the closed spine zone does not know about the hinges; the open needles have to be the real layers
  float sp = max(swSpines(q), clip);
  float w = unionRound(wormBody(q, tq), sp, 0.5 * s) / L;
  gSwG = 1.0;
  // the hollow: the prey offset by the clearance (only where the prey is, so the throat closes behind it)
  float cav = swPreyD(p) - SW_GAP * s;
  if (cav < w + 4.0 * s) w = intersectRound(w, -cav, 0.6 * s);
  return w;
}

// the prey in his world frame (mm): the worm's own placement (lean, base, bend), below the plinth clipped away
float swPreyWorld(vec3 p) {
  vec3 wq = p - wormBase;
  float la = radians(lean);
  vec3 rq = vec3(wq.x * cos(la) - wq.z * sin(la), wq.y, wq.z * cos(la) + wq.x * sin(la));
  vec3 sq = unbend(rq);
  float inBend = sq.z > z0 && sq.z < z0 + bendR * tiltRad ? 1.0 : 0.0;
  float fold = inBend > 0.0 ? clamp((bendR + sq.y) / bendR, 0.3, 1.0) : 1.0;
  return max(swPreyD(sq) * fold, -p.z);
}

// paint: the straight point -> stretched domain (sets gSwG for hideParts); returns the cavity mask in .w
vec4 swPaintDomain(vec3 w) {
  float cav = 1.0 - easeBand((SW_GAP + 0.6) * s, (SW_GAP + 4.0) * s, swPreyD(w));
  float g = swStretch(w.z).x;
  gSwG = g;
  gSwGap = 0.0;
  return vec4(w.xy / g, w.z, cav);
}
// Stretched hide (sRGB). Gaps between plates are the same hide, darker. The membrane around the prey is
// inner flesh — a wet, darker hide — and only on the inside of the wall, never a red ring on the lip.
vec3 swSkinColour(vec3 col, vec3 w, float inMaw, float cav) {
  float g = gSwG;
  gSwG = 1.0;
  vec3 gap = col * vec3(0.76, 0.68, 0.58);
  col = mix(col, gap, gSwGap * (1.0 - inMaw) * 0.9);
  float rr = length(w.xy);
  float rad = max(profileR(w.z), 1.0);
  float inside = max(inMaw, 1.0 - easeBand(0.62 * rad, 0.92 * rad, rr));
  vec3 flesh = vec3(0.46, 0.34, 0.27) * (0.82 + 0.18 * wf(w, 6.0 * s));
  return mix(col, flesh, cav * inside);
}

// prey material (linear albedo)
void swPreyMaterial(vec3 hisP, inout Mat m) {
  vec3 wq = hisP - wormBase;
  float la = radians(lean);
  vec3 rq = vec3(wq.x * cos(la) - wq.z * sin(la), wq.y, wq.z * cos(la) + wq.x * sin(la));
  vec3 q = swPreyLocal(unbend(rq));
  float id = swPreyParts(q).y;
  float grime = 0.5 + 0.3 * wf(q, 3.0) + 0.2 * wf(q * vec3(1.0, 4.0, 1.0), 6.0);   // streaky wear
  float dust = easeBand(0.2, 0.9, wf(q + vec3(3.0, 1.0, 7.0), 22.0)) * 0.5 + 0.35 * easeBand(10.0, -30.0, q.y);
  vec3 c;
  m.metal = 0.0; m.spec = 0.04; m.sss = 0.0; m.bump = 0.0;
  if (preyKind < 0.5) {
    float seam = 1.0 - 0.6 * (1.0 - smoothstep(0.2, 0.7, abs(fract(q.z / 16.0 + 0.5) - 0.5) * 16.0));   // panel seams
    if (id < 0.5)      { c = vec3(0.58, 0.40, 0.16) * (0.85 + 0.15 * grime) * seam; m.roughness = 0.6; }   // painted hull
    else if (id < 1.5) { c = vec3(0.10, 0.09, 0.08) * (0.8 + 0.4 * grime); m.roughness = 0.8; m.metal = 0.3; }
    else if (id < 2.5) { c = vec3(0.03, 0.035, 0.04); m.roughness = 0.12; m.spec = 0.06; }
    else               { c = vec3(0.55, 0.55, 0.52) * (0.8 + 0.2 * grime); m.roughness = 0.45; m.metal = 0.6; }
    c = mix(c, vec3(0.80, 0.64, 0.44), dust * (id > 1.5 && id < 2.5 ? 0.2 : 0.75));
  } else {
    float stripe = easeBand(0.3, 0.8, sin(q.z * 0.35 + 2.0 * wf(q, 20.0)) * easeBand(10.0, 40.0, q.y));
    c = vec3(0.60, 0.42, 0.25) * (0.75 + 0.25 * grime) * (1.0 - 0.45 * stripe);
    if (id > 0.5 && id < 1.5) c = vec3(0.80, 0.70, 0.55);
    if (id > 1.5 && id < 2.5) { c = vec3(0.02); m.roughness = 0.1; m.spec = 0.05; }
    else m.roughness = 0.95;
    if (id > 2.5) c = vec3(0.45, 0.30, 0.24);
    c = mix(c, vec3(0.80, 0.64, 0.44), 0.4 * dust);
  }
  m.albedo = sw_srgbToLinear(clamp(c, 0.0, 1.0));
}
`;
