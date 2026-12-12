// engine/core: domain repetition with LOD (GLSL ES 3.00). Needs SDFKIT_CORE first (kit_ prefix, KIT_* constants).
//
// Repetition is exact only when the element fits its cell; when it pokes out, evaluate the nearest cell AND the
// neighbour on p's side per axis (kit_repNb*) and take the min [sdfrepetition]. LOD: once a cell is smaller than a
// few pixels on screen the individual elements cannot be resolved, so the caller may stop evaluating neighbours (nb
// weight 0) and finally stand in the element layer's bounding slab / shell (always a lower bound of the layer, so
// sphere tracing stays safe). Footprint = world size of one pixel at the sample (gPixel * gRayT in the engine).
//
//   kit_repCell(p,s,out id)              infinite repetition, cell centres at s*id
//   kit_repLim(p,s,lo,hi,out id)         limited repetition, id clamped to [lo,hi] per axis
//   kit_repNb(p,s,id) -> vec3            id of the neighbour cell on p's side per axis (0 offset on an axis with s = 0)
//   kit_repLod(cell,footprint)           1 = resolve elements, 0 = cell below KIT_REP_LOD_PX pixels (smooth between)
//   kit_repNeedNb(cell,footprint)        true while neighbour cells still matter (cell >= KIT_REP_NB_PX pixels)
//   kit_repSlab(y,y0,y1)                 exact distance to the slab y0 <= y <= y1 (stand-in for a repeated layer)
//   kit_repShell(r,r0,r1)                same for a radial layer r0 <= r <= r1
//   KIT_REP_PICK(dDetail, dBound, lod)   macro: detail when lod > 0, else bound (the bound is a lower bound of detail)
// The LOD thresholds are #defines so a quality preset can override them before the chunk.
export const KIT_REPEAT_GLSL = /* glsl */ `
// ================================================================ engine/core repetition + LOD
#ifndef KIT_REP_LOD_PX
#define KIT_REP_LOD_PX 1.5   // cells smaller than this many pixels: elements unresolvable, use the layer bound
#endif
#ifndef KIT_REP_NB_PX
#define KIT_REP_NB_PX 6.0    // cells smaller than this: skip neighbour-cell evaluation (error < 1 px)
#endif
vec3 kit_repCell(vec3 p, vec3 s, out vec3 id) { id = floor(p / s + 0.5); return p - s * id; }
vec3 kit_repLim(vec3 p, vec3 s, vec3 lo, vec3 hi, out vec3 id) { id = clamp(floor(p / s + 0.5), lo, hi); return p - s * id; }
vec3 kit_repNb(vec3 p, vec3 s, vec3 id) { vec3 r = p - s * id; return id + mix(vec3(0.0), sign(r), step(1e-12, abs(s))); }
float kit_repLod(float cell, float footprint) { return smoothstep(KIT_REP_LOD_PX, 2.0 * KIT_REP_LOD_PX, cell / max(footprint, 1e-9)); }
bool kit_repNeedNb(float cell, float footprint) { return cell >= KIT_REP_NB_PX * footprint; }
float kit_repSlab(float y, float y0, float y1) { return abs(y - 0.5 * (y0 + y1)) - 0.5 * (y1 - y0); }
float kit_repShell(float r, float r0, float r1) { return abs(r - 0.5 * (r0 + r1)) - 0.5 * (r1 - r0); }
#define KIT_REP_PICK(dDetail, dBound, lod) ((lod) > 0.0 ? (dDetail) : (dBound))
`;
