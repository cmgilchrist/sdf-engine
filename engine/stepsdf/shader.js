// GLSL for the STEP-SDF raymarcher. Everything visible is sphere-traced from SDF data; the only
// geometry is the fullscreen triangle that runs these fragment shaders.
//
// SDF/lighting formulas after Inigo Quilez (iquilezles.org, MIT-licensed snippets): opExtrusion,
// opRevolution, sdBox/sdRoundBox, capped cylinder, sdArc, slab box intersection, improved soft
// shadows (rmshadows, with Aaltonen's closest-point estimate), 5-tap SDF AO, tetrahedral normals.
// Camera-ray / background conventions adapted from implicit.js (MIT, earthtojake) render.js.

export const TEX_W = 2048; // width of every 2D data texture (texels)

export const fullscreenVertex = /* glsl */ `
in vec3 position;
out vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

/**
 * @param {object} d defines: MAXG, MAXM, MAX_STEPS, SHADOW_STEPS, AO_TAPS, REFLECT (0/1), MAX_NODES_VISIT
 */
export function marchFragment(d) {
  return /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler3D;

#define TW ${TEX_W}
#define TWS ${Math.log2(TEX_W)}
#define MAXG ${d.MAXG}
#define MAXM ${d.MAXM}
#define MAX_STEPS ${d.MAX_STEPS}
#define SHADOW_STEPS ${d.SHADOW_STEPS}
#define AO_TAPS ${d.AO_TAPS}
#define REFLECT ${d.REFLECT}
#define MAX_VISIT ${d.MAX_NODES_VISIT}
#define PROBE ${d.PROBE | 0}
#define COUNT ${d.COUNT | 0}
#define PI 3.14159265358979
#define TAU 6.28318530717959

uniform sampler2D uInst;   // 4 texels / instance (BVH order)
uniform sampler2D uShape;  // 5 texels / shape
uniform sampler2D uPrim;   // 7 texels / prim
uniform sampler2D uSeg;    // 3 texels / segment
uniform sampler2D uBmap;   // 1 texel / coarse cell (RG)
uniform sampler2D uNode;   // 2 texels / BVH node
uniform sampler3D uAtlas;  // R8 bricks
uniform vec3 uAtlasDims;
uniform sampler2D uPrev;   // accumulation history

uniform vec4 uGroupXf[MAXG * 3]; // world -> group-local, rows
uniform int uGroupRoot[MAXG];
uniform int uGroupCount;
uniform vec4 uMatA[MAXM];  // linear baseColor, metalness
uniform vec4 uMatB[MAXM];  // roughness, clearcoat, noise, transmission
uniform vec4 uMatC[MAXM];  // procedural kind (0 none,1 cast,2 paint,3 brushed), 0,0,0

uniform vec2 uRes;
uniform vec2 uJitter;
uniform float uFrame;      // sample index (for stochastic terms)
uniform float uBlend;      // weight of the new sample (1/(n+1)), 1 = no history
uniform vec3 uCamPos;
uniform mat4 uCamWorld;
uniform mat4 uProjInv;
uniform float uPixAng;     // radians per pixel (vertical)
uniform float uGroundY;
uniform vec3 uCenter;      // model bounds center (viewer world)
uniform float uRadius;     // model bounds radius
uniform vec3 uSunDir;
uniform vec3 uSunCol;
uniform float uAoScale;    // mm
uniform float uShadowK;
uniform int uMode;         // 0 beauty, 1 pick
uniform vec2 uPickNdc;
uniform int uDebug;       // 0 off, 1 shadow, 2 AO, 3 normal, 4 albedo

in vec2 vUv;
out vec4 fragColor;

#if COUNT
float cEval = 0.0, cPrim = 0.0, cSeg = 0.0, cNode = 0.0, cFetch = 0.0, cAtlas = 0.0, cCoarse = 0.0, cStep = 0.0; // debug work counters (COUNT define)
#endif
// ---------------------------------------------------------------- fetch helpers
vec4 fetch(sampler2D s, int i) {
#if COUNT
  cFetch += 1.0;
#endif
  return texelFetch(s, ivec2(i & (TW - 1), i >> TWS), 0);
}

float maxc(vec3 v) { return max(v.x, max(v.y, v.z)); }
float minc(vec3 v) { return min(v.x, min(v.y, v.z)); }
float dot2(vec2 v) { return dot(v, v); }
float cross2(vec2 a, vec2 b) { return a.x * b.y - a.y * b.x; }

// IQ sdBox
float sdBox(vec3 p, vec3 b) {
  vec3 q = abs(p) - b;
  return length(max(q, 0.0)) + min(maxc(q), 0.0);
}
// distance from p to an AABB (0 inside)
float boxDistOut(vec3 p, vec3 mn, vec3 mx) {
  return length(max(max(mn - p, p - mx), 0.0));
}
// IQ slab test; returns (tnear, tfar)
vec2 slab(vec3 ro, vec3 invd, vec3 mn, vec3 mx) {
  vec3 t0 = (mn - ro) * invd;
  vec3 t1 = (mx - ro) * invd;
  vec3 tmin = min(t0, t1), tmax = max(t0, t1);
  return vec2(maxc(tmin), minc(tmax));
}
vec3 safeInv(vec3 d) {
  return 1.0 / vec3(abs(d.x) > 1e-9 ? d.x : 1e-9, abs(d.y) > 1e-9 ? d.y : 1e-9, abs(d.z) > 1e-9 ? d.z : 1e-9);
}

// ---------------------------------------------------------------- 2D profile SDF
// segment texels, per profile: all LINEs first (1 texel each: x0,y0,x1,y1), then ARCs (3 texels each)
//                 ARC   t0=(1|2,cx,cy,r) t1=(sx,sy,ex,ey) t2=(mx,my,sinHalf,cosHalf)  (2 = full circle)
// (min distance and even-odd parity are order-independent, so lines-first changes no result)
// signed distance = min unsigned distance * (even-odd inside ? -1 : 1)
float profile(vec2 p, int s0, int nl, int na) {
  float dmin = 1e20;
  bool inside = false;
  for (int k = 0; k < nl; k++) {
#if COUNT
    cSeg += 1.0;
#endif
    vec4 l = fetch(uSeg, s0 + k);
    vec2 a = l.xy, b = l.zw;
    vec2 pa = p - a, ba = b - a;
    float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-20), 0.0, 1.0);
    dmin = min(dmin, dot2(pa - ba * h));
    if ((a.y > p.y) != (b.y > p.y)) {
      if (p.x < a.x + (p.y - a.y) * ba.x / ba.y) inside = !inside;
    }
  }
  for (int k = 0; k < na; k++) {
#if COUNT
    cSeg += 1.0;
#endif
    int si = s0 + nl + k * 3;
    vec4 t0 = fetch(uSeg, si);
    vec4 t1 = fetch(uSeg, si + 1);
    vec4 t2 = fetch(uSeg, si + 2);
    vec2 c = t0.yz; float r = t0.w;
    vec2 q = p - c;
    // IQ sdArc in the arc's symmetric frame (mid direction = +y)
    vec2 m = t2.xy, sc = t2.zw;
    vec2 lq = vec2(abs(cross2(q, m)), dot(q, m));
    float du = (sc.y * lq.x > sc.x * lq.y) ? length(lq - sc * r) : abs(length(q) - r);
    dmin = min(dmin, du * du);
    // parity: crossings(arc) = crossings(chord) xor inside(region between arc and chord)
    bool inC = dot(q, q) < r * r;
    if (t0.x > 1.5) {
      if (inC) inside = !inside;
    } else {
      vec2 a = t1.xy, b = t1.zw, ba = b - a;
      if ((a.y > p.y) != (b.y > p.y)) {
        if (p.x < a.x + (p.y - a.y) * ba.x / ba.y) inside = !inside;
      }
      if (inC && cross2(ba, p - a) * cross2(ba, c + m * r - a) > 0.0) inside = !inside;
    }
  }
  float d = sqrt(dmin);
  return inside ? -d : d;
}

// ---------------------------------------------------------------- shapes
struct Shape {
  int kind;        // 0 exact, 1 grid
  vec3 bmin, bmax; // shape-local AABB
  int p0, nu, ns;  // prims: start, union count, subtract count (unions first)
  int boff;        // bmap offset (cells)
  float h, band;
  vec3 org;
  vec3 nb;         // bricks per axis
};

Shape getShape(int id) {
  int b = id * 5;
  vec4 a = fetch(uShape, b), c = fetch(uShape, b + 1), e = fetch(uShape, b + 2), f = fetch(uShape, b + 3), g = fetch(uShape, b + 4);
  Shape s;
  s.bmin = a.xyz; s.kind = int(a.w);
  s.bmax = c.xyz; s.p0 = int(c.w);
  s.nu = int(e.x); s.ns = int(e.y); s.boff = int(e.z); s.h = e.w;
  s.org = f.xyz; s.band = f.w;
  s.nb = g.xyz;
  return s;
}

// prim texels: t0..t2 M rows (shape-local -> prim-local), t3 (type, segTexel, arcCount, P15),
//              t4 (P16, P17, P18, op), t5 (box center, lineCount), t6 (box half, 0)   [prim-local bound]
// Written so that profile() has exactly one call site (ANGLE inlines everything).
float primEval(vec3 p, int pi, float cull, out bool culled) {
  int b = pi * 7;
  vec4 r0 = fetch(uPrim, b), r1 = fetch(uPrim, b + 1), r2 = fetch(uPrim, b + 2);
  vec3 q = vec3(dot(r0.xyz, p) + r0.w, dot(r1.xyz, p) + r1.w, dot(r2.xyz, p) + r2.w);
  vec4 bc = fetch(uPrim, b + 5), bh = fetch(uPrim, b + 6);
  float lb = sdBox(q - bc.xyz, bh.xyz);
  culled = lb >= cull;
  if (culled) return lb;
#if COUNT
  cPrim += 1.0;
#endif
  vec4 h0 = fetch(uPrim, b + 3), h1 = fetch(uPrim, b + 4);
  int type = int(h0.x);
  if (type == 3) { // BOX / IQ sdRoundBox
    vec3 hb = vec3(h0.w, h1.x, h1.y);
    float rr = h1.z;
    vec3 qq = abs(q) - hb + rr;
    return length(max(qq, 0.0)) + min(maxc(qq), 0.0) - rr;
  }
  if (type == 4) { // CYLINDER (IQ capped cylinder), axis z
    vec2 dd = abs(vec2(length(q.xy), q.z)) - vec2(h0.w, h1.x);
    return min(max(dd.x, dd.y), 0.0) + length(max(dd, 0.0));
  }
  // EXTRUDE: one profile evaluation. REVOLVE outside a partial wedge: min over both end caps of the
  // planar-region distance sqrt(max(d2(q'),0)^2 + dperp^2). Loop keeps a single profile() call site.
  bool outside = false;
  float r = length(q.xy), th = 0.0;
  if (type == 2 && h0.w < TAU - 1e-6) {
    th = atan(q.y, q.x);
    if (th < 0.0) th += TAU;
    outside = th > h0.w;
  }
  float best = 1e20, d2 = 0.0;
  for (int c = 0; c < 2; c++) {
    vec2 q2 = type == 1 ? q.xy : vec2(r, q.z);
    float dperp = 0.0;
    if (outside) {
      float phi = c == 0 ? 0.0 : h0.w;
      vec2 dir = vec2(cos(phi), sin(phi));
      q2 = vec2(dot(q.xy, dir), q.z);
      dperp = abs(cross2(dir, q.xy));
    }
    d2 = profile(q2, int(h0.y), int(bc.w), int(h0.z));
    if (outside) { float m = max(d2, 0.0); best = min(best, sqrt(m * m + dperp * dperp)); }
    else break;
  }
  if (type == 1) { // IQ opExtrusion
    vec2 w = vec2(d2, abs(q.z) - h0.w);
    return min(max(w.x, w.y), 0.0) + length(max(w, 0.0));
  }
  if (outside) return best;
  if (h0.w < TAU - 1e-6 && d2 < 0.0) { // inside a partial sweep: also bounded by the cap planes
    float dl = min(th, h0.w - th);
    d2 = max(d2, -(dl < 0.5 * PI ? r * sin(dl) : r));
  }
  return d2; // IQ opRevolution
}

// shape value = max(min(unions), -min(subtracts)); unions are stored first
float sdExact(vec3 p, Shape s) {
  float du = 1e20, ds = 1e20;
  int n = s.nu + s.ns;
  for (int i = 0; i < n; i++) {
    bool uni = i < s.nu;
    bool c;
    float d = primEval(p, s.p0 + i, uni ? du : min(ds, -du), c);
    if (!c) { if (uni) du = min(du, d); else ds = min(ds, d); }
  }
  return s.ns > 0 ? max(du, -ds) : du;
}

// shadow rays want a smooth far-field estimate for the penumbra (k*d/t) while stepping conservatively:
// sdGrid writes it here when gWantApprox is set (keeps a single sdShape call site)
bool gWantApprox = false;
float gGridApprox = 0.0;

// coarse-cell centre distance (bmap .y) — trilinear over the 8 surrounding cell centres
float gridCoarse(vec3 gc, Shape s) {
#if COUNT
  cCoarse += 1.0;
#endif
  vec3 f = gc * 0.125 - 0.5;
  vec3 i0 = floor(f), w = f - i0;
  float acc = 0.0;
  for (int k = 0; k < 8; k++) {
    vec3 o = vec3(k & 1, (k >> 1) & 1, (k >> 2) & 1);
    vec3 c = clamp(i0 + o, vec3(0.0), s.nb - 1.0);
    float cd = fetch(uBmap, s.boff + int(c.x + s.nb.x * (c.y + s.nb.y * c.z))).y;
    vec3 ww = mix(1.0 - w, w, o);
    acc += cd * ww.x * ww.y * ww.z;
  }
  return acc;
}

// approx: smooth far-field (for AO); otherwise conservative (for marching)
float sdGrid(vec3 p, Shape s, bool approx) {
  vec3 g = (p - s.org) / s.h;          // voxel coords
  vec3 gmax = s.nb * 8.0;
  vec3 gc = clamp(g, vec3(0.0), gmax);
  float dOut = length(g - gc) * s.h;
  vec3 c = min(floor(gc * 0.125), s.nb - 1.0);
  int cell = s.boff + int(c.x + s.nb.x * (c.y + s.nb.y * c.z));
  vec2 bm = fetch(uBmap, cell).xy;
  float floorD = s.band - 0.87 * s.h; // no sample of an empty cell is closer than band
  if (bm.x < 0.0) { // empty coarse cell
    if (approx || gWantApprox) {
      float cd = gridCoarse(gc, s);
      gGridApprox = sign(bm.y) * max(abs(cd), floorD) + dOut;
      if (approx) return gGridApprox;
    }
    float lb = abs(bm.y) - length(gc - (c + 0.5) * 8.0) * s.h;
    return sign(bm.y) * max(lb, floorD) + dOut;
  }
  float i = bm.x;
  vec3 bc = vec3(mod(i, 32.0), mod(floor(i / 32.0), 32.0), floor(i / 1024.0));
  vec3 u = gc - c * 8.0;
  vec3 tc = (bc * 9.0 + u + 0.5) / uAtlasDims;
#if COUNT
  cAtlas += 1.0;
#endif
  float v = textureLod(uAtlas, tc, 0.0).r;   // hardware trilinear (explicit LOD: no derivatives in divergent loops)
  float d = (v * 255.0 - 127.5) / 127.5 * s.band;
  gGridApprox = d + dOut;
  if (abs(d) > 0.97 * s.band) { // saturated sample: use the coarse field beyond the band
    if (approx || gWantApprox) gGridApprox = sign(d) * max(abs(d), abs(gridCoarse(gc, s))) + dOut;
    float far = approx ? abs(gridCoarse(gc, s)) : abs(bm.y) - length(gc - (c + 0.5) * 8.0) * s.h;
    d = sign(d) * max(abs(d), far);
  }
  return d + dOut;
}

float sdShape(vec3 p, Shape s, bool approx) {
#if COUNT
  cEval += 1.0;
#endif
  return s.kind == 0 ? sdExact(p, s) : sdGrid(p, s, approx);
}

struct Inst { vec4 r0, r1, r2; int shape, mat, orig, flags; };
Inst getInst(int i) {
  int b = i * 4;
  Inst o;
  o.r0 = fetch(uInst, b); o.r1 = fetch(uInst, b + 1); o.r2 = fetch(uInst, b + 2);
  vec4 m = fetch(uInst, b + 3);
  o.shape = int(m.x); o.mat = int(m.y); o.orig = int(m.z); o.flags = int(m.w);
  return o;
}
vec3 xfP(vec4 r0, vec4 r1, vec4 r2, vec3 p) { return vec3(dot(r0.xyz, p) + r0.w, dot(r1.xyz, p) + r1.w, dot(r2.xyz, p) + r2.w); }
vec3 xfV(vec4 r0, vec4 r1, vec4 r2, vec3 v) { return vec3(dot(r0.xyz, v), dot(r1.xyz, v), dot(r2.xyz, v)); }
// transpose-apply (inverse rotation)
vec3 xfVT(vec4 r0, vec4 r1, vec4 r2, vec3 v) { return r0.xyz * v.x + r1.xyz * v.y + r2.xyz * v.z; }

struct QR { float t; int inst; int group; float res; int steps; float tol; };

// One BVH query kernel for everything (single call site keeps the compiled shader small):
//  mode 0: nearest hit along a ray — per group: transform ray, front-to-back traversal with a fixed
//          stack, march each candidate instance only inside its shape-AABB slab interval, nearest wins
//  mode 1: IQ improved soft shadow along a ray (candidate boxes padded so near misses add penumbra)
//  mode 2: point query — min distance to nearby instances (+ ground) capped at tmax (for SDF AO)
QR query(int mode, vec3 ro, vec3 rd, float tmin, float tmax, bool skipGlass, float pixAng, float shadowK) {
  gWantApprox = mode == 1;
  QR o; o.t = tmax; o.inst = -1; o.group = -1; o.res = 1.0; o.steps = 0; o.tol = 0.0;
  if (mode == 2) o.t = min(tmax, ro.y - uGroundY);
  int budget = mode == 0 ? MAX_STEPS : (mode == 1 ? SHADOW_STEPS : 8);
  int visits = MAX_VISIT;
  float marg = mode == 1 ? uRadius * 0.012 : 0.0;
  int stackN[24]; float stackT[24];
  for (int g = 0; g < MAXG; g++) {
    if (g >= uGroupCount || budget <= 0) break;
    int root = uGroupRoot[g];
    if (root < 0) continue;
    vec4 G0 = uGroupXf[g * 3], G1 = uGroupXf[g * 3 + 1], G2 = uGroupXf[g * 3 + 2];
    vec3 rog = xfP(G0, G1, G2, ro), rdg = xfV(G0, G1, G2, rd);
    vec3 invg = safeInv(rdg);
    float tcap = mode == 1 ? tmax : o.t + o.tol;
    int sp = 0;
    {
      vec4 a = fetch(uNode, root * 2), b = fetch(uNode, root * 2 + 1);
      if (mode == 2) {
        float bd = boxDistOut(rog, a.xyz, b.xyz);
        if (bd < o.t) { stackN[0] = root; stackT[0] = bd; sp = 1; }
      } else {
        vec2 tt = slab(rog, invg, a.xyz - marg, b.xyz + marg);
        if (tt.x <= tt.y && tt.y >= tmin && tt.x < tcap) { stackN[0] = root; stackT[0] = tt.x; sp = 1; }
      }
    }
    while (sp > 0 && visits > 0 && budget > 0) {
      visits--;
#if COUNT
      cNode += 1.0;
#endif
      sp--;
      int ni = stackN[sp];
      tcap = mode == 1 ? tmax : o.t + o.tol;
      if (stackT[sp] >= tcap) continue;
      vec4 a = fetch(uNode, ni * 2), b = fetch(uNode, ni * 2 + 1);
      int cnt = int(b.w), first = int(a.w);
      if (cnt == 0) {
        vec4 la = fetch(uNode, first * 2), lb = fetch(uNode, first * 2 + 1);
        vec4 ra = fetch(uNode, first * 2 + 2), rb = fetch(uNode, first * 2 + 3);
        float kl, kr; bool hl, hr;
        if (mode == 2) {
          kl = boxDistOut(rog, la.xyz, lb.xyz); kr = boxDistOut(rog, ra.xyz, rb.xyz);
          hl = kl < tcap; hr = kr < tcap;
        } else {
          vec2 tl = slab(rog, invg, la.xyz - marg, lb.xyz + marg);
          vec2 tr = slab(rog, invg, ra.xyz - marg, rb.xyz + marg);
          kl = tl.x; kr = tr.x;
          hl = tl.x <= tl.y && tl.y >= tmin && tl.x < tcap;
          hr = tr.x <= tr.y && tr.y >= tmin && tr.x < tcap;
        }
        if (hl && hr && sp < 23) { // push far first so the near child is visited first
          bool lFirst = kl < kr;
          stackN[sp] = lFirst ? first + 1 : first; stackT[sp] = lFirst ? kr : kl; sp++;
          stackN[sp] = lFirst ? first : first + 1; stackT[sp] = lFirst ? kl : kr; sp++;
        } else if (hl) { stackN[sp] = first; stackT[sp] = kl; sp++; }
        else if (hr) { stackN[sp] = first + 1; stackT[sp] = kr; sp++; }
        continue;
      }
      for (int k = 0; k < 4; k++) {
        if (k >= cnt || budget <= 0) break;
        int ii = first + k;
        Inst in0 = getInst(ii);
        if ((in0.flags & 1) != 0 && (skipGlass || mode != 0)) continue; // glass: no shadow / AO
        Shape s = getShape(in0.shape);
        vec3 ros = xfP(in0.r0, in0.r1, in0.r2, rog), rds = xfV(in0.r0, in0.r1, in0.r2, rdg);
        float t = 0.0, t1 = 0.0;
        if (mode == 2) {
          if (boxDistOut(ros, s.bmin, s.bmax) >= o.t) continue;
        } else {
          vec3 pad = vec3(1e-3 + marg + (s.kind == 1 ? s.h : 0.0));
          vec2 ts = slab(ros, safeInv(rds), s.bmin - pad, s.bmax + pad);
          t = max(ts.x, tmin);
          // coplanar contact faces (grid vs exact): within ~1.5 voxels the exact surface wins, so the
          // trilinear error can't produce checkerboard z-fighting
          float tieT = o.t;
          if (mode == 0 && o.inst >= 0) tieT = s.kind == 0 ? o.t + o.tol : o.t - (o.tol > 0.0 ? 0.0 : 1.5 * s.h);
          t1 = min(ts.y, mode == 1 ? tmax : tieT);
          if (t >= t1) continue;
        }
        float ph = 1e20, lastD = 1e20;
        bool capped = true;
        for (int it = 0; it < MAX_STEPS; it++) {
          if (budget <= 0) break;
          budget--; o.steps++;
          float d = sdShape(ros + rds * t, s, mode == 2);
          // shadow rays: shrink grid occluders by a fraction of a voxel so the trilinear ripple of a grazed
          // grid surface can't self-shadow in a lattice pattern
          float dp = d; // penumbra distance
          if (mode == 1 && s.kind == 1) { d += 0.25 * s.h; dp = max(d, gGridApprox + 0.25 * s.h); }
          lastD = d;
          if (mode == 2) { o.t = min(o.t, d); break; }
          if (mode == 0) {
            if (d < max(2e-3, t * pixAng * 0.35)) { o.t = t; o.inst = ii; o.group = g; o.tol = s.kind == 1 ? 1.5 * s.h : 0.0; break; }
            t += d;
          } else {
            if (d < 1e-3) { o.res = 0.0; return o; }
            float y = dp * dp / (2.0 * ph);
            float dd = sqrt(max(dp * dp - y * y, 0.0));
            o.res = min(o.res, shadowK * dd / max(t - y, 1e-4));
            if (o.res < 0.003) { o.res = 0.0; return o; }
            ph = dp;
            t += clamp(d, uRadius * 0.0015 + t * 0.004, marg * 4.0 + 1.0);
          }
          if (t >= t1) { capped = false; break; }
          if (mode == 1 && it >= SHADOW_STEPS / 2) break;
        }
        // shadow march ran out of steps while still hugging a surface (grazing along a band-limited grid
        // shape): count it as occluded instead of leaking light
        if (mode == 1 && capped && lastD < marg) { o.res = 0.0; return o; }
      }
    }
  }
  // shadow ray ran out of budget before proving visibility: treat as occluded (stable, no light leaks)
  if (mode == 1 && budget <= 0) o.res = 0.0;
  return o;
}

// ---------------------------------------------------------------- noise
float hash13(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
// value noise with analytic gradient (IQ "value noise derivatives"); returns (n, dn/dx, dn/dy, dn/dz)
vec4 noised(vec3 x) {
  vec3 i = floor(x), f = fract(x);
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec3 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  float a = hash13(i), b = hash13(i + vec3(1, 0, 0)), c = hash13(i + vec3(0, 1, 0)), d = hash13(i + vec3(1, 1, 0));
  float e = hash13(i + vec3(0, 0, 1)), f1 = hash13(i + vec3(1, 0, 1)), g = hash13(i + vec3(0, 1, 1)), h = hash13(i + vec3(1, 1, 1));
  float k0 = a, k1 = b - a, k2 = c - a, k3 = e - a, k4 = a - b - c + d, k5 = a - c - e + g, k6 = a - b - e + f1, k7 = -a + b + c - d + e - f1 - g + h;
  return vec4(k0 + k1 * u.x + k2 * u.y + k3 * u.z + k4 * u.x * u.y + k5 * u.y * u.z + k6 * u.z * u.x + k7 * u.x * u.y * u.z,
    du * vec3(k1 + k4 * u.y + k6 * u.z + k7 * u.y * u.z, k2 + k5 * u.z + k4 * u.x + k7 * u.z * u.x, k3 + k6 * u.x + k5 * u.y + k7 * u.x * u.y));
}

// ---------------------------------------------------------------- lighting
// studio environment: dark cyclorama, big overhead softbox, two strip boxes, warm key from the sun side
vec3 bgColor(vec3 rd) {
  float y = rd.y;
  vec3 hor = vec3(0.105, 0.11, 0.118), zen = vec3(0.035, 0.038, 0.045);
  return mix(hor, zen, smoothstep(0.0, 0.8, y));
}
vec3 envColor(vec3 rd, float rough) {
  float w = 0.02 + rough * rough * 0.9;
  vec3 c = bgColor(rd) * 1.3;
  // ground bounce for downward directions
  c = mix(c, vec3(0.06, 0.06, 0.065), smoothstep(0.05 + w, -0.1 - w, rd.y));
  // broad dim studio walls around the horizon (gives vertical metal faces something to reflect)
  float wall = smoothstep(-0.05 - w, 0.1, rd.y) * smoothstep(0.6 + w, 0.25, rd.y);
  c += vec3(0.30, 0.31, 0.33) * wall * (0.75 + 0.25 * rd.z);
  // overhead softbox
  float top = smoothstep(0.80 - w, 0.86 + w * 0.3, rd.y);
  c += vec3(2.4, 2.4, 2.35) * top * (1.0 - rough * 0.5);
  // strip lights left/right, slightly forward
  vec3 s1 = normalize(vec3(-0.85, 0.25, 0.45)), s2 = normalize(vec3(0.9, 0.3, -0.3));
  float st1 = smoothstep(0.93 - w, 0.97, dot(rd, s1)) ;
  float st2 = smoothstep(0.94 - w, 0.975, dot(rd, s2));
  c += vec3(1.6, 1.55, 1.5) * st1 + vec3(1.1, 1.2, 1.35) * st2;
  // sun glint
  c += uSunCol * 0.6 * smoothstep(0.995 - w * 0.5, 1.0, dot(rd, uSunDir));
  return c;
}
vec3 irradiance(vec3 n) {
  vec3 sky = vec3(0.50, 0.53, 0.58), grd = vec3(0.13, 0.12, 0.115);
  return mix(grd, sky, 0.5 + 0.5 * n.y);
}
float D_GGX(float nh, float a) { float a2 = a * a; float d = nh * nh * (a2 - 1.0) + 1.0; return a2 / (PI * d * d); }
float V_SmithGGX(float nv, float nl, float a) {
  float a2 = a * a;
  float gv = nl * sqrt(nv * nv * (1.0 - a2) + a2);
  float gl = nv * sqrt(nl * nl * (1.0 - a2) + a2);
  return 0.5 / max(gv + gl, 1e-5);
}
vec3 F_Schlick(vec3 f0, float vh) { return f0 + (1.0 - f0) * pow(1.0 - vh, 5.0); }
// Karis' analytic env BRDF approximation
vec3 envBRDF(vec3 f0, float rough, float nv) {
  const vec4 c0 = vec4(-1.0, -0.0275, -0.572, 0.022);
  const vec4 c1 = vec4(1.0, 0.0425, 1.04, -0.04);
  vec4 r = rough * c0 + c1;
  float a004 = min(r.x * r.x, exp2(-9.28 * nv)) * r.x + r.y;
  vec2 ab = vec2(-1.04, 1.04) * a004 + r.zw;
  return f0 * ab.x + ab.y;
}

struct Surf { vec3 p; vec3 n; vec3 v; vec3 base; float metal; float rough; float coat; float trans; float gh; }; // gh: grid voxel size (0 = exact)

vec3 shadeSurf(Surf s, float shadow, float ao, vec3 reflCol, int reflMode) {
  float nv = clamp(dot(s.n, s.v), 1e-4, 1.0);
  vec3 L = uSunDir;
  float nl = clamp(dot(s.n, L), 0.0, 1.0);
  vec3 H = normalize(L + s.v);
  float nh = clamp(dot(s.n, H), 0.0, 1.0), vh = clamp(dot(s.v, H), 0.0, 1.0);
  float a = max(s.rough * s.rough, 0.002);
  vec3 f0 = mix(vec3(0.04), s.base, s.metal);
  vec3 diff = s.base * (1.0 - s.metal);
  vec3 F = F_Schlick(f0, vh);
  vec3 spec = D_GGX(nh, a) * V_SmithGGX(nv, nl, a) * F;
  vec3 col = (diff * (1.0 - F) / PI + spec) * uSunCol * nl * shadow;
  // ambient: hemisphere diffuse + env specular (split sum)
  vec3 R = reflect(-s.v, s.n);
  vec3 env = reflMode == 1 ? reflCol : envColor(R, s.rough);
  float specOcc = clamp(pow(nv + ao, exp2(-16.0 * a - 1.0)) - 1.0 + ao, 0.0, 1.0);
  // horizon occlusion: reflections pointing below the ground plane see the floor
  col += diff * irradiance(s.n) * ao;
  col += env * envBRDF(f0, s.rough, nv) * specOcc;
  if (s.coat > 0.0) {
    float ac = 0.06 * 0.06;
    float fc = 0.04 + 0.96 * pow(1.0 - vh, 5.0);
    float coatSpec = D_GGX(nh, ac) * V_SmithGGX(nv, nl, ac) * fc;
    float fcv = 0.04 + 0.96 * pow(1.0 - nv, 5.0);
    vec3 cenv = reflMode == 2 ? reflCol : envColor(R, 0.06);
    col = col * (1.0 - s.coat * fcv) + s.coat * (coatSpec * uSunCol * nl * shadow + cenv * fcv * specOcc);
  }
  return col;
}

vec3 cameraRay(vec2 frag) {
  vec2 ndc = frag / uRes * 2.0 - 1.0;
  vec4 view = uProjInv * vec4(ndc, -1.0, 1.0);
  view = vec4(view.xy / view.w, -1.0, 0.0);
  return normalize((uCamWorld * view).xyz);
}

// full surface info for a hit (tetrahedral normal, IQ, in shape space; 4 taps in a loop = 1 call site)
Surf surfAt(vec3 ro, vec3 rd, QR h, float pixAng) {
  Surf s;
  vec3 pw = ro + rd * h.t;
  vec4 G0 = uGroupXf[h.group * 3], G1 = uGroupXf[h.group * 3 + 1], G2 = uGroupXf[h.group * 3 + 2];
  Inst in0 = getInst(h.inst);
  Shape sh = getShape(in0.shape);
  vec3 ps = xfP(in0.r0, in0.r1, in0.r2, xfP(G0, G1, G2, pw));
  float foot = h.t * pixAng;
  float e = max(foot * 0.5, 2e-3);
  if (sh.kind == 1) e = max(e, sh.h * 0.35);
  vec3 ns = vec3(0.0);
  for (int i = 0; i < 4; i++) {
    vec3 k = i == 0 ? vec3(1, -1, -1) : (i == 1 ? vec3(-1, -1, 1) : (i == 2 ? vec3(-1, 1, -1) : vec3(1)));
    ns += k * sdShape(ps + k * e, sh, false);
  }
  ns = normalize(ns);
  vec3 nw = normalize(xfVT(G0, G1, G2, xfVT(in0.r0, in0.r1, in0.r2, ns)));
  vec4 A = uMatA[in0.mat], B = uMatB[in0.mat], C = uMatC[in0.mat];
  s.gh = sh.kind == 1 ? sh.h : 0.0;
  s.p = pw; s.v = -rd; s.base = A.rgb; s.metal = A.w; s.rough = B.x; s.coat = B.y; s.trans = B.w;
  // procedural micro-detail as normal perturbation in shape space (moves with the part)
  float amp = B.z;
  if (amp > 0.0) {
    float kind = C.x;
    float freq = kind < 1.5 ? 1.6 : (kind < 2.5 ? 0.35 : 0.6); // per mm
    float fade = clamp(1.0 - foot * freq * 1.5, 0.0, 1.0);
    if (fade > 0.0) {
      vec4 nz = noised(ps * freq) + 0.5 * noised(ps * freq * 2.13 + 17.0);
      vec3 gs = xfVT(G0, G1, G2, xfVT(in0.r0, in0.r1, in0.r2, nz.yzw));
      gs -= nw * dot(gs, nw);
      float str = (kind < 1.5 ? 0.22 : (kind < 2.5 ? 0.06 : 0.02)) * amp * fade;
      nw = normalize(nw - gs * str);
      if (kind < 1.5) s.rough = clamp(s.rough + (nz.x - 0.75) * 0.15 * amp, 0.05, 1.0);
    }
  }
  if (dot(nw, s.v) < 0.0) nw = normalize(nw - s.v * dot(nw, s.v) * 1.01); // grazing / back-facing fix
  s.n = nw;
  return s;
}

void main() {
#if PROBE
  // validation mode: each texel of uPrev holds (shape-local point, shape id) -> output sdShape
  vec4 pr = texelFetch(uPrev, ivec2(gl_FragCoord.xy), 0);
  fragColor = vec4(sdShape(pr.xyz, getShape(int(pr.w)), false), 0.0, 0.0, 1.0);
  return;
#endif
  vec2 frag = gl_FragCoord.xy + uJitter;
  if (uMode == 1) frag = (uPickNdc * 0.5 + 0.5) * uRes;
  vec3 ro = uCamPos;
  vec3 rd = cameraRay(frag);
  float pixAng = uPixAng;
  float tg = rd.y < -1e-6 ? (uGroundY - ro.y) / rd.y : -1.0;

  // state machine: every BVH query goes through the single query() call below
  // stage 0 primary, 1 primary behind glass, 2 sun shadow, 3 AO taps, 4 traced reflection, 5 done
  int stage = 0;
  Surf S;
  bool isGround = false, background = false;
  float groundFade = 0.0;
  float hitT = 0.0;
  bool glassOn = false; vec3 glassN = vec3(0, 1, 0); vec3 glassTint = vec3(1); float glassTrans = 0.0;
  float sh = 1.0, occ = 0.0, sca = 1.0; int primSteps = 0;
  int aoI = 0;
  vec3 reflCol = vec3(0); int reflMode = 0; int reflWant = 0;
  vec3 reflDir = vec3(0, 1, 0);
  for (int pass = 0; pass < 5 + AO_TAPS; pass++) {
    if (stage >= 5) break;
    int mode = 0; vec3 qo = ro, qd = rd; float tmin = 0.0, tmax = 1e7; bool skip = false; float pa = pixAng;
    float aoH = 0.0;
    if (stage == 1) skip = true;
    else if (stage == 2) {
      float off = max(max(hitT * pixAng * 2.0, 0.02), 2.0 * S.gh); // grid surfaces: clear the trilinear error
      mode = 1; qo = S.p + S.n * off; qd = uSunDir; tmin = off * 0.5; tmax = uRadius * 3.0;
    } else if (stage == 3) {
      // tap heights jittered per sample (stratified), so accumulation integrates the occlusion smoothly
      float aj = uBlend < 1.0 ? hash12(gl_FragCoord.xy * 0.37 + uFrame * 3.7 + float(aoI)) : 0.5;
      aoH = uAoScale * (0.03 + 0.97 * (float(aoI) + aj) / float(AO_TAPS));
      mode = 2; qo = S.p + S.n * aoH; tmax = aoH * 1.5;
    } else if (stage == 4) {
      float off = max(max(hitT * pixAng * 3.0, 0.3), 2.0 * S.gh);
      qo = S.p + S.n * off; qd = reflDir; tmin = off; tmax = uRadius * 4.0; skip = true; pa = pixAng * 2.0;
    }
    QR q = query(mode, qo, qd, tmin, tmax, skip, pa, uShadowK);
    if (uMode == 1) {
      fragColor = vec4(q.inst >= 0 ? float(getInst(q.inst).orig + 1) : 0.0, q.t, 0.0, 1.0);
      return;
    }
    if (pass == 0) primSteps = q.steps;
    Surf s2;
    if (mode == 0 && q.inst >= 0) s2 = surfAt(qo, qd, q, pa);
    if (stage <= 1) {
      if (q.inst >= 0) {
        if (stage == 0 && s2.trans > 0.05) {
          glassOn = true; glassN = s2.n; glassTint = mix(vec3(1.0), s2.base, 0.35); glassTrans = s2.trans;
          stage = 1; continue;
        }
        S = s2; hitT = q.t;
      } else if (tg > 0.0) {
        vec3 p = ro + rd * tg;
        groundFade = smoothstep(uRadius * 1.2, uRadius * 5.0, length((p - uCenter).xz));
        if (groundFade > 0.999) { background = true; break; }
        isGround = true; hitT = tg;
        S.p = p; S.n = vec3(0, 1, 0); S.v = -rd; S.base = vec3(0.16, 0.165, 0.17); S.metal = 0.0; S.rough = 0.55; S.coat = 0.0; S.trans = 0.0; S.gh = 0.0;
      } else { background = true; break; }
      stage = dot(S.n, uSunDir) > 0.0 ? 2 : 3;
      if (stage == 3) sh = 0.0;
    } else if (stage == 2) {
      float r = clamp(q.res, 0.0, 1.0);
      sh = r * r * (3.0 - 2.0 * r);
      stage = 3;
    } else if (stage == 3) {
      occ += (aoH - q.t) * sca / aoH;
      sca *= 0.8;
      aoI++;
      if (aoI >= AO_TAPS) {
        stage = 5;
#if REFLECT
        reflWant = isGround || S.trans > 0.05 ? 0 : (S.metal > 0.5 && S.rough < 0.2 ? 1 : (S.coat > 0.2 ? 2 : 0));
        if (reflWant > 0) {
          // one GGX-importance-sampled reflection ray per sample; converges by accumulation
          vec2 xi = vec2(hash12(gl_FragCoord.xy + uFrame * 13.1), hash12(gl_FragCoord.yx * 1.7 + uFrame * 7.3));
          float a = reflWant == 1 ? S.rough * S.rough : 0.004;
          float ph = TAU * xi.x;
          float ct = sqrt((1.0 - xi.y) / (1.0 + (a * a - 1.0) * xi.y)), st = sqrt(1.0 - ct * ct);
          vec3 up = abs(S.n.y) < 0.99 ? vec3(0, 1, 0) : vec3(1, 0, 0);
          vec3 tx = normalize(cross(up, S.n)), ty = cross(S.n, tx);
          vec3 hm = normalize(tx * st * cos(ph) + ty * st * sin(ph) + S.n * ct);
          reflDir = reflect(-S.v, hm);
          if (dot(reflDir, S.n) > 0.0) stage = 4;
        }
#endif
      }
    } else if (stage == 4) {
      if (q.inst >= 0) {
        s2.rough = max(s2.rough, 0.3);
        float nl = clamp(dot(s2.n, uSunDir), 0.0, 1.0);
        vec3 diff = s2.base * (1.0 - s2.metal);
        reflCol = diff * (uSunCol * nl * 0.6 / PI + irradiance(s2.n)) + mix(vec3(0.04), s2.base, s2.metal) * envColor(reflect(-s2.v, s2.n), s2.rough) * 0.6;
      } else {
        float tg2 = reflDir.y < -1e-6 ? (uGroundY - qo.y) / reflDir.y : -1.0;
        reflCol = tg2 > 0.0 ? vec3(0.16, 0.165, 0.17) * irradiance(vec3(0, 1, 0)) * 0.8 : envColor(reflDir, S.rough);
      }
      reflCol *= min(1.0, 4.0 / max(dot(reflCol, vec3(0.2126, 0.7152, 0.0722)), 1e-4));
      reflMode = reflWant;
      stage = 5;
    }
  }
  vec3 col;
  if (background) col = bgColor(rd);
  else {
    float ao = clamp(1.0 - 2.4 * occ / float(AO_TAPS), 0.0, 1.0);
    ao = ao * ao;
    // slits narrower than the SDF can resolve give noisy shadow rays; deeply occluded points can't see the
    // sun anyway, so gate the key light by the (smooth) AO
    sh *= smoothstep(0.02, 0.16, ao);
    col = shadeSurf(S, sh, ao, reflCol, reflMode);
    if (isGround) col = mix(col, bgColor(rd), groundFade);
    if (uDebug == 1) col = vec3(sh);
    else if (uDebug == 2) col = vec3(ao);
    else if (uDebug == 3) col = S.n * 0.5 + 0.5;
    else if (uDebug == 4) col = S.base;
  }
  if (glassOn) {
    // thin dielectric layer: reflection on top, the scene behind (glass skipped) tinted through
    float nv = clamp(dot(glassN, -rd), 0.0, 1.0);
    float F = 0.04 + 0.96 * pow(1.0 - nv, 5.0);
    vec3 top = envColor(reflect(rd, glassN), 0.02) * F;
    col = mix(col, top + col * glassTint * (1.0 - F), glassTrans);
  }
  if (uDebug == 5) col = mix(vec3(0, 0, 0.3), vec3(1, 0.2, 0), float(primSteps) / float(MAX_STEPS)) * (primSteps >= MAX_STEPS ? 3.0 : 1.0);
  col = max(col, vec3(0.0));
  float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col *= min(1.0, 6.0 / max(lum, 1e-4)); // firefly clamp
  vec3 prev = texelFetch(uPrev, ivec2(gl_FragCoord.xy), 0).rgb;
  fragColor = vec4(mix(prev, col, uBlend), 1.0);
#if COUNT
  fragColor = (COUNT == 1 ? vec4(cEval, cPrim, cSeg, cNode) : vec4(cFetch, cAtlas, cCoarse, float(primSteps))) / 64.0;
#endif
}
`;
}

// Present pass: exposure, ACES (Narkowicz fit), sRGB, vignette, subtle static film grain.
export const presentFragment = /* glsl */ `
precision highp float;
uniform sampler2D uAccum;
uniform vec2 uScaleUv;
uniform float uExposure;
uniform float uGrain;
in vec2 vUv;
out vec4 fragColor;
vec3 aces(vec3 x) {
  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
void main() {
  vec3 c = texture(uAccum, vUv * uScaleUv).rgb * uExposure;
  c = aces(c);
  c = pow(c, vec3(1.0 / 2.2));
  vec2 q = vUv - 0.5;
  c *= 1.0 - 0.32 * dot(q, q) * 1.6;
  c += (hash12(gl_FragCoord.xy) - 0.5) * uGrain;
  fragColor = vec4(c, 1.0);
}`;
