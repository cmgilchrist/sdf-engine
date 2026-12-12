// GLSL ES 3.00 sources of the WebGL2 GPGPU fluid (engine/fluid/fluid.js assembles and runs them).
//
// Data layout
//   particles   PW x PH texels, index = y * PW + x
//     P  (rgba32f)  xyz world position (m), w state: >= 0 age (s) alive, -1 dead, -2 deposit -> heightfield pending,
//                   -3 deposit -> film pending
//     V  (rgba32f)  xyz velocity (m/s), w normalised density rho* (1 = rest; -1 marks "born from the pool this frame")
//     C0..C2        columns of the APIC affine matrix (1/s)                                   [MLS-MPM only]
//   grid        nx x ny x nz nodes in a 2D atlas of nz tiles (tilesX per row); node (i, j, k) is texel
//               (i + (k % tilesX) * nx, j + (k / tilesX) * ny). Particles stay >= 2 nodes inside, so 3x3 splats never
//               cross a tile edge.
//   heightfield hx x hz texels over the domain's XZ rectangle: depth h, terrain b, pipe fluxes
//   film        grid-resolution atlas: r thickness (m), a wetness
// The scene's signed distance field is compiled INTO the particle / film / terrain shaders (fluidSdf below), so particles
// collide with exactly the field the renderer marches.

const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;

// uniforms + helpers shared by every pass
export const COMMON = /* glsl */ `
uniform vec3 uBMin;        // domain min corner (m)
uniform float uDx;         // grid cell (m)
uniform ivec3 uN;          // grid nodes
uniform int uTilesX;
uniform ivec2 uPSize;      // particle texture size
uniform float uDt;         // substep (s)
uniform float uPpc;        // particles per cell at rest density
uniform int uFrame;
#define ZERO min(uFrame, 0)
ivec2 atlasTexel(ivec3 n) { return ivec2(n.x + (n.z % uTilesX) * uN.x, n.y + (n.z / uTilesX) * uN.y); }
ivec3 atlasNode(ivec2 t) { ivec2 tile = t / uN.xy; return ivec3(t - tile * uN.xy, tile.x + tile.y * uTilesX); }
// trilinear atlas lookup at node coordinates g (2 bilinear taps; the texture must be LINEAR)
vec4 atlasLinear(sampler2D tex, vec3 g) {
  g = clamp(g, vec3(0.0), vec3(uN) - 1.0);
  float z0 = floor(g.z), fz = g.z - z0;
  int k0 = int(z0), k1 = min(k0 + 1, uN.z - 1);
  vec2 inv = 1.0 / vec2(textureSize(tex, 0));
  vec2 a = (g.xy + 0.5 + vec2(float(k0 % uTilesX) * float(uN.x), float(k0 / uTilesX) * float(uN.y))) * inv;
  vec2 b = (g.xy + 0.5 + vec2(float(k1 % uTilesX) * float(uN.x), float(k1 / uTilesX) * float(uN.y))) * inv;
  return mix(texture(tex, a), texture(tex, b), fz);
}
uint pcg(uint v) { uint s = v * 747796405u + 2891336453u; uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u; return (w >> 22u) ^ w; }
float rnd(inout uint s) { s = pcg(s); return float(s >> 8u) / 16777216.0; }
`;

// quadratic B-spline weights of the 3 nodes base..base+2 around fx = g - base (g in node units)
const BSPLINE = /* glsl */ `
void bspline(vec3 fx, out vec3 w0, out vec3 w1, out vec3 w2) {
  w0 = 0.5 * (1.5 - fx) * (1.5 - fx); w1 = 0.75 - (fx - 1.0) * (fx - 1.0); w2 = 0.5 * (fx - 0.5) * (fx - 0.5);
}
`;

// ---------------------------------------------------------------- MLS-MPM: particle -> grid scatter
// One GL_POINTS draw, 3 instances (z slices), point size 3: each particle adds to its 3x3x3 nodes with additive
// blending. rgb = momentum per unit particle mass (APIC + pressure / viscosity stress), a = mass.
export const P2G_VS = HEAD + COMMON + /* glsl */ `
uniform sampler2D uP, uV, uC0, uC1, uC2;
uniform float uStiff;      // c^2 (m^2/s^2) of the weakly compressible equation of state
uniform float uVisc;       // kinematic viscosity (m^2/s)
uniform int uMode;         // 0 simulation transfer, 1 render splat (density, aeration)
uniform float uAerSpeed;   // speed (m/s) above which spray counts as aerated
uniform float uDropBoost;  // render splat: largest weight boost of an isolated particle
uniform float uSimPpc;     // render splat: particles per SIMULATION cell at rest (uPpc / uDx / uN describe the render volume there)
uniform float uStretch;    // render splat: the two half-weight copies sit at +-velocity * uStretch (s)
flat out vec3 vG; flat out vec3 vVel; flat out vec3 vA0; flat out vec3 vA1; flat out vec3 vA2; flat out vec2 vTile; flat out float vK; flat out float vAer;
void main() {
  ivec2 tc = ivec2(gl_VertexID % uPSize.x, gl_VertexID / uPSize.x);
  vec4 P = texelFetch(uP, tc, 0);
  if (P.w < 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 1.0; return; }
  vec4 V = texelFetch(uV, tc, 0);
  vec3 g = (P.xyz - uBMin) / uDx;
  int inst = gl_InstanceID;
  if (uMode == 1) {
    // cheap anisotropic kernel: two half-weight copies along the velocity turn fast jets and droplets into streaks
    g += V.xyz * (uStretch / uDx) * (inst < 3 ? -1.0 : 1.0);
    g = clamp(g, vec3(1.5), vec3(uN) - 2.5);
    inst = inst % 3;
  }
  vec3 base = floor(g - 0.5);
  int k = int(base.z) + inst;
  vG = g; vVel = V.xyz; vK = float(k);
  float rho = V.w < 0.0 ? 1.0 : max(V.w, 0.2);
  if (uMode == 0) {
    mat3 C = mat3(texelFetch(uC0, tc, 0).xyz, texelFetch(uC1, tc, 0).xyz, texelFetch(uC2, tc, 0).xyz);
    float pr = uStiff * max(rho - 1.0, 0.0);
    mat3 A = C + (uDt * 4.0 / (uDx * uDx) / rho) * (mat3(pr) - uVisc * (C + transpose(C)));
    vA0 = A[0]; vA1 = A[1]; vA2 = A[2];
    vAer = 0.0;
  } else {
    // aeration: isolated, fast spray reads as foam
    vAer = clamp(1.0 - rho, 0.0, 1.0) * 0.5 + clamp(length(V.xyz) / uAerSpeed - 0.6, 0.0, 1.0) * 0.5;
    // lone droplets would vanish below the iso level: sparse particles splat heavier so a single drop still shows
    // (a lone particle reads rho * ppc ~ 0.3, a pair ~ 0.6, a clump > 1.2)
    vA0 = vec3(0.5 * mix(uDropBoost, 1.0, smoothstep(0.4, 1.4, (V.w < 0.0 ? 1.0 : V.w) * uSimPpc)), 0.0, 0.0); vA1 = vA2 = vec3(0.0);
  }
  vec2 tile = vec2(float(k % uTilesX) * float(uN.x), float(k / uTilesX) * float(uN.y));
  vTile = tile;
  vec2 size = vec2(uN.xy) * vec2(float(uTilesX), float((uN.z + uTilesX - 1) / uTilesX));
  gl_Position = vec4((base.xy + 1.5 + tile) / size * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = 3.0;
}`;
export const P2G_FS = HEAD + COMMON + BSPLINE + /* glsl */ `
uniform int uMode;
flat in vec3 vG; flat in vec3 vVel; flat in vec3 vA0; flat in vec3 vA1; flat in vec3 vA2; flat in vec2 vTile; flat in float vK; flat in float vAer;
out vec4 o;
void main() {
  vec3 node = vec3(floor(gl_FragCoord.xy) - vTile, vK);
  vec3 base = floor(vG - 0.5);
  vec3 r = node - base;                       // 0..2 per axis
  if (any(lessThan(r, vec3(-0.5))) || any(greaterThan(r, vec3(2.5)))) discard;
  vec3 w0, w1, w2; bspline(vG - base, w0, w1, w2);
  vec3 wv = mix(mix(w0, w1, step(0.5, r)), w2, step(1.5, r));
  float w = wv.x * wv.y * wv.z;
  if (uMode == 1) { w *= vA0.x; o = vec4(w, w * vAer, w * length(vVel), 0.0); return; }
  vec3 d = (node - vG) * uDx;
  o = vec4(w * (vVel + mat3(vA0, vA1, vA2) * d), w);
}`;

// ---------------------------------------------------------------- MLS-MPM: grid update (momentum -> velocity, gravity, walls)
export const GRID_FS = HEAD + COMMON + /* glsl */ `
uniform sampler2D uRaw;
uniform vec3 uGravity;
out vec4 o;
void main() {
  ivec2 t = ivec2(gl_FragCoord.xy);
  vec4 raw = texelFetch(uRaw, t, 0);
  if (raw.w < 1e-6) { o = vec4(0.0); return; }
  vec3 v = raw.xyz / raw.w + uGravity * uDt;
  ivec3 n = atlasNode(t);
  // closed domain box: no flow through the outer two node layers
  if (n.x < 2) v.x = max(v.x, 0.0); if (n.x > uN.x - 3) v.x = min(v.x, 0.0);
  if (n.y < 2) v.y = max(v.y, 0.0); if (n.y > uN.y - 3) v.y = min(v.y, 0.0);
  if (n.z < 2) v.z = max(v.z, 0.0); if (n.z > uN.z - 3) v.z = min(v.z, 0.0);
  o = vec4(v, raw.w);
}`;

// ---------------------------------------------------------------- shared particle logic: emitters, collision, conversion
// The includer defines fluidSdf(p) / fluidSdfVel(p) (the scene field) before this chunk.
export const PARTICLE_COMMON = /* glsl */ `
#define MAX_EMIT 8
uniform int uEmitCount;
uniform vec4 uEmPos[MAX_EMIT];      // xyz exit centre, w exit radius
uniform vec4 uEmDir[MAX_EMIT];      // xyz unit direction, w speed
uniform vec4 uEmRange[MAX_EMIT];    // x first particle index of this step's ring range, y count, z spread (rad), w unused
uniform vec4 uEmCarrier[MAX_EMIT];  // xyz velocity of the emitter's link, w fan angle (0 = jet)
uniform vec2 uSplashRange;          // ring range (first, count) offered to pool -> particle splashes
uniform float uRadius;              // particle collision radius (m)
uniform float uRestitution, uFriction;
uniform float uMaxSpeed, uMaxAge;
uniform vec3 uBMax;
uniform float uClear;               // 1 on the first substep of a frame: pending deposits become dead
uniform float uSettleSpeed;         // below this speed a particle resting on a surface joins the heightfield / film
uniform float uAbsorb;              // chance per second that a moving particle in contact with a surface joins it
uniform float uSettleRate;          // chance per second once it moves slower than uSettleSpeed
uniform float uWallAbsorb;          // chance per second on steep surfaces (becomes film)
uniform float uDrag;                // 1/s: tangential no-slip relaxation toward MOVING solids
uniform float uSpray;               // random break-up of entrained liquid, as a fraction of the solid's surface speed
uniform float uSplashSpeed;         // pool impacts faster than this may bounce (splash) instead of merging
uniform float uSplashChance;
// heightfield (pool) state: r depth h, g terrain height b, b impact speed (smoothed)
uniform sampler2D uHf;
uniform vec4 uHfRect;               // xz min, xz size (m)
uniform float uHfOn, uFilmOn;
uniform float uHfMin;               // pool depth (m) that counts as standing liquid
uniform float uPVol;                // liquid volume of one particle (m^3)
uniform float uHfCell;              // heightfield texel size (m)

vec3 fluidSdfNormal(vec3 p, float e) {
  const vec2 k = vec2(1.0, -1.0);
  return normalize(k.xyy * fluidSdf(p + k.xyy * e) + k.yyx * fluidSdf(p + k.yyx * e) + k.yxy * fluidSdf(p + k.yxy * e) + k.xxx * fluidSdf(p + k.xxx * e));
}
vec3 perp(vec3 d) { return normalize(abs(d.y) < 0.9 ? cross(d, vec3(0.0, 1.0, 0.0)) : cross(d, vec3(1.0, 0.0, 0.0))); }

// ring-buffer emission: true if particle idx is (re)born this step
bool fluidSpawn(int idx, inout vec3 p, inout vec3 v, inout uint seed) {
  int total = uPSize.x * uPSize.y;
  for (int e = ZERO; e < uEmitCount; e++) {
    int rel = (idx - int(uEmRange[e].x) + total) % total;
    if (rel >= int(uEmRange[e].y)) continue;
    vec3 d = uEmDir[e].xyz, a = perp(d), b = cross(d, a);
    float r = uEmPos[e].w * sqrt(rnd(seed)), th = 6.2831853 * rnd(seed);
    float sp = uEmRange[e].z;
    vec3 dir = normalize(d + (a * cos(th) + b * sin(th)) * (r / max(uEmPos[e].w, 1e-6)) * sp + (a * (rnd(seed) - 0.5) + b * (rnd(seed) - 0.5)) * sp);
    v = dir * uEmDir[e].w + uEmCarrier[e].xyz;
    // stagger along the stream so one step's particles fill the gap to the previous step's
    p = uEmPos[e].xyz + d * (uRadius * 1.5 + uEmPos[e].w) + (a * cos(th) + b * sin(th)) * r + v * uDt * rnd(seed);
    float fan = uEmCarrier[e].w;
    if (fan > 0.0) {
      // fan emitter: a ring of radius w around the axis d throws droplets outward, up to fan rad above its plane
      vec3 radial = a * cos(th) + b * sin(th);
      float el = mix(-0.1, fan, rnd(seed));
      v = normalize(radial * cos(el) + d * sin(el)) * uEmDir[e].w * mix(0.7, 1.0, rnd(seed)) + uEmCarrier[e].xyz;
      p = uEmPos[e].xyz + radial * uEmPos[e].w + v * uDt * rnd(seed);
    }
    return true;
  }
  return false;
}

// pool -> particle: a dead ring slot looks at a few random heightfield texels and is ejected from the strongest impact
bool fluidSplashBirth(int idx, inout vec3 p, inout vec3 v, inout uint seed) {
  if (uHfOn < 0.5) return false;
  int total = uPSize.x * uPSize.y;
  int rel = (idx - int(uSplashRange.x) + total) % total;
  if (rel >= int(uSplashRange.y)) return false;
  vec3 best = vec3(0.0); vec2 bestUv = vec2(0.0);
  for (int s = ZERO; s < 6; s++) {
    vec2 uv = vec2(rnd(seed), rnd(seed));
    vec3 h = texture(uHf, uv).rgb;
    if (h.b > best.b && h.r > uHfMin + 2.0 * uPVol / (uHfCell * uHfCell)) { best = h; bestUv = uv; }
  }
  if (best.b < uSplashSpeed * 0.75 || rnd(seed) > uSplashChance) return false;
  p = vec3(uHfRect.x + bestUv.x * uHfRect.z, best.g + best.r + uRadius, uHfRect.y + bestUv.y * uHfRect.w);
  float th = 6.2831853 * rnd(seed);
  v = vec3(cos(th), 0.0, sin(th)) * best.b * (0.15 + 0.35 * rnd(seed)) + vec3(0.0, best.b * (0.25 + 0.3 * rnd(seed)), 0.0);
  return true;
}

// collision with the scene field + domain box, then conversion into the heightfield / film. state: age or -2 / -3
void fluidCollide(inout vec3 p, inout vec3 v, inout float state, inout uint seed) {
  float d = fluidSdf(p);
  bool contact = false; vec3 n = vec3(0.0, 1.0, 0.0);
  if (d < uRadius * 1.5) {
    n = fluidSdfNormal(p, uRadius * 0.5);
    if (d < uRadius) {
      contact = true;
      p += n * (uRadius - d);
      vec3 vs = fluidSdfVel(p);
      vec3 vr = v - vs;
      float vn = dot(vr, n);
      if (vn < 0.0) {
        vec3 vt = vr - vn * n;
        float lt = length(vt);
        vt *= max(0.0, 1.0 - uFriction * (-vn) / max(lt, 1e-5));     // Coulomb friction
        vr = vt - uRestitution * vn * n;
      }
      // moving solids entrain the liquid they touch (no-slip relaxation): a spinning tool flings it off tangentially
      float moving = smoothstep(0.05, 0.5, length(vs));
      if (moving > 0.0) {
        float k = (1.0 - exp(-uDrag * uDt)) * moving;
        vec3 vt = vr - dot(vr, n) * n;
        vr -= vt * k;
        // ... and breaks it up: the thrown liquid leaves as a fan of spray, not as one rope
        vr += (vec3(rnd(seed), rnd(seed), rnd(seed)) - 0.5) * (2.0 * uSpray * k * length(vs));
      }
      v = vr + vs;
    }
  }
  // domain box (particles stay 2 nodes inside so splats never leave their tile)
  vec3 lo = uBMin + 2.05 * uDx, hi = uBMax - 2.05 * uDx;
  if (p.x < lo.x) { p.x = lo.x; v.x = max(v.x, 0.0); } if (p.x > hi.x) { p.x = hi.x; v.x = min(v.x, 0.0); }
  if (p.z < lo.z) { p.z = lo.z; v.z = max(v.z, 0.0); } if (p.z > hi.z) { p.z = hi.z; v.z = min(v.z, 0.0); }
  if (p.y > hi.y) { p.y = hi.y; v.y = min(v.y, 0.0); }
  if (p.y < lo.y) { p.y = lo.y; v.y = max(v.y, 0.0); contact = true; n = vec3(0.0, 1.0, 0.0); }
  float sp = length(v);
  if (sp > uMaxSpeed) v *= uMaxSpeed / sp;
  // ---- conversion into the heightfield / film. Rates, not thresholds: a jet's stagnation zone is slow but must stay
  // particles long enough to be pushed out sideways; the heightfield only takes liquid that has spread and calmed.
  bool inPool = false, onTerrain = false;
  if (uHfOn > 0.5) {
    vec3 h = texture(uHf, (p.xz - uHfRect.xy) / uHfRect.zw).rgb;
    float surf = h.g + h.r;
    inPool = h.r > uHfMin && p.y < surf + uRadius * 0.5;
    onTerrain = n.y > 0.6 && p.y < surf + 3.0 * uRadius;
    // plunging below a pool's surface: bounce back up as a splash, or merge
    if (inPool && p.y < surf - uRadius && v.y < 0.0) {
      if (sp > uSplashSpeed && rnd(seed) < uSplashChance) {
        float th = 6.2831853 * rnd(seed);
        v = vec3(v.x * 0.4 + cos(th) * sp * 0.25, -v.y * 0.35, v.z * 0.4 + sin(th) * sp * 0.25);
        p.y = surf + uRadius * 0.6;
      } else { state = -2.0; return; }
    }
  }
  if (contact || inPool) {
    // spray that reaches a steep surface (a wall, a window) mostly sticks and continues as film
    bool steep = contact && abs(n.y) < 0.5 && uFilmOn > 0.5;
    float rate = sp < uSettleSpeed ? uSettleRate : (steep ? uWallAbsorb : (inPool && sp < uSplashSpeed ? uSettleRate * 0.4 : uAbsorb));
    if (rnd(seed) < rate * uDt) {
      // the heightfield only holds what lies on its terrain; anything else (walls, the top of a moving part) is film
      if (inPool || (contact && onTerrain)) state = -2.0;
      else if (uFilmOn > 0.5) state = -3.0;
      else if (sp < uSettleSpeed) state = -1.0;
    }
  }
}
`;

// ---------------------------------------------------------------- MLS-MPM: grid -> particle, advect, collide, emit
export const makeG2P = (collider) => HEAD + COMMON + BSPLINE + collider + PARTICLE_COMMON + /* glsl */ `
uniform sampler2D uP, uV, uGrid;
layout(location = 0) out vec4 oP; layout(location = 1) out vec4 oV;
layout(location = 2) out vec4 oC0; layout(location = 3) out vec4 oC1; layout(location = 4) out vec4 oC2;
void main() {
  ivec2 tc = ivec2(gl_FragCoord.xy);
  int idx = tc.y * uPSize.x + tc.x;
  vec4 P = texelFetch(uP, tc, 0), V = texelFetch(uV, tc, 0);
  uint seed = pcg(uint(idx) ^ pcg(uint(uFrame) * 2654435761u));
  oC0 = oC1 = oC2 = vec4(0.0);
  vec3 p = P.xyz, v = V.xyz;
  if (fluidSpawn(idx, p, v, seed)) { oP = vec4(p, 0.0); oV = vec4(v, 1.0); return; }
  if (P.w < 0.0) {
    float st = (P.w < -1.5 && uClear > 0.5) ? -1.0 : P.w;
    if (st > -1.5 && fluidSplashBirth(idx, p, v, seed)) { oP = vec4(p, 0.0); oV = vec4(v, -1.0); return; }
    oP = vec4(P.xyz, st); oV = V; return;
  }
  // ---- gather (APIC): velocity, affine matrix, density
  vec3 g = (p - uBMin) / uDx;
  vec3 base = floor(g - 0.5);
  vec3 w0, w1, w2; bspline(g - base, w0, w1, w2);
  vec3 nv = vec3(0.0); mat3 B = mat3(0.0); float mass = 0.0;
  for (int k = ZERO; k < 3; k++) for (int j = ZERO; j < 3; j++) for (int i = ZERO; i < 3; i++) {
    vec3 off = vec3(float(i), float(j), float(k));
    float w = (i == 0 ? w0.x : i == 1 ? w1.x : w2.x) * (j == 0 ? w0.y : j == 1 ? w1.y : w2.y) * (k == 0 ? w0.z : k == 1 ? w1.z : w2.z);
    vec4 gv = texelFetch(uGrid, atlasTexel(ivec3(base + off)), 0);
    vec3 d = (base + off - g) * uDx;
    nv += w * gv.xyz;
    B += w * outerProduct(gv.xyz, d);
    mass += w * gv.w;
  }
  mat3 C = B * (4.0 / (uDx * uDx));
  v = nv;
  p += v * uDt;
  float state = P.w + uDt;
  fluidCollide(p, v, state, seed);
  if (state >= 0.0 && state > uMaxAge) state = -1.0;
  float rho = mass / uPpc;
  // the pool-born marker survives until the frame's deposit pass has seen it
  oP = vec4(p, state); oV = vec4(v, (V.w < 0.0 && uClear < 0.5) ? -1.0 : rho);
  oC0 = vec4(C[0], 0.0); oC1 = vec4(C[1], 0.0); oC2 = vec4(C[2], 0.0);
}`;

// ---------------------------------------------------------------- PBF (position based fluids): the SPH baseline
// Neighbour grid: cell = kernel radius h / 2; one GL_POINTS draw writes (index + 1) into channel (index % 4) of its cell
// with MAX blending, so a cell keeps up to 4 particles (one per residue class; a 5th or a residue clash is dropped for
// this step: a stochastic neighbour list). Searches read 5x5x5 cells.
export const PBF_GRID_VS = HEAD + COMMON + /* glsl */ `
uniform sampler2D uP;
uniform float uCell;       // neighbour cell size (m)
uniform ivec3 uCN; uniform int uCTilesX;
flat out vec4 vId;
void main() {
  ivec2 tc = ivec2(gl_VertexID % uPSize.x, gl_VertexID / uPSize.x);
  vec4 P = texelFetch(uP, tc, 0);
  if (P.w < 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 1.0; return; }
  ivec3 c = clamp(ivec3(floor((P.xyz - uBMin) / uCell)), ivec3(0), uCN - 1);
  vec2 size = vec2(uCN.xy) * vec2(float(uCTilesX), float((uCN.z + uCTilesX - 1) / uCTilesX));
  vec2 t = vec2(float(c.x + (c.z % uCTilesX) * uCN.x), float(c.y + (c.z / uCTilesX) * uCN.y)) + 0.5;
  gl_Position = vec4(t / size * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = 1.0;
  vId = vec4(0.0); vId[gl_VertexID & 3] = float(gl_VertexID + 1);
}`;
export const PBF_GRID_FS = HEAD + /* glsl */ `
flat in vec4 vId; out vec4 o;
void main() { o = vId; }`;

const PBF_COMMON = /* glsl */ `
uniform sampler2D uCells;
uniform float uCell; uniform ivec3 uCN; uniform int uCTilesX;
uniform float uH;          // kernel radius (m)
uniform float uRho0;       // rest number density (1/m^3)
float wPoly6(float r2) { float h2 = uH * uH; if (r2 >= h2) return 0.0; float x = h2 - r2; return 315.0 / (64.0 * 3.14159265 * pow(uH, 9.0)) * x * x * x; }
vec3 wSpikyGrad(vec3 r, float l) { if (l >= uH || l < 1e-7) return vec3(0.0); float x = uH - l; return -45.0 / (3.14159265 * pow(uH, 6.0)) * x * x * (r / l); }
ivec2 cellTexel(ivec3 c) { return ivec2(c.x + (c.z % uCTilesX) * uCN.x, c.y + (c.z / uCTilesX) * uCN.y); }
`;

// predict: emit, gravity, x* = x + v dt (pass 1); writes predicted position (w = state) and velocity
export const makePbfPredict = (collider) => HEAD + COMMON + collider + PARTICLE_COMMON + /* glsl */ `
uniform sampler2D uP, uV;
uniform vec3 uGravity;
layout(location = 0) out vec4 oP; layout(location = 1) out vec4 oV;
void main() {
  ivec2 tc = ivec2(gl_FragCoord.xy);
  int idx = tc.y * uPSize.x + tc.x;
  vec4 P = texelFetch(uP, tc, 0), V = texelFetch(uV, tc, 0);
  uint seed = pcg(uint(idx) ^ pcg(uint(uFrame) * 2654435761u));
  vec3 p = P.xyz, v = V.xyz;
  if (fluidSpawn(idx, p, v, seed)) { oP = vec4(p, 0.0); oV = vec4(v, 1.0); return; }
  if (P.w < 0.0) {
    float st = (P.w < -1.5 && uClear > 0.5) ? -1.0 : P.w;
    if (st > -1.5 && fluidSplashBirth(idx, p, v, seed)) { oP = vec4(p, 0.0); oV = vec4(v, -1.0); return; }
    oP = vec4(P.xyz, st); oV = V; return;
  }
  v += uGravity * uDt;
  oP = vec4(p + v * uDt, P.w); oV = vec4(v, V.w);
}`;

// lambda: density constraint multiplier per particle (Macklin & Mueller 2013), gathered over the 5x5x5 cells
export const PBF_LAMBDA_FS = HEAD + COMMON + PBF_COMMON + /* glsl */ `
uniform sampler2D uP;
uniform float uRelaxEps;
out vec4 o;
void main() {
  ivec2 tc = ivec2(gl_FragCoord.xy);
  int idx = tc.y * uPSize.x + tc.x;
  vec4 P = texelFetch(uP, tc, 0);
  if (P.w < 0.0) { o = vec4(0.0); return; }
  ivec3 c0 = ivec3(floor((P.xyz - uBMin) / uCell));
  float rho = wPoly6(0.0); vec3 gi = vec3(0.0); float sum = 0.0;
  for (int z = ZERO - 2; z <= 2; z++) for (int y = ZERO - 2; y <= 2; y++) for (int x = ZERO - 2; x <= 2; x++) {
    ivec3 c = c0 + ivec3(x, y, z);
    if (any(lessThan(c, ivec3(0))) || any(greaterThanEqual(c, uCN))) continue;
    vec4 ids = texelFetch(uCells, cellTexel(c), 0);
    for (int s = ZERO; s < 4; s++) {
      int j = int(ids[s]) - 1;
      if (j < 0 || j == idx) continue;
      vec3 r = P.xyz - texelFetch(uP, ivec2(j % uPSize.x, j / uPSize.x), 0).xyz;
      float l = length(r);
      if (l >= uH) continue;
      rho += wPoly6(l * l);
      vec3 gr = wSpikyGrad(r, l) / uRho0;
      gi += gr; sum += dot(gr, gr);
    }
  }
  float Cd = max(rho / uRho0 - 1.0, 0.0);          // one-sided: no tensile clumping at the free surface
  o = vec4(-Cd / (sum + dot(gi, gi) + uRelaxEps), rho / uRho0, 0.0, 0.0);
}`;

// delta: position correction from the lambdas (+ artificial pressure), then collision against the scene field
export const makePbfDelta = (collider) => HEAD + COMMON + PBF_COMMON + collider + PARTICLE_COMMON + /* glsl */ `
uniform sampler2D uP, uV, uL, uP0;
uniform float uLast;       // 1 on the last solver iteration: derive velocity, convert, age
uniform float uXsph;       // XSPH viscosity (0..1)
uniform float uScorr;      // artificial pressure strength (m^2)
layout(location = 0) out vec4 oP; layout(location = 1) out vec4 oV;
void main() {
  ivec2 tc = ivec2(gl_FragCoord.xy);
  int idx = tc.y * uPSize.x + tc.x;
  vec4 P = texelFetch(uP, tc, 0), V = texelFetch(uV, tc, 0);
  if (P.w < 0.0) { oP = P; oV = V; return; }
  uint seed = pcg(uint(idx) ^ pcg(uint(uFrame) * 2654435761u + 77u));
  vec2 Li = texelFetch(uL, tc, 0).xy;
  ivec3 c0 = ivec3(floor((P.xyz - uBMin) / uCell));
  vec3 dp = vec3(0.0), vx = vec3(0.0); float wsum = 0.0;
  float wq = wPoly6(0.04 * uH * uH);
  for (int z = ZERO - 2; z <= 2; z++) for (int y = ZERO - 2; y <= 2; y++) for (int x = ZERO - 2; x <= 2; x++) {
    ivec3 c = c0 + ivec3(x, y, z);
    if (any(lessThan(c, ivec3(0))) || any(greaterThanEqual(c, uCN))) continue;
    vec4 ids = texelFetch(uCells, cellTexel(c), 0);
    for (int s = ZERO; s < 4; s++) {
      int j = int(ids[s]) - 1;
      if (j < 0 || j == idx) continue;
      ivec2 tj = ivec2(j % uPSize.x, j / uPSize.x);
      vec3 r = P.xyz - texelFetch(uP, tj, 0).xyz;
      float l = length(r);
      if (l >= uH) continue;
      float w = wPoly6(l * l);
      float q = w / wq; float scorr = -uScorr * q * q * q * q;        // artificial pressure against pairing
      dp += (Li.x + texelFetch(uL, tj, 0).x + scorr) * wSpikyGrad(r, l);
      if (uLast > 0.5) { vx += (texelFetch(uV, tj, 0).xyz - V.xyz) * w; wsum += w; }
    }
  }
  vec3 p = P.xyz + dp / uRho0;
  if (uLast < 0.5) {
    // keep predicted positions out of the solids during the iterations
    float d = fluidSdf(p);
    if (d < uRadius) p += fluidSdfNormal(p, uRadius * 0.5) * (uRadius - d);
    p = clamp(p, uBMin + 2.05 * uDx, uBMax - 2.05 * uDx);
    oP = vec4(p, P.w); oV = V; return;
  }
  vec3 p0 = texelFetch(uP0, tc, 0).xyz;
  // a particle born this step keeps its emission velocity (its slot's previous position is unrelated)
  vec3 v = P.w == 0.0 ? V.xyz : (p - p0) / uDt;
  if (wsum > 0.0) v += uXsph * vx / wsum;
  float state = P.w + uDt;
  fluidCollide(p, v, state, seed);
  if (state >= 0.0 && state > uMaxAge) state = -1.0;
  oP = vec4(p, state); oV = vec4(v, (V.w < 0.0 && uClear < 0.5) ? -1.0 : Li.y);
}`;

// ---------------------------------------------------------------- render volume: smooth the splat, coarse occupancy
// out: r = smoothed density rho* (1 = rest) + the film sheet, g = aeration (0..1), b = speed (m/s), a = the particles'
// density alone (shadows are cast by the particle liquid only: a sheet does not shade the wall it lies on)
// Film sheet: where the thin film is thick (a draining wall, a wet top face) or particle liquid runs along the surface
// (the film's flow cover) the surface is covered by a continuous layer of liquid. The film atlas (simulation grid)
// holds the thickness, the cover (b) and the distance band of each node (g: 1 at the surface, 0 at 1.8 dx), so the sheet is a density that crosses the iso level uSheet * (film
// thickness / cap) above the surface and ramps over 2 render cells (the march never steps over it). It adds to the
// particles' density: the beads that run down a wet face become ripples of one sheet instead of separate blobs.
export const SMOOTH_FS = HEAD + COMMON + /* glsl */ `
uniform sampler2D uSplat, uFilm;
uniform float uSheet;      // sheet height (m) above the surface where the film is at its cap; 0 = no sheet
uniform float uFilmMax, uIso, uFDx; uniform ivec3 uFN; uniform int uFTilesX;
out vec4 o;
vec4 filmAt(vec3 g) {
  g = clamp(g, vec3(0.0), vec3(uFN) - 1.0);
  float z0 = floor(g.z), fz = g.z - z0; int k0 = int(z0), k1 = min(k0 + 1, uFN.z - 1);
  vec2 inv = 1.0 / vec2(textureSize(uFilm, 0));
  vec2 a = (g.xy + 0.5 + vec2(float(k0 % uFTilesX) * float(uFN.x), float(k0 / uFTilesX) * float(uFN.y))) * inv;
  vec2 b = (g.xy + 0.5 + vec2(float(k1 % uFTilesX) * float(uFN.x), float(k1 / uFTilesX) * float(uFN.y))) * inv;
  return mix(texture(uFilm, a), texture(uFilm, b), fz);
}
void main() {
  ivec2 t = ivec2(gl_FragCoord.xy);
  vec3 g = vec3(atlasNode(t));
  if (int(g.z) >= uN.z) { o = vec4(0.0); return; }
  // 3x3x3 tent filter: 4 bilinear taps per slice, slices weighted 1 2 1. Fully filtered (no raw share): the splat's
  // cell is the render volume's, so thin jets survive and the particle bumps are evened out.
  vec4 s = vec4(0.0);
  for (int k = ZERO - 1; k <= 1; k++) {
    float wk = k == 0 ? 0.5 : 0.25;
    vec3 q = g + vec3(0.0, 0.0, float(k));
    s += wk * 0.25 * (atlasLinear(uSplat, q + vec3(0.5, 0.5, 0.0)) + atlasLinear(uSplat, q + vec3(-0.5, 0.5, 0.0))
                    + atlasLinear(uSplat, q + vec3(0.5, -0.5, 0.0)) + atlasLinear(uSplat, q + vec3(-0.5, -0.5, 0.0)));
  }
  float m = max(s.r, 1e-5), rho = s.r / uPpc, sheet = 0.0;
  if (uSheet > 0.0) {
    vec4 f = filmAt(g * (uDx / uFDx));
    float tn = max(smoothstep(0.25, 0.85, f.r / uFilmMax), f.b);
    if (tn > 0.0 && f.g > 0.0) {
      float d = (1.0 - f.g) * 1.8 * uFDx;      // distance to the surface (m)
      sheet = uIso * smoothstep(0.0, 0.3, tn) * clamp((uSheet * tn - d) / (2.0 * uDx) + 1.0, 0.0, 2.0);
    }
  }
  o = vec4(rho + sheet, clamp(s.g / m, 0.0, 1.0), s.b / m, rho);
}`;
// Distance to the particle liquid (shadow / AO rays): a separable squared-distance transform on a grid of 2 dx cells,
// uRadius cells far. Pass 0 seeds the cells that hold any particle density (squared distance 0, else far); passes 1-3
// take min(d2(x + i) + i^2) along x, y, z; the last one writes metres. Sampled trilinearly by the renderer: a smooth
// field, no cell of it shows in the shading.
export const DIST_FS = HEAD + COMMON + /* glsl */ `
uniform sampler2D uSrc;    // pass 0: the density volume (a = particle density); passes 1-3: squared distances (cells)
uniform ivec3 uDN; uniform int uDTilesX, uPass, uVS, uRadius; uniform float uCell;
out vec4 o;
void main() {
  ivec2 t = ivec2(gl_FragCoord.xy);
  ivec2 tile = t / uDN.xy;
  ivec3 c = ivec3(t - tile * uDN.xy, tile.x + tile.y * uDTilesX);
  if (c.z >= uDN.z) { o = vec4(0.0); return; }
  if (uPass == 0) {
    // the render-volume nodes within one simulation cell of this node: bilinear taps between the nodes, every slice
    float m = 0.0;
    vec3 g0 = vec3(c * 2 * uVS);
    for (int k = ZERO - uVS; k <= uVS; k++) for (int j = ZERO - uVS; j < uVS; j++) for (int i = ZERO - uVS; i < uVS; i++)
      m = max(m, atlasLinear(uSrc, g0 + vec3(float(i) + 0.5, float(j) + 0.5, float(k))).a);
    o = vec4(m > 1e-3 ? 0.0 : 1e4, 0.0, 0.0, 1.0); return;
  }
  ivec3 ax = uPass == 1 ? ivec3(1, 0, 0) : uPass == 2 ? ivec3(0, 1, 0) : ivec3(0, 0, 1);
  float d2 = 1e4;
  for (int i = ZERO - uRadius; i <= uRadius; i++) {
    ivec3 q = c + ax * i;
    if (any(lessThan(q, ivec3(0))) || any(greaterThanEqual(q, uDN))) continue;
    d2 = min(d2, texelFetch(uSrc, ivec2(q.x + (q.z % uDTilesX) * uDN.x, q.y + (q.z / uDTilesX) * uDN.y), 0).r + float(i * i));
  }
  o = vec4(uPass == 3 ? min(sqrt(d2), float(uRadius) + 1.0) * uCell : d2, 0.0, 0.0, 1.0);
}`;
// coarse occupancy (blocks of uBlock render-volume cells per axis, dilated by one block): max density, lets rays skip
// empty space. Pass 0: maximum over the block's own nodes; pass 1: maximum over the 3x3x3 neighbouring blocks.
export const COARSE_FS = HEAD + COMMON + /* glsl */ `
uniform sampler2D uVol;    // pass 0: the density volume; pass 1: the pass-0 block maxima
uniform ivec3 uCoarseN; uniform int uCoarseTilesX; uniform int uBlock; uniform int uPass;
out vec4 o;
void main() {
  ivec2 t = ivec2(gl_FragCoord.xy);
  ivec2 tile = t / uCoarseN.xy;
  ivec3 c = ivec3(t - tile * uCoarseN.xy, tile.x + tile.y * uCoarseTilesX);
  if (c.z >= uCoarseN.z) { o = vec4(0.0); return; }
  float m = 0.0;
  if (uPass == 1) {
    for (int k = ZERO - 1; k <= 1; k++) for (int j = ZERO - 1; j <= 1; j++) for (int i = ZERO - 1; i <= 1; i++) {
      ivec3 q = c + ivec3(i, j, k);
      if (any(lessThan(q, ivec3(0))) || any(greaterThanEqual(q, uCoarseN))) continue;
      m = max(m, texelFetch(uVol, ivec2(q.x + (q.z % uCoarseTilesX) * uCoarseN.x, q.y + (q.z / uCoarseTilesX) * uCoarseN.y), 0).r);
    }
    o = vec4(m, 0.0, 0.0, 1.0); return;
  }
  // nodes c * B .. c * B + B per axis (everything a trilinear lookup inside the block can read): one bilinear tap
  // between each 2x2 node group in x / y, every slice in z
  vec2 inv = 1.0 / vec2(textureSize(uVol, 0));
  for (int k = ZERO; k <= uBlock; k++) {
    int z = c.z * uBlock + k;
    if (z >= uN.z) break;
    vec2 off = vec2(float(z % uTilesX) * float(uN.x), float(z / uTilesX) * float(uN.y));
    for (int j = ZERO; j <= uBlock / 2; j++) for (int i = ZERO; i <= uBlock / 2; i++) {
      vec2 q = min(vec2(float(c.x * uBlock + i * 2), float(c.y * uBlock + j * 2)) + 0.5, vec2(uN.xy) - 1.0);
      m = max(m, texture(uVol, (q + 0.5 + off) * inv).r);
    }
  }
  o = vec4(m * 2.0, 0.0, 0.0, 1.0);   // x2: a tap between four nodes of the tent-filtered field reads at most ~1.8x low
}`;

// ---------------------------------------------------------------- deposits: particles -> heightfield / film sources
// uTarget 0: heightfield source (r = depth to add (m), may be negative for pool-born particles; g = depth * impact speed)
// uTarget 1: film source atlas (r = thickness to add (m) on the particle's nearest node; the film pass spreads it)
export const DEPOSIT_VS = HEAD + COMMON + /* glsl */ `
uniform sampler2D uP, uV;
uniform int uTarget;
uniform vec4 uHfRect; uniform float uPVol, uHfCell;
uniform float uWetOnly;    // film: alive particles close to a surface also leave wetness
flat out vec4 vOut; flat out float vSize;
void main() {
  ivec2 tc = ivec2(gl_VertexID % uPSize.x, gl_VertexID / uPSize.x);
  vec4 P = texelFetch(uP, tc, 0), V = texelFetch(uV, tc, 0);
  gl_PointSize = 1.0; gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vOut = vec4(0.0); vSize = 1.0;
  if (uTarget == 0) {
    float depth = uPVol / (uHfCell * uHfCell);
    if (P.w < -1.5 && P.w > -2.5) vOut = vec4(depth, depth * length(V.xyz), 0.0, 0.0);
    else if (P.w >= 0.0 && V.w < 0.0) vOut = vec4(-depth, 0.0, 0.0, 0.0);
    else return;
    // a 5x5 tent of columns per particle: a landing drop is a smooth bump, not a one-column spike with a ring of dots
    gl_PointSize = vSize = 5.0;
    gl_Position = vec4((P.xz - uHfRect.xy) / uHfRect.zw * 2.0 - 1.0, 0.0, 1.0);
  } else {
    if (!(P.w < -2.5)) return;
    ivec3 n = clamp(ivec3(floor((P.xyz - uBMin) / uDx + 0.5)), ivec3(1), uN - 2);
    vec2 size = vec2(uN.xy) * vec2(float(uTilesX), float((uN.z + uTilesX - 1) / uTilesX));
    gl_Position = vec4((vec2(atlasTexel(n)) + 0.5) / size * 2.0 - 1.0, 0.0, 1.0);
    vOut = vec4(uPVol / (uDx * uDx), 0.0, 0.0, 1.0);
  }
}`;
export const DEPOSIT_FS = HEAD + /* glsl */ `
flat in vec4 vOut; flat in float vSize; out vec4 o;
void main() {
  if (vSize < 1.5) { o = vOut; return; }
  float R = 0.5 * (vSize + 1.0);
  vec2 w = max(1.0 - abs(gl_PointCoord - 0.5) * vSize / R, 0.0);   // tent over the point, weight sum R * R
  o = vOut * (w.x * w.y / (R * R));
}`;

// ---------------------------------------------------------------- heightfield: terrain bake + virtual pipes
// terrain: first surface of the STATIC scene field below the domain top, per heightfield texel (sphere traced downward)
export const makeTerrain = (collider) => HEAD + COMMON + collider + /* glsl */ `
uniform vec4 uHfRect; uniform vec2 uHfSize; uniform float uTop, uBottom;
out vec4 o;
void main() {
  vec2 xz = uHfRect.xy + gl_FragCoord.xy / uHfSize * uHfRect.zw;
  float y = uTop;
  for (int i = ZERO; i < 96; i++) {
    float d = fluidSdfStatic(vec3(xz.x, y, xz.y));
    if (d < 2e-4) break;
    y -= d;
    if (y < uBottom) { y = uBottom; break; }
  }
  o = vec4(y, 0.0, 0.0, 1.0);
}`;

// pipe fluxes (Mei, Decaudin & Hu 2007): outflow to the 4 neighbours from the hydrostatic head difference
export const HF_FLUX_FS = HEAD + /* glsl */ `
uniform sampler2D uHf, uFlux, uTerrain;
uniform float uDt, uCell, uG, uDamp, uFric, uMaxDepth;
out vec4 o;
float head(ivec2 t, ivec2 size) { t = clamp(t, ivec2(0), size - 1); return texelFetch(uHf, t, 0).r + texelFetch(uTerrain, t, 0).r; }
void main() {
  ivec2 t = ivec2(gl_FragCoord.xy), size = textureSize(uHf, 0);
  float h = texelFetch(uHf, t, 0).r, H = h + texelFetch(uTerrain, t, 0).r;
  // laminar bed friction (3 nu / h^2): thin layers creep, deeper water flows freely
  vec4 f = texelFetch(uFlux, t, 0) * uDamp / (1.0 + uDt * uFric / max(h * h, 1e-8));
  // pipe of width l and height ~ the local depth (clamped: bounds the wave speed sqrt(g A / l) for the explicit step):
  // flux (m^3/s) += dt * A * g * dH / l with A = l * depth
  vec4 dH = H - vec4(head(t + ivec2(-1, 0), size), head(t + ivec2(1, 0), size), head(t + ivec2(0, -1), size), head(t + ivec2(0, 1), size));
  f = max(vec4(0.0), f + uDt * uG * clamp(h, 5e-4, uMaxDepth) * dH);
  // closed borders
  if (t.x == 0) f.x = 0.0; if (t.x == size.x - 1) f.y = 0.0; if (t.y == 0) f.z = 0.0; if (t.y == size.y - 1) f.w = 0.0;
  // never drain more than the column holds
  float outV = (f.x + f.y + f.z + f.w) * uDt;
  float k = min(1.0, h * uCell * uCell / max(outV, 1e-12));
  o = f * k;
}`;
// depth update: flux divergence + particle deposits + film run-off - drains; b = smoothed impact speed (splash source)
export const HF_DEPTH_FS = HEAD + /* glsl */ `
#define MAX_DRAIN 4
uniform sampler2D uHf, uFlux, uTerrain, uSrc, uFilm;
uniform float uDt, uCell, uSrcOn, uFilmRun, uEvap;
uniform vec4 uHfRect;
uniform int uDrainCount; uniform vec4 uDrain[MAX_DRAIN]; uniform float uDrainRate[MAX_DRAIN];   // xyz centre + radius; depth rate (m/s)
// film atlas lookup (grid uniforms)
uniform vec3 uBMin; uniform float uDx; uniform ivec3 uN; uniform int uTilesX;
out vec4 o;
vec4 filmAt(vec3 p) {
  vec3 g = clamp((p - uBMin) / uDx, vec3(0.0), vec3(uN) - 1.0);
  float z0 = floor(g.z), fz = g.z - z0; int k0 = int(z0), k1 = min(k0 + 1, uN.z - 1);
  vec2 inv = 1.0 / vec2(textureSize(uFilm, 0));
  vec2 a = (g.xy + 0.5 + vec2(float(k0 % uTilesX) * float(uN.x), float(k0 / uTilesX) * float(uN.y))) * inv;
  vec2 b = (g.xy + 0.5 + vec2(float(k1 % uTilesX) * float(uN.x), float(k1 / uTilesX) * float(uN.y))) * inv;
  return mix(texture(uFilm, a), texture(uFilm, b), fz);
}
void main() {
  ivec2 t = ivec2(gl_FragCoord.xy), size = textureSize(uHf, 0);
  vec4 s = texelFetch(uHf, t, 0);
  float b = texelFetch(uTerrain, t, 0).r;
  vec4 f = texelFetch(uFlux, t, 0);
  float inV = texelFetch(uFlux, clamp(t + ivec2(-1, 0), ivec2(0), size - 1), 0).y * float(t.x > 0)
            + texelFetch(uFlux, clamp(t + ivec2(1, 0), ivec2(0), size - 1), 0).x * float(t.x < size.x - 1)
            + texelFetch(uFlux, clamp(t + ivec2(0, -1), ivec2(0), size - 1), 0).w * float(t.y > 0)
            + texelFetch(uFlux, clamp(t + ivec2(0, 1), ivec2(0), size - 1), 0).z * float(t.y < size.y - 1);
  float h = s.r + uDt * (inV - (f.x + f.y + f.z + f.w)) / (uCell * uCell);
  float imp = s.b * exp(-uDt * 12.0);
  if (uSrcOn > 0.5) {
    vec4 src = texelFetch(uSrc, t, 0);
    h += src.r;
    if (src.r > 1e-9) imp = max(imp, src.g / src.r);
  }
  vec2 xz = uHfRect.xy + (vec2(t) + 0.5) / vec2(size) * uHfRect.zw;
  // film running onto this (horizontal) surface joins the pool; the film pass removes the same amount
  if (uFilmRun > 0.0) h += filmAt(vec3(xz.x, b, xz.y)).r * (1.0 - exp(-uFilmRun * uDt));
  for (int i = 0; i < MAX_DRAIN; i++) {
    if (i >= uDrainCount) break;
    float d = length(xz - uDrain[i].xz);
    if (d < uDrain[i].w && b < uDrain[i].y + 0.02) h -= uDrainRate[i] * uDt * smoothstep(uDrain[i].w, uDrain[i].w * 0.5, d);
  }
  h = max(h - uEvap * uDt, 0.0);
  o = vec4(h, b, imp, 1.0);
}`;

// ---------------------------------------------------------------- thin film
// Per grid node within a narrow band of the surface: thickness w is advected along the surface by the lubrication
// velocity u = mobility * w^2 * g_tangent (gravity projected into the tangent plane of the scene field), sampled at the
// node's closest surface point so the band is a normal-extrapolation of a surface quantity. Everything is written in
// metres / units of dx so the result does not depend on the grid: deposits are gathered with a smooth kernel, a small
// surface diffusion (m^2/s) stands in for capillary spreading, and wetness (a) builds up with the deposited thickness
// instead of switching on per hit. Rivulets come from the w^2 mobility itself (thicker runs faster and collects); a
// weak, smooth, grid-independent modulation across the flow seeds them.
export const makeFilm = (collider) => HEAD + COMMON + collider + /* glsl */ `
uniform sampler2D uFilm, uSrc, uHf;
uniform vec4 uHfRect; uniform float uHfOn;
uniform float uFrameDt;    // film step (s)
uniform float uMobility;   // 1/(m s): u = mobility * w^2 * g_t
uniform float uFilmMax;    // thickness cap (m)
uniform float uFilmRun;    // run-off rate onto horizontal surfaces (1/s)
uniform float uDry;        // wetness decay (1/s)
uniform float uSpread;     // surface diffusion (m^2/s)
uniform float uWetRef;     // deposited thickness (m) that wets a surface to 1 - 1/e
uniform float uRivulet;    // rivulet spacing (m)
uniform vec3 uGravity;
uniform sampler2D uMass;   // MLS-MPM scatter target (a = particle mass per node, uPpc at rest density)
uniform float uMassOn;
uniform float uCoverTime;  // flow cover persistence (s)
out vec4 o;
// trilinear particle mass at node coordinates g (the scatter target is not filterable: 8 fetches)
float massAt(vec3 g) {
  g = clamp(g, vec3(0.0), vec3(uN) - 1.001);
  ivec3 b = ivec3(floor(g)); vec3 f = g - vec3(b); float m = 0.0;
  for (int i = ZERO; i < 8; i++) {
    ivec3 c = ivec3(i & 1, (i >> 1) & 1, i >> 2);
    vec3 w = mix(1.0 - f, f, vec3(c));
    m += w.x * w.y * w.z * texelFetch(uMass, atlasTexel(b + c), 0).a;
  }
  return m;
}
vec3 sdfGrad(vec3 p) {
  const vec2 k = vec2(1.0, -1.0); float e = uDx * 0.5;
  return normalize(k.xyy * fluidSdf(p + k.xyy * e) + k.yyx * fluidSdf(p + k.yyx * e) + k.yxy * fluidSdf(p + k.yxy * e) + k.xxx * fluidSdf(p + k.xxx * e));
}
void main() {
  ivec2 t = ivec2(gl_FragCoord.xy);
  ivec3 node = atlasNode(t);
  if (node.z >= uN.z) { o = vec4(0.0); return; }
  vec3 x = uBMin + vec3(node) * uDx;
  float d = fluidSdf(x);
  if (abs(d) > 1.8 * uDx) { o = vec4(0.0); return; }
  vec3 n = sdfGrad(x);
  vec3 xs = x - n * d;
  vec3 gt = uGravity - n * dot(uGravity, n);
  // tangent frame: t1 across the flow (horizontal on a wall), t2 along it
  vec3 t1 = normalize(cross(n, abs(n.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));
  vec3 t2 = cross(n, t1);
  vec3 gs = (xs - uBMin) / uDx;
  vec4 here = atlasLinear(uFilm, gs);
  // rivulet seed: +-40 % mobility, smooth, a few cm apart, meandering slowly with height (world metres, not grid cells)
  float sc = dot(xs, t1) / uRivulet + 0.6 * sin(dot(xs, t2) * 23.0 + dot(xs, t1) * 9.0);
  float seedR = 1.0 + 0.4 * sin(6.2831853 * sc) * sin(2.4 * sc + 1.7);
  vec3 u = uMobility * seedR * here.r * here.r * gt;
  float ul = length(u), umax = 1.5 * uDx / uFrameDt;
  if (ul > umax) u *= umax / ul;
  vec4 f = atlasLinear(uFilm, gs - u * uFrameDt / uDx);
  // surface diffusion (explicit 4-neighbour Laplacian in the tangent plane): no single node or cell stays visible
  vec4 ring = 0.25 * (atlasLinear(uFilm, gs + t1) + atlasLinear(uFilm, gs - t1) + atlasLinear(uFilm, gs + t2) + atlasLinear(uFilm, gs - t2));
  float kd = min(4.0 * uSpread * uFrameDt / (uDx * uDx), 0.5);
  float w = mix(f.r, ring.r + (f.r - here.r), kd);
  float wet = mix(max(f.a, here.a), ring.a, kd);
  // deposits land on single nodes: gather the 3x3x3 neighbourhood with a tent kernel (in-plane weight sum 4) so a hit
  // is a smooth bump ~2 dx wide and the band stays consistent along the normal
  float dep = 0.0;
  for (int k = -1; k <= 1; k++) for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    float wk = (1.0 - 0.5 * abs(float(i))) * (1.0 - 0.5 * abs(float(j))) * (1.0 - 0.5 * abs(float(k)));
    dep += wk * texelFetch(uSrc, atlasTexel(clamp(node + ivec3(i, j, k), ivec3(0), uN - 1)), 0).r;
  }
  dep *= 0.25 / 1.5;   // 1.5: mean of the normal-direction tent over the two node layers that straddle the surface
  w += dep;
  // wetness accumulates with what landed here: several hits to saturate, never a binary switch
  wet += (1.0 - wet) * (1.0 - exp(-dep / uWetRef));
  if (uHfOn > 0.5) {
    vec3 h = texture(uHf, (xs.xz - uHfRect.xy) / uHfRect.zw).rgb;
    // run-off into the heightfield where the film lies on its terrain (HF_DEPTH_FS adds the same amount)
    if (n.y > 0.7 && abs(xs.y - h.g) < 1.5 * uDx) w *= exp(-uFilmRun * uFrameDt);
  }
  w = clamp(w, 0.0, uFilmMax);
  // a draining sheet leaves its trail wet; the trail dries slowly
  wet = max(wet * exp(-uDry * uFrameDt), 1.0 - exp(-w / uWetRef));
  // flow cover (b, 0..1): where particle liquid runs along the surface (more than a lone drop within ~1.5 dx). It
  // spreads along the surface and outlasts the gaps between clumps (uCoverTime), so a face under a steady flow is
  // covered without holes while a place that only catches a splash loses its cover again; the render volume draws
  // the cover as a liquid sheet (SMOOTH_FS)
  float cover = mix(max(f.b, here.b), ring.b, 0.5) * exp(-uFrameDt / uCoverTime);
  if (uMassOn > 0.5) cover = max(cover, smoothstep(0.03, 0.2, massAt(gs) / uPpc));
  // g: the node's place in the band (1 at / inside the surface, 0 at the band's edge)
  o = vec4(w, clamp(1.0 - d / (1.8 * uDx), 0.0, 1.0), clamp(cover, 0.0, 1.0), clamp(wet, 0.0, 1.0));
}`;

// reset pass (n colour attachments: 5 for MLS-MPM, 2 for PBF)
export const makeClearParticles = (n) => HEAD + `
${Array.from({ length: n }, (_, i) => `layout(location = ${i}) out vec4 o${i};`).join('\n')}
void main() { ${Array.from({ length: n }, (_, i) => `o${i} = ${i === 0 ? 'vec4(0.0, 0.0, 0.0, -1.0)' : i === 1 ? 'vec4(0.0, 0.0, 0.0, 1.0)' : 'vec4(0.0)'};`).join(' ')} }`;

// collider chunk: uniform declarations + the scene GLSL + the three entry points the fluid calls
export function colliderGlsl(c) {
  const decl = Object.entries(c?.uniforms || {}).map(([k, d]) => `uniform ${d.type || 'float'} ${k}${d.count ? `[${d.count}]` : ''};`).join('\n');
  if (!c?.sdf) {
    return `\nfloat fluidSdf(vec3 p) { return 1e3; }\nfloat fluidSdfStatic(vec3 p) { return 1e3; }\nvec3 fluidSdfVel(vec3 p) { return vec3(0.0); }\n`;
  }
  return `\n${decl}\n${c.glsl || ''}\nfloat fluidSdf(vec3 p) { return ${c.sdf}(p); }\nfloat fluidSdfStatic(vec3 p) { return ${c.sdfStatic || c.sdf}(p); }\n`
    + `vec3 fluidSdfVel(vec3 p) { return ${c.velocity ? `${c.velocity}(p)` : 'vec3(0.0)'}; }\n`;
}
