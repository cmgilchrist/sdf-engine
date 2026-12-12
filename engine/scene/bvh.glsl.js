// engine/scene bounds tree GLSL (GLSL ES 3.00): stackful front-to-back traversal of a scene/bvh.js tree.
//
// bvhGlsl({ name = 'scene', source = 'uniform' | 'texture', maxNodes, maxList = 16, maxStack = 24 }) -> string
//   source 'uniform': the engine declares `uniform vec4 <name>Bvh[2 * maxNodes]` (scene.uniforms: { <name>Bvh:
//     { type: 'vec4', count: 2 * maxNodes } }, uploaded from tree.data; small trees, e.g. a world's objects)
//   source 'texture': `uniform highp sampler2D <name>BvhTex` (RGBA32F, 2 texels per node, row-major, any width;
//     large trees, e.g. STEP parts; refits re-upload only the dirty node range)
//   uniform int <name>BvhCount   node count (0: empty tree, every query misses)
// Generated functions:
//   vec4 <name>BvhNode(int i)                                  raw texel (2i: min.xyz, leftOrFirst; 2i+1: max.xyz, count)
//   int  <name>BvhRay(vec3 ro, vec3 rd, float tmin, float tmax, out int ids[maxList], out vec2 rng[maxList])
//        items whose box the ray segment crosses, nearest-entry subtree first; rng = (entry, exit) along the ray.
//        Returns the count (<= maxList; extra items are dropped, so size maxList for the worst-case overlap). maxLeaf 1.
//   float <name>BvhPointDist(vec3 p, float cap)                lower bound of the distance from p to every item box
//        (pruned nearest-box query): a whole-scene early-out for map(); returns cap when nothing is closer.
// Slab test uses a safe inverse (no inf * 0 NaN on axis-parallel rays); boxes are not inflated: pad item boxes on the
// CPU (pixel footprint, shadow angle) when the caller needs margins.
export function bvhGlsl({ name = 'scene', source = 'uniform', maxNodes = 16, maxList = 16, maxStack = 24 } = {}) {
  const N = name;
  const fetch = source === 'texture'
    ? `uniform highp sampler2D ${N}BvhTex;
vec4 ${N}BvhNode(int i) { int w = textureSize(${N}BvhTex, 0).x; return texelFetch(${N}BvhTex, ivec2(i % w, i / w), 0); }`
    : `// uniform vec4 ${N}Bvh[${2 * maxNodes}] is declared by the engine from scene.uniforms
vec4 ${N}BvhNode(int i) { return ${N}Bvh[i]; }`;
  return /* glsl */ `
// ---------------------------------------------------------------- engine/scene bounds tree (${N})
#define ${N.toUpperCase()}_BVH_LIST ${maxList}
${source === 'texture' ? `uniform int ${N}BvhCount;` : `// uniform int ${N}BvhCount is declared by the engine from scene.uniforms`}
${fetch}
vec2 ${N}BvhSlab(vec3 ro, vec3 inv, vec3 mn, vec3 mx) {
  vec3 a = (mn - ro) * inv, b = (mx - ro) * inv;
  vec3 lo = min(a, b), hi = max(a, b);
  return vec2(max(max(lo.x, lo.y), lo.z), min(min(hi.x, hi.y), hi.z));
}
int ${N}BvhRay(vec3 ro, vec3 rd, float tmin, float tmax, out int ids[${maxList}], out vec2 rng[${maxList}]) {
  int n = 0;
  if (${N}BvhCount <= 0) return 0;
  vec3 inv = 1.0 / ((vec3(greaterThanEqual(rd, vec3(0.0))) * 2.0 - 1.0) * max(abs(rd), vec3(1e-12)));
  int stN[${maxStack}]; vec2 stR[${maxStack}]; int sp = 0;
  vec2 r = ${N}BvhSlab(ro, inv, ${N}BvhNode(0).xyz, ${N}BvhNode(1).xyz);
  if (r.x <= r.y && r.y >= tmin && r.x < tmax) { stN[0] = 0; stR[0] = r; sp = 1; }
  for (int guard = 0; guard < ${4 * maxNodes + 4}; guard++) {
    if (sp <= 0 || n >= ${maxList}) break;
    sp--;
    int i = stN[sp]; vec2 ri = stR[sp];
    vec4 a = ${N}BvhNode(2 * i), b = ${N}BvhNode(2 * i + 1);
    int first = int(a.w);
    if (b.w > 0.0) { ids[n] = first; rng[n] = vec2(max(ri.x, tmin), ri.y); n++; continue; }
    vec2 rl = ${N}BvhSlab(ro, inv, ${N}BvhNode(2 * first).xyz, ${N}BvhNode(2 * first + 1).xyz);
    vec2 rr = ${N}BvhSlab(ro, inv, ${N}BvhNode(2 * first + 2).xyz, ${N}BvhNode(2 * first + 3).xyz);
    bool hl = rl.x <= rl.y && rl.y >= tmin && rl.x < tmax, hr = rr.x <= rr.y && rr.y >= tmin && rr.x < tmax;
    if (hl && hr && sp < ${maxStack - 1}) {   // far child first on the stack: the near one is visited next
      bool lf = rl.x < rr.x;
      stN[sp] = lf ? first + 1 : first; stR[sp] = lf ? rr : rl; sp++;
      stN[sp] = lf ? first : first + 1; stR[sp] = lf ? rl : rr; sp++;
    } else if (hl) { stN[sp] = first; stR[sp] = rl; sp++; }
    else if (hr) { stN[sp] = first + 1; stR[sp] = rr; sp++; }
  }
  return n;
}
float ${N}BvhBoxDist(vec3 p, vec3 mn, vec3 mx) { return length(max(max(mn - p, p - mx), 0.0)); }
float ${N}BvhPointDist(vec3 p, float cap) {
  if (${N}BvhCount <= 0) return cap;
  float best = cap;
  int stN[${maxStack}]; int sp = 1; stN[0] = 0;
  for (int guard = 0; guard < ${4 * maxNodes + 4}; guard++) {
    if (sp <= 0) break;
    sp--;
    int i = stN[sp];
    vec4 a = ${N}BvhNode(2 * i), b = ${N}BvhNode(2 * i + 1);
    float d = ${N}BvhBoxDist(p, a.xyz, b.xyz);
    if (d >= best) continue;
    if (b.w > 0.0) { best = d; continue; }
    if (sp < ${maxStack - 1}) { stN[sp] = int(a.w) + 1; stN[sp + 1] = int(a.w); sp += 2; }
    else best = min(best, d);   // stack full: the node box itself is still a valid lower bound
  }
  return best;
}
`;
}
