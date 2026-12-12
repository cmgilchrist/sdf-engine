// SDFKIT — shared SDF building blocks for the engine (GLSL ES 3.00, plain ES module).
//
// Every GLSL symbol is prefixed `kit_` / `Kit` / `KIT_` so it never clashes with the engine
// (hash11/12/13, hash22, hash33, noise3, noised3, fbm3, ridged3, voronoi3, smin, smax, implicit_*).
// The kit is self-contained: it does NOT call engine functions, so it also compiles stand-alone.
//
// Usage (in a model's glsl string):
//     import { SDFKIT_GLSL } from '../core/sdfkit.glsl.js';
//     const GLSL = `#define KIT_MAX_CTRL 24\n${SDFKIT_GLSL}\n ... vec2 map(vec3 p) { ... }`;
// or pick chunks: SDFKIT_CORE must come first; SDFKIT_SPLINE needs SDFKIT_BOUNDS.
//   order: CORE -> BOUNDS -> DEFORM -> PATTERN -> SPLINE   (SDFKIT_GLSL = all, in that order)
//
// Citations refer to Inigo Quilez's articles:
//   [distfunctions]  https://iquilezles.org/articles/distfunctions/   (primitives, deformations, Lipschitz)
//   [smin]           https://iquilezles.org/articles/smin/
//   [sdfrepetition]  https://iquilezles.org/articles/sdfrepetition/
//   [sdfbounding]    https://iquilezles.org/articles/sdfbounding/
//   [minispline]     https://iquilezles.org/articles/minispline/
//   [bezierbbox]     https://iquilezles.org/articles/bezierbbox/
//   [intersectors]   https://iquilezles.org/articles/intersectors/
//   Spherical Fibonacci inverse: Keinert et al. 2015 "Spherical Fibonacci Mapping" (iq's shadertoy port).
//
// ---------------------------------------------------------------------------------------------------
// FUNCTION LIST
// CORE
//   kit_hash11(f) / kit_hash12(v2) / kit_hash13(v3) / kit_hash22(v2) / kit_hash33(v3)  hash-without-sine
//   kit_smin(a,b,k) / kit_smax(a,b,k)       quadratic smooth min/max, k = max inflation [smin]
//   kit_sminH(a,b,k) -> vec2(d, h)          smooth min + blend weight h (1 = all a) for blending attributes
//   kit_opU(a,b)                            vec2(d,id) union: keep the closer id
//   kit_opS(a,b)                            vec2 subtraction a - b; cut faces take b's id
//   kit_opI(a,b)                            vec2 intersection; id of the active surface
//   kit_opSmoothU(a,b,k)                    smooth union, id = weight-blended (fractional ids)
//   kit_opSmoothUw(a,b,k) -> vec3           smooth union returning (d, dominantId, weightOfA)
//   kit_rot2(a)                             2x2 rotation matrix
//   kit_sdSphere / kit_sdBox / kit_sdRoundBox / kit_sdCapsule / kit_sdCylY / kit_sdTorus / kit_sdEllipsoid
//                                           exact (ellipsoid: bound) primitives [distfunctions]
// BOUNDS
//   kit_bAABB(p,lo,hi)                      exact signed distance to an axis aligned box
//   kit_bSphere(p,c,r)                      distance to a bounding sphere
//   kit_bCapsule(p,a,b,r)                   distance to a bounding capsule
//   kit_rayAABB(ro,rd,lo,hi) -> vec2(t0,t1) slab test; miss when t1 < max(t0,0)
//   kit_raySphere(ro,rd,c,r) -> vec2(t0,t1) miss when t1 < t0 (returns (1e20,-1e20))
//   kit_rangeHit(t) / kit_rangeUnion(a,b) / kit_rangeClip(a,near,far)   interval helpers for sceneBounds()
//   KIT_EARLY_OUT(bound, eps)               macro: `if (bound > eps) return vec2(bound, 0.0);` [sdfbounding]
//   KIT_SKIP(bound, best)                   macro: true when a part can be skipped (bound >= best so far)
// DEFORM  (deformed fields are not distances: divide by the documented Lipschitz factor L)
//   kit_twist(p,k) / kit_twistLip(k,R)      rotate xz by k*y; L = shear bound with R = max radius from axis
//   kit_bend(p,k) / kit_bendLip(k,R)        Quilez cheap bend (rotate xy by k*x) [distfunctions]
//   kit_window(x,c,w)                       smooth compact window (1-u^2)^2, u=(x-c)/w, |w'| <= 1.54/w
//   kit_bulgeR(r,y,c,w,a) / kit_bulgeLip(R,w,a)   radial swell r*(1+a*window) of a profile radius
//   kit_bulge(p,c,w,a) -> vec4(q, s)        domain-form bulge (scale xz); use d(q)*s / kit_bulgeLip
//   kit_taper(p,y0,k) -> vec4(q, s)         linear taper s = 1+k*(y-y0); use d(q)*s / kit_taperLip
//   kit_taperLip(k,R,sMin)                  Lipschitz bound for kit_taper
//   kit_displace(d,disp,lip)                (d + disp) / lip
//   kit_smaxRadius(r,rPrey,k)               smooth max of radii (body swelling around a prey bulge)
// PATTERN
//   kit_repArc(s,spacing,lo,hi,out id)      limited repetition along arc length [sdfrepetition]
//   kit_repPolar(p2,n,out id)               rotational repetition into n sectors [sdfrepetition]
//   kit_repPolarN(p2,n,k,out id)            same, sector offset k (neighbour evaluation: k=-1,0,1)
//   kit_repMirror(p,s,out id)               mirrored repetition (every other cell flipped) [sdfrepetition]
//   kit_repMirror2(p2,s,out id)             2D version
//   kit_hexCell(p2,s) -> vec4(local, centre) staggered/hex tiling, s = centre spacing
//   kit_phylloSphere(p,n) -> vec2(i, dist)  nearest of n spherical-Fibonacci points (unit sphere)
//   kit_phylloSpherePoint(i,n)              position of point i
//   kit_phyllo(p2,n,R) -> vec4(local, i, dist) nearest Vogel (golden-angle) disc point, disc radius R
//   kit_phylloPoint(i,n,R)                  position of Vogel point i
//   kit_scatter2(p2,cell,rad) -> KitSeed2   non-overlapping jittered scatter, 3x3 neighbour check
//   kit_scatter3(p,cell,rad)  -> KitSeed3   same in 3D, 3x3x3 check
// SPLINE  (centripetal Catmull-Rom spine, control points in `vec4 ctrl[KIT_MAX_CTRL]` = xyz + radius)
//   kit_crSeg(ctrl,n,i,out a,b,c,d)         power-basis coefficients of segment i (vec4: xyz + radius)
//   kit_crEval(a,b,c,d,t) / kit_crTan(...) / kit_crAcc(...)  position, 1st and 2nd derivative
//   kit_splinePos(ctrl,n,i,t) / kit_splineTan(ctrl,n,i,t)    convenience evaluators
//   kit_segArc(b,c,d,t)                     arc length of the segment from 0 to t (3-point Gauss)
//   kit_splineAux(ctrl,n,out aux)           in-shader build of aux (RMF normals + arc table); prefer JS
//   kit_splineClosest(p,ctrl,aux,n,maxD) -> KitSpine   closest spine point with per-chunk culling
//   kit_splineClosestB(p,ctrl,aux,bnd,n,maxD) -> KitSpine
//       same, but skips a chunk whose uploaded tube sphere [sdfbounding] cannot win [bezierbbox]
//   kit_skelBend(straight,ctrl,aux,n)       straight bone (x along N, y along B, z = arc) onto the frames [minispline]
//   kit_spineFrame(sp)                      mat3(T,N,B)
//   kit_tube(p,ctrl,aux,n)                  tube SDF (d - r at the closest spine point)
//   kit_surfUV(p,sp) -> vec3(u,v,h)         u = arc length, v = angle around spine (-pi..pi), h = height above tube
//   kit_placeOnSurface(uvh,r,du,countV,stagger,nb) -> KitCell   cell-local coords for elements in (u,v)
//   kit_surfToWorld(sp,v,q)                 rotate a cell-local vector (along, around, up) at angle v to world
// JS helpers (this module): kitSplinePack(points,maxCtrl) -> {ctrl,aux,bnd,count,length}
//   and kitSplineGLSL(points,name,maxCtrl). bnd[i] = tube bounding sphere of segment i.
//
// ENGINE INTEGRATION (spline data). The kit functions take the arrays as parameters
// (`in vec4 ctrl[KIT_MAX_CTRL], in vec4 aux[KIT_MAX_CTRL], int n`), so two routes work:
//  A) no engine change — bake constants: model.glsl may be a function of params, so emit
//     kitSplineGLSL(points, 'worm') (const vec4 wormCtrl[24], wormAux[24]; const int wormCount;
//     const float wormLength) into the string. Changing the spline = recompiling the shader.
//  B) live uniforms — the engine must declare and upload, per frame / on change:
//       uniform vec4 kitCtrl[KIT_MAX_CTRL];   // xyz = control point (model space, metres), w = radius
//       uniform vec4 kitAux[KIT_MAX_CTRL];    // xyz = RMF normal at the point, w = cumulative arc length
//       uniform int  kitCount;                // 2..KIT_MAX_CTRL
//     JS: const pk = kitSplinePack(points, 24);
//         gl.uniform4fv(gl.getUniformLocation(prog, 'kitCtrl'), pk.ctrl);   // Float32Array(96)
//         gl.uniform4fv(gl.getUniformLocation(prog, 'kitAux'),  pk.aux);    // Float32Array(96)
//         gl.uniform1i (gl.getUniformLocation(prog, 'kitCount'), pk.count);
//     (today uniformsFromParams() only emits scalar params, so this needs a vec4[] + int uniform type;
//     the lookup name for an array is 'kitCtrl' or 'kitCtrl[0]', one uniform4fv call uploads all.)
//     Without aux (no JS precompute) call kit_splineAux(ctrl, n, up, aux) in the shader — O(n) per call.
// Use (sp.d - sp.r) as the tube distance; kit_splineClosest's maxD (e.g. the current res.x) culls far
// chunks: with a finite maxD the result is the closest point among chunks whose surface bound < maxD.
// ---------------------------------------------------------------------------------------------------

export const SDFKIT_CORE = /* glsl */ `
// ================================================================ SDFKIT core
#ifndef KIT_MAX_CTRL
#define KIT_MAX_CTRL 24
#endif
#define KIT_PI 3.14159265359
#define KIT_TAU 6.28318530718
#define KIT_PHI 1.61803398875
// Loop start the HLSL compiler cannot prove is 0 (always 0 at run time). The engine defines this
// as min(uFrame, 0); stand-alone compiles (the verify harness) fall back to a literal 0.
#ifndef ENGINE_ZERO
#define ENGINE_ZERO 0
#endif

// hash without sine (Dave Hoskins) — same constants as the engine hashes, kit-prefixed copies.
float kit_hash11(float p) { p = fract(p * 0.1031); p *= p + 33.33; p *= p + p; return fract(p); }
float kit_hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float kit_hash13(vec3 p3) { p3 = fract(p3 * 0.1031); p3 += dot(p3, p3.zyx + 31.32); return fract((p3.x + p3.y) * p3.z); }
vec2 kit_hash22(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }
vec3 kit_hash33(vec3 p3) { p3 = fract(p3 * vec3(0.1031, 0.1030, 0.0973)); p3 += dot(p3, p3.yxz + 33.33); return fract((p3.xxy + p3.yxx) * p3.zyx); }

// Quadratic polynomial smooth min [smin]: min(a,b) - h^2 k/4, h = max(k-|a-b|,0)/k.
// k is the maximum inflation, so bounding volumes padded by k stay conservative.
float kit_smin(float a, float b, float k) { if (k <= 0.0) return min(a, b); float h = max(k - abs(a - b), 0.0) / k; return min(a, b) - h * h * k * 0.25; }
float kit_smax(float a, float b, float k) { return -kit_smin(-a, -b, k); }
// smooth min + blend weight [smin] ("mix" form): returns (d, h), h = 1 -> fully a, 0 -> fully b.
vec2 kit_sminH(float a, float b, float k) {
  if (k <= 0.0) return vec2(min(a, b), a < b ? 1.0 : 0.0);
  float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return vec2(mix(b, a, h) - k * h * (1.0 - h), h);
}

// ---- material-id combinators: vec2(distance, id) — engine map() convention
vec2 kit_opU(vec2 a, vec2 b) { return a.x < b.x ? a : b; }
// a minus b; where the cut is the active surface the hit takes b's id (colour the cut faces).
vec2 kit_opS(vec2 a, vec2 b) { return (-b.x > a.x) ? vec2(-b.x, b.y) : a; }
vec2 kit_opI(vec2 a, vec2 b) { return a.x > b.x ? a : b; }
// smooth union; id = weight blend of the two ids (the engine passes id to material() as a float, so
// material() can do  float w = fract(id); ... mix(matA, matB, w)  when ids are consecutive integers).
vec2 kit_opSmoothU(vec2 a, vec2 b, float k) { vec2 r = kit_sminH(a.x, b.x, k); return vec2(r.x, mix(b.y, a.y, r.y)); }
// smooth union keeping discrete ids: (d, dominant id, weight of a).
vec3 kit_opSmoothUw(vec2 a, vec2 b, float k) { vec2 r = kit_sminH(a.x, b.x, k); return vec3(r.x, r.y >= 0.5 ? a.y : b.y, r.y); }

mat2 kit_rot2(float a) { float c = cos(a), s = sin(a); return mat2(c, s, -s, c); }

// ---- a few primitives [distfunctions] (exact unless noted)
float kit_sdSphere(vec3 p, float r) { return length(p) - r; }
float kit_sdBox(vec3 p, vec3 b) { vec3 q = abs(p) - b; return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0); }
float kit_sdRoundBox(vec3 p, vec3 b, float r) { return kit_sdBox(p, b - r) - r; }
float kit_sdCapsule(vec3 p, vec3 a, vec3 b, float r) { vec3 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0); return length(pa - ba * h) - r; }
float kit_sdCylY(vec3 p, float r, float hh) { vec2 d = abs(vec2(length(p.xz), p.y)) - vec2(r, hh); return min(max(d.x, d.y), 0.0) + length(max(d, 0.0)); }
float kit_sdTorus(vec3 p, vec2 t) { vec2 q = vec2(length(p.xz) - t.x, p.y); return length(q) - t.y; }
// ellipsoid: improved bound (not exact) [distfunctions / ellipsoids]
float kit_sdEllipsoid(vec3 p, vec3 r) { float k0 = length(p / r); float k1 = length(p / (r * r)); return k0 * (k0 - 1.0) / max(k1, 1e-9); }
`;

export const SDFKIT_BOUNDS = /* glsl */ `
// ================================================================ SDFKIT bounds / early-out  [sdfbounding]
// Pattern: evaluate a cheap conservative bound first; if it is farther than what we already have (or
// farther than eps when marching), skip the expensive part and return the bound (still a valid lower
// bound, so sphere tracing stays safe):
//     float b = kit_bAABB(p, lo, hi);
//     KIT_EARLY_OUT(b, 0.05)                    // whole model: return the bound while far away
//     if (!KIT_SKIP(kit_bSphere(p, c, r), res.x)) res = kit_opU(res, vec2(expensive(p), 3.0));
#define KIT_EARLY_OUT(bound, eps) if ((bound) > (eps)) return vec2((bound), 0.0);
#define KIT_SKIP(bound, best) ((bound) >= (best))

// exact signed distance to the box [lo,hi] (negative inside)
float kit_bAABB(vec3 p, vec3 lo, vec3 hi) { vec3 c = 0.5 * (lo + hi); vec3 q = abs(p - c) - 0.5 * (hi - lo); return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0); }
float kit_bSphere(vec3 p, vec3 c, float r) { return length(p - c) - r; }
float kit_bCapsule(vec3 p, vec3 a, vec3 b, float r) { return kit_sdCapsule(p, a, b, r); }

// ray / AABB slab test [intersectors]: (tNear, tFar). Hit iff t.y >= max(t.x, 0).
vec2 kit_rayAABB(vec3 ro, vec3 rd, vec3 lo, vec3 hi) {
  vec3 inv = 1.0 / rd;   // IEEE inf is fine for axis-parallel rays
  vec3 ta = (lo - ro) * inv, tb = (hi - ro) * inv;
  vec3 tn = min(ta, tb), tf = max(ta, tb);
  return vec2(max(max(tn.x, tn.y), tn.z), min(min(tf.x, tf.y), tf.z));
}
// ray / sphere [intersectors]: (tNear, tFar), (1e20, -1e20) on miss. rd must be normalized.
vec2 kit_raySphere(vec3 ro, vec3 rd, vec3 c, float r) {
  vec3 oc = ro - c; float b = dot(oc, rd); float h = b * b - dot(oc, oc) + r * r;
  if (h < 0.0) return vec2(1e20, -1e20);
  h = sqrt(h); return vec2(-b - h, -b + h);
}
bool kit_rangeHit(vec2 t) { return t.y >= max(t.x, 0.0); }
// hull of two intervals (empty intervals ignored)
vec2 kit_rangeUnion(vec2 a, vec2 b) {
  bool ha = a.y >= a.x, hb = b.y >= b.x;
  if (!ha) return b; if (!hb) return a;
  return vec2(min(a.x, b.x), max(a.y, b.y));
}
vec2 kit_rangeClip(vec2 a, float near, float far) { return vec2(max(a.x, near), min(a.y, far)); }
// Example engine hook (engine calls sceneBounds(ro, rd, out t0, out t1) when the model defines it):
//   bool sceneBounds(vec3 ro, vec3 rd, out float t0, out float t1) {
//     vec2 t = kit_rangeUnion(kit_rayAABB(ro, rd, LO, HI), kit_raySphere(ro, rd, C, R));
//     t0 = t.x; t1 = t.y; return kit_rangeHit(t);
//   }
`;

export const SDFKIT_DEFORM = /* glsl */ `
// ================================================================ SDFKIT deformers  [distfunctions: deformations]
// A deformation q = f(p) changes the gradient norm of d(q) by the Jacobian of f. If |J| <= L then
// d(f(p)) / L is a safe (under-estimating) distance — divide by the documented L (Lipschitz factor).

// twist about +Y: rotate xz by k*y (k = radians per unit length).
vec3 kit_twist(vec3 p, float k) { vec2 xz = kit_rot2(-k * p.y) * p.xz; return vec3(xz.x, p.y, xz.y); }
// Jacobian of the twist (in the rotating frame) is a shear with factor k*R, R = max distance of the
// shape's points from the axis; largest singular value of [[1,kR],[0,1]] = (kR + sqrt(k^2R^2+4))/2.
float kit_twistLip(float k, float R) { float s = abs(k) * R; return 0.5 * (s + sqrt(s * s + 4.0)); }

// Quilez "cheap bend": rotate xy by k*x. Same shear structure: R = max |y| (distance from bend axis line).
vec3 kit_bend(vec3 p, float k) { vec2 xy = kit_rot2(k * p.x) * p.xy; return vec3(xy, p.z); }
float kit_bendLip(float k, float R) { return kit_twistLip(k, R); }

// compact smooth window: (1-u^2)^2 for |u|<1, u = (x-c)/w; max slope 1.5396/w (at |u| = 1/sqrt3)
float kit_window(float x, float c, float w) { float u = clamp((x - c) / w, -1.0, 1.0); float v = 1.0 - u * u; return v * v; }
// bulge on a profile radius: r' = r*(1 + a*window(y)). Use in e.g. length(p.xz) - kit_bulgeR(r, p.y, c, w, a).
float kit_bulgeR(float r, float y, float c, float w, float a) { return r * (1.0 + a * kit_window(y, c, w)); }
// Lipschitz of length(xz) - r'(y): sqrt(1 + max|dr'/dy|^2), |dr'/dy| <= R*|a|*1.5396/w (R = base radius)
float kit_bulgeLip(float R, float w, float a) { float g = R * abs(a) * 1.5396 / w; return sqrt(1.0 + g * g); }
// domain-form bulge of an arbitrary shape around the Y axis: q.xz = p.xz / s, s = 1 + a*window(y).
// Final distance: d(q.xyz) * min(q.w, 1.0) / kit_bulgeLip(R, w, a)  (R = shape's max radius in the zone).
vec4 kit_bulge(vec3 p, float c, float w, float a) { float s = 1.0 + a * kit_window(p.y, c, w); return vec4(p.x / s, p.y, p.z / s, s); }

// linear taper along Y: s = 1 + k*(y - y0) (keep s > 0 over the shape). Distance: d(q.xyz) * min(q.w,1) / kit_taperLip.
vec4 kit_taper(vec3 p, float y0, float k) { float s = max(1.0 + k * (p.y - y0), 1e-3); return vec4(p.x / s, p.y, p.z / s, s); }
// R = max radius of the UNdeformed shape, sMin = smallest s over the shape.
float kit_taperLip(float k, float R, float sMin) { float g = abs(k) * R; return sqrt(1.0 + g * g) / min(sMin, 1.0); }

// displacement: d + disp, divided by its Lipschitz factor (1 + max|grad disp|) [distfunctions: displacement]
float kit_displace(float d, float disp, float lip) { return (d + disp) / lip; }
// swell: smooth max of the body radius and a prey/bulge radius (k = blend width in radius units)
float kit_smaxRadius(float r, float rPrey, float k) { return kit_smax(r, rPrey, k); }
`;

export const SDFKIT_PATTERN = /* glsl */ `
// ================================================================ SDFKIT patterns  [sdfrepetition]
// Domain repetition is only exact when the repeated element fits its cell; otherwise evaluate the
// neighbouring cell(s) too (the *N variants / KitCell nb offsets) and take the min.

// limited repetition along a 1D coordinate (e.g. arc length s): id in [lo,hi] (cell indices)
float kit_repArc(float s, float spacing, float lo, float hi, out float id) {
  id = clamp(floor(s / spacing + 0.5), lo, hi); return s - spacing * id;
}
// rotational repetition about the origin of a 2D plane (n sectors, sector 0 centred on +x)
vec2 kit_repPolar(vec2 p, float n, out float id) {
  float an = KIT_TAU / n; float a = atan(p.y, p.x);
  id = floor(a / an + 0.5);
  vec2 q = kit_rot2(-id * an) * p;
  id = mod(id, n); return q;
}
// neighbour-sector evaluation: sector (nearest + k). Use k = -1, 0, 1 and min the element SDFs.
vec2 kit_repPolarN(vec2 p, float n, float k, out float id) {
  float an = KIT_TAU / n; float a = atan(p.y, p.x);
  id = floor(a / an + 0.5) + k;
  vec2 q = kit_rot2(-id * an) * p;
  id = mod(id, n); return q;
}
// mirrored repetition: every odd cell is reflected so neighbours meet symmetrically (no seams for
// shapes that are themselves symmetric only one way). id = cell index.
vec3 kit_repMirror(vec3 p, vec3 s, out vec3 id) {
  id = floor(p / s + 0.5); vec3 r = p - s * id;
  return r * (1.0 - 2.0 * mod(id, 2.0));
}
vec2 kit_repMirror2(vec2 p, vec2 s, out vec2 id) {
  id = floor(p / s + 0.5); vec2 r = p - s * id;
  return r * (1.0 - 2.0 * mod(id, 2.0));
}
// staggered / hexagonal tiling: centres on two offset rectangular grids, take the closer one.
// s = distance between neighbouring centres. Returns (local xy, centre xy); hash the centre for an id.
vec4 kit_hexCell(vec2 p, float s) {
  vec2 r = vec2(1.0, 1.7320508) * s, h = 0.5 * r;
  vec2 a = mod(p, r) - h;
  vec2 b = mod(p - h, r) - h;
  vec2 g = dot(a, a) < dot(b, b) ? a : b;
  return vec4(g, p - g);
}

// ---- phyllotaxis / golden angle
// spherical Fibonacci point i of n (unit sphere, z from +1 to -1)
vec3 kit_phylloSpherePoint(float i, float n) {
  float ph = KIT_TAU * fract(i * KIT_PHI); float z = 1.0 - (2.0 * i + 1.0) / n;
  float s = sqrt(max(0.0, 1.0 - z * z)); return vec3(cos(ph) * s, sin(ph) * s, z);
}
// Fibonacci-lattice basis around the parameter point (phi, z): the zoom level kz picks the Fibonacci
// pair F whose index offsets are the local nearest neighbours; returns the lattice cell corner c and F.
void kit_fiboLattice(float phi, float z, float n, float kz, out vec2 F, out vec2 c) {
  float m = 1.0 - 1.0 / n;
  float k = max(2.0, floor(kz));
  float Fk = pow(KIT_PHI, k) / 2.2360679775;
  F = vec2(floor(Fk + 0.5), floor(Fk * KIT_PHI + 0.5));
  // index step F moves z by -2F/n (ka) and the azimuth by TAU * fract(F * PHI) taken near 0 (kb): fract((F+1) PHI)
  // - (PHI-1) = fract(F PHI + PHI) - fract(PHI). iB inverts the basis (kb.x, -ka.x), (kb.y, -ka.y) in (phi, z - m),
  // m = z of point 0, so c counts lattice steps along F.x and F.y.
  vec2 ka = 2.0 * F / n;
  vec2 kb = KIT_TAU * (fract((F + 1.0) * KIT_PHI) - (KIT_PHI - 1.0));
  mat2 iB = mat2(ka.y, -ka.x, kb.y, -kb.x) / (ka.y * kb.x - ka.x * kb.y);
  c = floor(iB * vec2(phi, z - m));
}
// nearest of n spherical-Fibonacci points to direction p (inverse spherical Fibonacci mapping,
// Keinert et al. 2015; 2x2 lattice candidates — verified exact vs brute force for n = 50..2000).
// Returns (index, chord distance on the unit sphere). Precision: fine up to n ~ 5000 in fp32.
vec2 kit_phylloSphere(vec3 p, float n) {
  p = normalize(p);
  float phi = min(atan(p.y, p.x), KIT_PI), z = p.z;   // min(): as in the reference code, a guard should fp32 atan overshoot PI
  // kz (Keinert et al.): log_{PHI^2}(n PI sqrt5 (1 - z^2)), the Fibonacci index whose neighbour spacing matches the local density
  vec2 F, c;
  kit_fiboLattice(phi, z, n, log(n * KIT_PI * 2.2360679775 * max(1.0 - z * z, 1e-7)) / log(KIT_PHI * KIT_PHI), F, c);
  float bd = 1e9, bi = 0.0;
  for (int s = 0; s < 4; s++) {
    vec2 uv = vec2(float(s & 1), float(s >> 1));
    float i = clamp(floor(dot(F, uv + c) + 0.5), 0.0, n - 1.0);
    vec3 q = kit_phylloSpherePoint(i, n);
    float d2 = dot(q - p, q - p);
    if (d2 < bd) { bd = d2; bi = i; }
  }
  return vec2(bi, sqrt(bd));
}
// Vogel disc point i of n (disc radius R): r = R sqrt((i+0.5)/n), angle = i * golden angle
vec2 kit_phylloPoint(float i, float n, float R) {
  float r = R * sqrt((i + 0.5) / n); float a = KIT_TAU * fract(i * KIT_PHI);
  return r * vec2(cos(a), sin(a));
}
// nearest Vogel disc point (golden-angle phyllotaxis) to p, O(1): the disc is the equal-area image of
// the Fibonacci sphere (rho^2 = (1-z)/2), so the same lattice inversion applies with the disc's own
// zoom level; 4x4 candidates measured in the disc metric (exact vs brute force for n = 50..2000).
// Returns (p - seed, index, distance). Points outside the disc snap to the outer ring.
vec4 kit_phyllo(vec2 p, float n, float R) {
  vec2 u = p / R; float r2 = min(dot(u, u), 1.0);
  float phi = min(atan(u.y, u.x), KIT_PI);
  vec2 F, c;
  // disc zoom level: 4 PI n r2 / sqrt5, i.e. the sphere's n PI sqrt5 (1 - z^2) at z = 1 - 2 r2 (1 - z^2 ~ 4 r2) divided by 5
  // (~1.7 levels lower); not derived, it is the value the 4x4 candidate window was validated with against brute force
  kit_fiboLattice(phi, 1.0 - 2.0 * r2, n, log(4.0 * KIT_PI * n * max(r2, 1e-7) / 2.2360679775) / log(KIT_PHI * KIT_PHI), F, c);
  float bd = 1e20, bi = 0.0; vec2 bq = vec2(0.0);
  for (int s = ENGINE_ZERO; s < 16; s++) {
    vec2 uv = vec2(float(s & 3) - 1.0, float(s >> 2) - 1.0);
    float i = clamp(floor(dot(F, uv + c) + 0.5), 0.0, n - 1.0);
    vec2 q = kit_phylloPoint(i, n, R);
    float d2 = dot(q - p, q - p);
    if (d2 < bd) { bd = d2; bi = i; bq = q; }
  }
  return vec4(p - bq, bi, sqrt(bd));
}

// ---- jittered scatter (non-overlapping): one seed per cell, jitter limited so a disc/ball of radius
// rad around the seed stays inside its own cell -> elements of radius <= rad never overlap and the
// 3x3 (3x3x3) neighbour search returns the true nearest element.
struct KitSeed2 { vec2 c; vec2 id; float d; float rnd; };
struct KitSeed3 { vec3 c; vec3 id; float d; float rnd; };
KitSeed2 kit_scatter2(vec2 p, float cell, float rad) {
  vec2 ip = floor(p / cell); KitSeed2 r; r.d = 1e20; r.c = vec2(0.0); r.id = vec2(0.0); r.rnd = 0.0;
  float jit = max(cell - 2.0 * rad, 0.0);
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    vec2 id = ip + vec2(i, j);
    vec2 c = (id + 0.5) * cell + (kit_hash22(id) - 0.5) * jit;
    float d = length(p - c);
    if (d < r.d) { r.d = d; r.c = c; r.id = id; }
  }
  r.rnd = kit_hash12(r.id + 17.31); return r;
}
KitSeed3 kit_scatter3(vec3 p, float cell, float rad) {
  vec3 ip = floor(p / cell); KitSeed3 r; r.d = 1e20; r.c = vec3(0.0); r.id = vec3(0.0); r.rnd = 0.0;
  float jit = max(cell - 2.0 * rad, 0.0);
  for (int k = -1; k <= 1; k++) for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    vec3 id = ip + vec3(i, j, k);
    vec3 c = (id + 0.5) * cell + (kit_hash33(id) - 0.5) * jit;
    float d = length(p - c);
    if (d < r.d) { r.d = d; r.c = c; r.id = id; }
  }
  r.rnd = kit_hash13(r.id + 17.31); return r;
}
`;

export const SDFKIT_SPLINE = /* glsl */ `
// ================================================================ SDFKIT spline spine
// Data layout (open spline, n = count control points, 2 <= n <= KIT_MAX_CTRL):
//   ctrl[i] = vec4(position xyz, tube radius)
//   aux[i]  = vec4(rotation-minimizing normal N at ctrl[i] (unit, perpendicular to the tangent),
//                  cumulative arc length s at ctrl[i])
// aux is best computed on the CPU with kitSplinePack() (JS, this module) — identical maths; or in the
// shader with kit_splineAux() (O(n) per call: only for small n / one-off use).
// Segment i runs from ctrl[i] (t=0) to ctrl[i+1] (t=1); end segments use reflected phantom points.
// Curve: centripetal Catmull-Rom (alpha = 0.5: no cusps / self-intersections inside a segment),
// written in Hermite -> power form p(t) = a + b t + c t^2 + d t^3 as in [minispline].
#ifndef KIT_SPLINE_SAMPLES
#define KIT_SPLINE_SAMPLES 6    // coarse samples per surviving chunk before Newton refinement
#endif
#ifndef KIT_SPLINE_NEWTON
#define KIT_SPLINE_NEWTON 3
#endif

struct KitSpine {
  float s;   // arc length at the closest point
  float d;   // distance from p to the spine centreline (when culled: lower bound + r, see below)
  vec3 c;    // closest centreline point
  vec3 T;    // unit tangent
  vec3 N;    // rotation-minimizing normal
  vec3 B;    // binormal = cross(T, N)
  float r;   // tube radius at the closest point
  float t;   // segment parameter 0..1
  int seg;   // segment index, -1 if every chunk was culled by maxD
};

void kit_crSeg(in vec4 ctrl[KIT_MAX_CTRL], int n, int i, out vec4 a, out vec4 b, out vec4 c, out vec4 d) {
  vec4 P1 = ctrl[i], P2 = ctrl[i + 1];
  vec4 P0 = i > 0 ? ctrl[i - 1] : 2.0 * P1 - P2;
  vec4 P3 = i + 2 < n ? ctrl[i + 2] : 2.0 * P2 - P1;
  float t01 = sqrt(max(length(P1.xyz - P0.xyz), 1e-6));
  float t12 = sqrt(max(length(P2.xyz - P1.xyz), 1e-6));
  float t23 = sqrt(max(length(P3.xyz - P2.xyz), 1e-6));
  vec4 m1 = (P2 - P1) + t12 * ((P1 - P0) / t01 - (P2 - P0) / (t01 + t12));
  vec4 m2 = (P2 - P1) + t12 * ((P3 - P2) / t23 - (P3 - P1) / (t12 + t23));
  a = P1; b = m1; c = -3.0 * P1 + 3.0 * P2 - 2.0 * m1 - m2; d = 2.0 * P1 - 2.0 * P2 + m1 + m2;
}
vec4 kit_crEval(vec4 a, vec4 b, vec4 c, vec4 d, float t) { return a + t * (b + t * (c + t * d)); }
vec4 kit_crTan(vec4 b, vec4 c, vec4 d, float t) { return b + t * (2.0 * c + 3.0 * t * d); }
vec4 kit_crAcc(vec4 c, vec4 d, float t) { return 2.0 * c + 6.0 * t * d; }
vec4 kit_splinePos(in vec4 ctrl[KIT_MAX_CTRL], int n, int i, float t) { vec4 a, b, c, d; kit_crSeg(ctrl, n, i, a, b, c, d); return kit_crEval(a, b, c, d, t); }
vec3 kit_splineTan(in vec4 ctrl[KIT_MAX_CTRL], int n, int i, float t) { vec4 a, b, c, d; kit_crSeg(ctrl, n, i, a, b, c, d); return normalize(kit_crTan(b, c, d, t).xyz); }
// arc length from 0 to t, 3-point Gauss-Legendre on |p'| (kitSplinePack uses the same rule at t=1)
float kit_segArc(vec4 b, vec4 c, vec4 d, float t) {
  float h = 0.5 * t;
  float l0 = length(kit_crTan(b, c, d, h * (1.0 - 0.7745966692)).xyz);
  float l1 = length(kit_crTan(b, c, d, h).xyz);
  float l2 = length(kit_crTan(b, c, d, h * (1.0 + 0.7745966692)).xyz);
  return h * (0.5555555556 * (l0 + l2) + 0.8888888889 * l1);
}
// in-shader aux build: double-reflection rotation-minimizing frames (Wang et al. 2008) + arc table.
// First normal = the component of up0 perpendicular to the first tangent.
void kit_splineAux(in vec4 ctrl[KIT_MAX_CTRL], int n, vec3 up0, out vec4 aux[KIT_MAX_CTRL]) {
  vec4 a, b, c, d;
  kit_crSeg(ctrl, n, 0, a, b, c, d);
  vec3 T0 = normalize(b.xyz);
  vec3 N0 = up0 - T0 * dot(up0, T0);
  if (dot(N0, N0) < 1e-8) N0 = abs(T0.y) < 0.9 ? cross(T0, vec3(0, 1, 0)) : cross(T0, vec3(1, 0, 0));
  N0 = normalize(N0);
  float s = 0.0;
  for (int i = ENGINE_ZERO; i < KIT_MAX_CTRL; i++) aux[i] = vec4(0.0);
  aux[0] = vec4(N0, 0.0);
  for (int i = ENGINE_ZERO; i < KIT_MAX_CTRL - 1; i++) {
    if (i >= n - 1) break;
    kit_crSeg(ctrl, n, i, a, b, c, d);
    // transport across the segment in 4 sub-steps
    vec3 x0 = a.xyz, t0 = normalize(b.xyz);
    for (int k = 1; k <= 4; k++) {
      float tt = float(k) / 4.0;
      vec3 x1 = kit_crEval(a, b, c, d, tt).xyz, t1 = normalize(kit_crTan(b, c, d, tt).xyz);
      vec3 v1 = x1 - x0; float c1 = dot(v1, v1);
      if (c1 > 1e-12) {
        vec3 rL = N0 - (2.0 / c1) * dot(v1, N0) * v1; vec3 tL = t0 - (2.0 / c1) * dot(v1, t0) * v1;
        vec3 v2 = t1 - tL; float c2 = dot(v2, v2);
        N0 = c2 > 1e-12 ? rL - (2.0 / c2) * dot(v2, rL) * v2 : rL;
      }
      N0 = normalize(N0 - t1 * dot(N0, t1));
      x0 = x1; t0 = t1;
    }
    s += kit_segArc(b, c, d, 1.0);
    aux[i + 1] = vec4(N0, s);
  }
}

// Closest point on the spine. Chunk = one segment. Per-chunk bound: the segment lies inside the
// convex hull of its Bezier control points (P1, P1+m1/3, P2-m2/3, P2) [bezierbbox], so the distance
// to that AABB is a lower bound on the centreline distance. A chunk is refined (KIT_SPLINE_SAMPLES
// coarse samples + KIT_SPLINE_NEWTON Newton steps on dot(C(t)-p, C'(t)) = 0) only when its bound is
// below the best distance so far AND its bound minus its max radius is < maxD.
// If every chunk is farther than maxD (surface distance), returns seg = -1, r = 0 and d = a lower
// bound of the tube surface distance — so (sp.d - sp.r) is ALWAYS usable as a tube SDF / bound.
// Pass maxD = 1e20 to always get the exact closest point.
KitSpine kit_splineClosest(vec3 p, in vec4 ctrl[KIT_MAX_CTRL], in vec4 aux[KIT_MAX_CTRL], int n, float maxD) {
  float best2 = 1e30, bestT = 0.0, lowB = 1e20; int bestI = -1;
  vec4 ba, bb, bc, bd;
  for (int i = ENGINE_ZERO; i < KIT_MAX_CTRL - 1; i++) {
    if (i >= n - 1) break;
    vec4 a, b, c, d;
    kit_crSeg(ctrl, n, i, a, b, c, d);
    vec4 B1 = a + b / 3.0, B2 = a + b + c + d - (b + 2.0 * c + 3.0 * d) / 3.0, B3 = a + b + c + d;
    vec4 lo = min(min(a, B1), min(B2, B3)), hi = max(max(a, B1), max(B2, B3));
    float hb = max(kit_bAABB(p, lo.xyz, hi.xyz), 0.0);
    float surfB = hb - max(hi.w, 0.0);
    lowB = min(lowB, surfB);
    if (surfB > maxD || hb * hb >= best2) continue;
    // coarse
    float bt = 0.0, b2 = 1e30;
    for (int k = ENGINE_ZERO; k <= KIT_SPLINE_SAMPLES; k++) {
      float t = float(k) / float(KIT_SPLINE_SAMPLES);
      vec3 q = kit_crEval(a, b, c, d, t).xyz - p; float q2 = dot(q, q);
      if (q2 < b2) { b2 = q2; bt = t; }
    }
    // Newton refine
    for (int k = ENGINE_ZERO; k < KIT_SPLINE_NEWTON; k++) {
      vec3 q = kit_crEval(a, b, c, d, bt).xyz - p;
      vec3 t1 = kit_crTan(b, c, d, bt).xyz, t2 = kit_crAcc(c, d, bt).xyz;
      float g = dot(q, t1), gp = dot(t1, t1) + dot(q, t2);
      bt = clamp(bt - g / max(gp, 1e-3 * dot(t1, t1)), 0.0, 1.0);
    }
    vec3 q = kit_crEval(a, b, c, d, bt).xyz - p; b2 = dot(q, q);
    if (b2 < best2) { best2 = b2; bestT = bt; bestI = i; ba = a; bb = b; bc = c; bd = d; }
  }
  KitSpine sp;
  sp.seg = bestI; sp.t = bestT;
  if (bestI < 0) {
    sp.s = 0.0; sp.d = max(lowB, 0.0); sp.r = 0.0; sp.c = ctrl[0].xyz;
    sp.T = vec3(1, 0, 0); sp.N = vec3(0, 1, 0); sp.B = vec3(0, 0, 1);
    return sp;
  }
  vec4 cp = kit_crEval(ba, bb, bc, bd, bestT);
  sp.c = cp.xyz; sp.r = cp.w; sp.d = sqrt(best2);
  sp.T = normalize(kit_crTan(bb, bc, bd, bestT).xyz);
  vec4 A0 = aux[bestI], A1 = aux[bestI + 1];
  vec3 N = mix(A0.xyz, A1.xyz, bestT);               // RMF normals at the ends, re-orthogonalised
  N = N - sp.T * dot(N, sp.T);
  sp.N = normalize(dot(N, N) > 1e-10 ? N : A0.xyz);
  sp.B = cross(sp.T, sp.N);
  sp.s = A0.w + kit_segArc(bb, bc, bd, bestT);
  return sp;
}
// Same closest-point query, but each chunk is rejected from its uploaded tube sphere before the cubic
// is built. bnd[i].xyz / .w = bounding sphere of segment i's tube (Bezier hull [bezierbbox] expanded
// by the max radius of the four hull points). w <= 0 means "no sphere". The sphere test is the
// [sdfbounding] early-out: a chunk whose surface cannot be closer than maxD, or cannot beat the best
// centreline so far, is skipped. Chunks that survive are refined exactly as kit_splineClosest.
KitSpine kit_splineClosestB(vec3 p, in vec4 ctrl[KIT_MAX_CTRL], in vec4 aux[KIT_MAX_CTRL], in vec4 bnd[KIT_MAX_CTRL], int n, float maxD) {
  float best2 = 1e30, bestT = 0.0, lowB = 1e20; int bestI = -1;
  vec4 ba, bb, bc, bd;
  for (int i = ENGINE_ZERO; i < KIT_MAX_CTRL - 1; i++) {
    if (i >= n - 1) break;
    if (bnd[i].w > 0.0) {
      float surfB = length(p - bnd[i].xyz) - bnd[i].w;
      lowB = min(lowB, surfB);
      if (surfB > maxD) continue;
      if (surfB > 0.0 && surfB * surfB >= best2) continue;
    }
    vec4 a, b, c, d;
    kit_crSeg(ctrl, n, i, a, b, c, d);
    vec4 B1 = a + b / 3.0, B2 = a + b + c + d - (b + 2.0 * c + 3.0 * d) / 3.0, B3 = a + b + c + d;
    vec4 lo = min(min(a, B1), min(B2, B3)), hi = max(max(a, B1), max(B2, B3));
    float hb = max(kit_bAABB(p, lo.xyz, hi.xyz), 0.0);
    float surfB = hb - max(hi.w, 0.0);
    lowB = min(lowB, surfB);
    if (surfB > maxD || hb * hb >= best2) continue;
    float bt = 0.0, b2 = 1e30;
    for (int k = ENGINE_ZERO; k <= KIT_SPLINE_SAMPLES; k++) {
      float t = float(k) / float(KIT_SPLINE_SAMPLES);
      vec3 q = kit_crEval(a, b, c, d, t).xyz - p; float q2 = dot(q, q);
      if (q2 < b2) { b2 = q2; bt = t; }
    }
    for (int k = ENGINE_ZERO; k < KIT_SPLINE_NEWTON; k++) {
      vec3 q = kit_crEval(a, b, c, d, bt).xyz - p;
      vec3 t1 = kit_crTan(b, c, d, bt).xyz, t2 = kit_crAcc(c, d, bt).xyz;
      float g = dot(q, t1), gp = dot(t1, t1) + dot(q, t2);
      bt = clamp(bt - g / max(gp, 1e-3 * dot(t1, t1)), 0.0, 1.0);
    }
    vec3 q = kit_crEval(a, b, c, d, bt).xyz - p; b2 = dot(q, q);
    if (b2 < best2) { best2 = b2; bestT = bt; bestI = i; ba = a; bb = b; bc = c; bd = d; }
  }
  KitSpine sp;
  sp.seg = bestI; sp.t = bestT;
  if (bestI < 0) {
    sp.s = 0.0; sp.d = max(lowB, 0.0); sp.r = 0.0; sp.c = ctrl[0].xyz;
    sp.T = vec3(1, 0, 0); sp.N = vec3(0, 1, 0); sp.B = vec3(0, 0, 1);
    return sp;
  }
  vec4 cp = kit_crEval(ba, bb, bc, bd, bestT);
  sp.c = cp.xyz; sp.r = cp.w; sp.d = sqrt(best2);
  sp.T = normalize(kit_crTan(bb, bc, bd, bestT).xyz);
  vec4 A0 = aux[bestI], A1 = aux[bestI + 1];
  vec3 N = mix(A0.xyz, A1.xyz, bestT);
  N = N - sp.T * dot(N, sp.T);
  sp.N = normalize(dot(N, N) > 1e-10 ? N : A0.xyz);
  sp.B = cross(sp.T, sp.N);
  sp.s = A0.w + kit_segArc(bb, bc, bd, bestT);
  return sp;
}
mat3 kit_spineFrame(KitSpine sp) { return mat3(sp.T, sp.N, sp.B); }
// Forward skeleton bend [minispline]: straight.z is arc length from ctrl[0], straight.x is the offset
// along the rotation-minimising normal, straight.y along the binormal. The cubic is the centripetal
// Catmull-Rom in power form; t is Newton-refined so the Gauss arc length matches (same rule as
// kit_segArc). The frame itself is the double-reflection RMF stored in aux (Wang et al. 2008), not a
// Quilez article — kit_splineClosest is the inverse map.
vec3 kit_skelBend(vec3 straight, in vec4 ctrl[KIT_MAX_CTRL], in vec4 aux[KIT_MAX_CTRL], int n) {
  float sTarget = straight.z;
  int seg = 0;
  for (int i = ENGINE_ZERO; i < KIT_MAX_CTRL - 1; i++) {
    if (i + 1 >= n) break;
    seg = i;
    if (aux[i + 1].w >= sTarget) break;
  }
  vec4 a, b, c, d;
  kit_crSeg(ctrl, n, seg, a, b, c, d);
  float s0 = aux[seg].w;
  float t = clamp((sTarget - s0) / max(aux[seg + 1].w - s0, 1e-4), 0.0, 1.0);
  for (int k = ENGINE_ZERO; k < 3; k++) {
    float g = kit_segArc(b, c, d, t) - (sTarget - s0);
    float gp = max(length(kit_crTan(b, c, d, t).xyz), 1e-3);
    t = clamp(t - g / gp, 0.0, 1.0);
  }
  vec3 cP = kit_crEval(a, b, c, d, t).xyz;
  vec3 T = normalize(kit_crTan(b, c, d, t).xyz);
  vec3 N = mix(aux[seg].xyz, aux[seg + 1].xyz, t);
  N = N - T * dot(N, T);
  if (dot(N, N) < 1e-10) N = abs(T.y) < 0.9 ? cross(T, vec3(0.0, 1.0, 0.0)) : cross(T, vec3(1.0, 0.0, 0.0));
  N = normalize(N);
  vec3 B = cross(T, N);
  return cP + straight.x * N + straight.y * B;
}
// tube SDF around the spine (radius from ctrl.w). Exact for constant radius; for slowly varying radius
// it is a close bound (divide by sqrt(1 + (dr/ds)^2) if the radius changes fast).
float kit_tube(vec3 p, in vec4 ctrl[KIT_MAX_CTRL], in vec4 aux[KIT_MAX_CTRL], int n) {
  KitSpine sp = kit_splineClosest(p, ctrl, aux, n, 1e20); return sp.d - sp.r;
}

// ---- surface coordinates on the tube
// u = arc length, v = angle around the spine from N towards B (-pi..pi), h = height above the tube surface
vec3 kit_surfUV(vec3 p, KitSpine sp) {
  vec3 q = p - sp.c; return vec3(sp.s, atan(dot(q, sp.B), dot(q, sp.N)), sp.d - sp.r);
}
// Cell placement in (u, v): rows every du along u, countV cells around (integer -> seamless wrap),
// odd rows shifted by stagger*half a cell (stagger = 1 -> hex-like packing of scales/plates).
// nb = neighbour offset (row, column): use ivec2(0) for the owning cell; to allow elements that
// overlap their cell, loop nb over {-1,0,1}^2 (or the 2x2 towards sign(q)) and min the element SDFs.
// Returns q = (along u [m], around v [m, arc at the tube surface radius r], h [m]) relative to the
// cell centre, id = (row, column mod countV), rnd = per-cell hash in [0,1).
struct KitCell { vec3 q; vec2 id; float rnd; };
KitCell kit_placeOnSurface(vec3 uvh, float r, float du, float countV, float stagger, ivec2 nb) {
  KitCell k;
  float iu = floor(uvh.x / du + 0.5) + float(nb.x);
  float off = stagger * 0.5 * mod(iu, 2.0);
  float an = KIT_TAU / countV;
  float iv = floor(uvh.y / an - off + 0.5) + float(nb.y);
  float dv = uvh.y - (iv + off) * an;
  dv = dv - KIT_TAU * floor(dv / KIT_TAU + 0.5);       // wrap to [-pi, pi]
  k.q = vec3(uvh.x - iu * du, dv * r, uvh.z);
  k.id = vec2(iu, mod(iv, countV));
  k.rnd = kit_hash12(k.id + vec2(31.7, 11.3));
  return k;
}
// cell-local vector (along T, around = B-ish tangent direction at angle v, up = surface normal) -> world
vec3 kit_surfToWorld(KitSpine sp, float v, vec3 q) {
  vec3 up = cos(v) * sp.N + sin(v) * sp.B;
  vec3 around = -sin(v) * sp.N + cos(v) * sp.B;
  return q.x * sp.T + q.y * around + q.z * up;
}
`;

export const SDFKIT_GLSL = SDFKIT_CORE + SDFKIT_BOUNDS + SDFKIT_DEFORM + SDFKIT_PATTERN + SDFKIT_SPLINE;

// ---------------------------------------------------------------------------------------------------
// JS side: precompute aux (RMF normals + arc length table) with the same maths as the GLSL.
// points: array of [x, y, z, r]. Returns { ctrl, aux, bnd: Float32Array(4*maxCtrl), count, length }.
// bnd[i] = (centre.xyz, radius) of a sphere around segment i's tube.
//   gl.uniform4fv(loc('kitCtrl'), pack.ctrl); gl.uniform4fv(loc('kitAux'), pack.aux); gl.uniform1i(loc('kitCount'), pack.count)
// up0: initial normal hint (default +Y).
export function kitSplinePack(points, maxCtrl = 24, up0 = [0, 1, 0]) {
  const n = points.length;
  if (n < 2 || n > maxCtrl) throw new Error(`kitSplinePack: need 2..${maxCtrl} control points, got ${n}`);
  const P = points.map((q) => [q[0], q[1], q[2], q[3] ?? 0]);
  const sub = (a, b) => a.map((x, i) => x - b[i]), add = (a, b) => a.map((x, i) => x + b[i]);
  const mul = (a, s) => a.map((x) => x * s);
  const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const len3 = (a) => Math.sqrt(dot3(a, a));
  const norm3 = (a) => { const l = len3(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const seg = (i) => {
    const P1 = P[i], P2 = P[i + 1];
    const P0 = i > 0 ? P[i - 1] : sub(mul(P1, 2), P2);
    const P3 = i + 2 < n ? P[i + 2] : sub(mul(P2, 2), P1);
    const t01 = Math.sqrt(Math.max(len3(sub(P1, P0)), 1e-6)), t12 = Math.sqrt(Math.max(len3(sub(P2, P1)), 1e-6)), t23 = Math.sqrt(Math.max(len3(sub(P3, P2)), 1e-6));
    const m1 = add(sub(P2, P1), mul(sub(mul(sub(P1, P0), 1 / t01), mul(sub(P2, P0), 1 / (t01 + t12))), t12));
    const m2 = add(sub(P2, P1), mul(sub(mul(sub(P3, P2), 1 / t23), mul(sub(P3, P1), 1 / (t12 + t23))), t12));
    const a = P1, b = m1, c = sub(sub(add(mul(P1, -3), mul(P2, 3)), mul(m1, 2)), m2), d = add(add(sub(mul(P1, 2), mul(P2, 2)), m1), m2);
    return { a, b, c, d };
  };
  const ev = (s, t) => add(s.a, mul(add(s.b, mul(add(s.c, mul(s.d, t)), t)), t));
  const tan = (s, t) => add(s.b, mul(add(mul(s.c, 2), mul(s.d, 3 * t)), t));
  const arc = (s, t) => { const h = 0.5 * t, g = 0.7745966692;
    return h * (0.5555555556 * (len3(tan(s, h * (1 - g))) + len3(tan(s, h * (1 + g)))) + 0.8888888889 * len3(tan(s, h))); };
  const aux = new Float32Array(4 * maxCtrl), ctrl = new Float32Array(4 * maxCtrl);
  P.forEach((q, i) => ctrl.set(q, 4 * i));
  let s0 = seg(0); const T0 = norm3(s0.b);
  let N = sub(up0, mul(T0, dot3(up0, T0)));
  if (dot3(N, N) < 1e-8) N = Math.abs(T0[1]) < 0.9 ? cross(T0, [0, 1, 0]) : cross(T0, [1, 0, 0]);
  N = norm3(N); aux.set([...N, 0], 0);
  let s = 0;
  for (let i = 0; i < n - 1; i++) {
    const sg = seg(i);
    let x0 = sg.a.slice(0, 3), t0 = norm3(sg.b);
    for (let k = 1; k <= 16; k++) {   // finer transport than the shader version (same result to ~1e-4)
      const tt = k / 16, x1 = ev(sg, tt).slice(0, 3), t1 = norm3(tan(sg, tt));
      const v1 = sub(x1, x0), c1 = dot3(v1, v1);
      if (c1 > 1e-12) {
        const rL = sub(N, mul(v1, (2 / c1) * dot3(v1, N))), tL = sub(t0, mul(v1, (2 / c1) * dot3(v1, t0)));
        const v2 = sub(t1, tL), c2 = dot3(v2, v2);
        N = c2 > 1e-12 ? sub(rL, mul(v2, (2 / c2) * dot3(v2, rL))) : rL;
      }
      N = norm3(sub(N, mul(t1, dot3(N, t1))));
      x0 = x1; t0 = t1;
    }
    s += arc(sg, 1);
    aux.set([...N, s], 4 * (i + 1));
  }
  // tube sphere per segment: AABB of the cubic's Bezier hull, expanded by the max hull radius [bezierbbox]
  const bnd = new Float32Array(4 * maxCtrl);
  for (let i = 0; i < n - 1; i++) {
    const sg = seg(i);
    const B0 = sg.a;
    const B1 = add(sg.a, mul(sg.b, 1 / 3));
    const B3 = add(add(add(sg.a, sg.b), sg.c), sg.d);
    const B2 = sub(B3, mul(add(sg.b, add(mul(sg.c, 2), mul(sg.d, 3))), 1 / 3));
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity, mw = 0;
    for (const B of [B0, B1, B2, B3]) {
      x0 = Math.min(x0, B[0]); y0 = Math.min(y0, B[1]); z0 = Math.min(z0, B[2]);
      x1 = Math.max(x1, B[0]); y1 = Math.max(y1, B[1]); z1 = Math.max(z1, B[2]);
      mw = Math.max(mw, B[3]);
    }
    bnd.set([0.5 * (x0 + x1), 0.5 * (y0 + y1), 0.5 * (z0 + z1), 0.5 * Math.hypot(x1 - x0, y1 - y0, z1 - z0) + Math.max(0, mw)], 4 * i);
  }
  return { ctrl, aux, bnd, count: n, length: s };
}
// Bake a spline into GLSL constants (no engine uniform-array support needed; recompile on change):
//   const vec4 <name>Ctrl[KIT_MAX_CTRL] = vec4[](...); const vec4 <name>Aux[KIT_MAX_CTRL] = ...;
//   const int <name>Count = n; const float <name>Length = L;
export function kitSplineGLSL(points, name = 'kit', maxCtrl = 24, up0 = [0, 1, 0]) {
  const pk = kitSplinePack(points, maxCtrl, up0);
  const f = (x) => { const s = (+x).toPrecision(8); return /[.e]/.test(s) ? s : s + '.0'; };
  const arr = (a) => Array.from({ length: maxCtrl }, (_, i) => `vec4(${[0, 1, 2, 3].map((k) => f(a[4 * i + k])).join(', ')})`).join(',\n  ');
  return `const vec4 ${name}Ctrl[KIT_MAX_CTRL] = vec4[KIT_MAX_CTRL](\n  ${arr(pk.ctrl)});\n` +
    `const vec4 ${name}Aux[KIT_MAX_CTRL] = vec4[KIT_MAX_CTRL](\n  ${arr(pk.aux)});\n` +
    `const int ${name}Count = ${pk.count};\nconst float ${name}Length = ${f(pk.length)};\n`;
}
