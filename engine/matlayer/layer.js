// engine/matlayer: the material layer. Wraps any scene model (implicit.js/0.1.0 + scene extension) WITHOUT editing it:
//
//   const layer = createMaterialLayer({ curvatureRadius: 0.004 });
//   layer.assign({ id: 4 }, M.blend(steel, paint, mask));          // material graph for the wrapped map()'s id 4
//   layer.displace({ id: 4 }, M.displace.knurl({ ... }), { amplitude: 3e-4 });
//   layer.decal({ image: 'warning', center, normal, up, size: [0.12, 0.06, 0.02] });
//   const skinned = layer.apply(model);                             // a new model object; `model` is untouched
//   await layer.load({ THREE });                                    // texture arrays (only if pbr() sets / decals are used)
//   createRayLab({ model: skinned, onFrame: skinned.onFrame, ... });
//
// How it plugs in (no engine edits, nothing changes for scenes that do not call apply()):
//   * the wrapped GLSL is spliced between `#define map mlBaseMap` / `#define material mlBaseMaterial` and their #undefs,
//     so the original functions keep their bodies under new names;
//   * a new map() adds the optional bounded micro-displacement (inside its shell only) to mlBaseMap();
//   * a new material() runs the original material, then the compiled graphs, decals and wear, ONCE per pixel at the
//     final hit (the engine calls material() after the march, never inside it);
//   * shading normal: the engine's material(id, p, n, m) takes n by value. The last line of the wrapper is
//     `#define material(ID, P, N, M) mlMaterialN(ID, P, N, M)`, so the pipeline's call sites (which pass a local
//     variable) hand their normal to an inout parameter. normalHook: false keeps the geometric normal (albedo /
//     roughness / metal only).
//   * textures: sampler uniforms are added to sr.uniforms on the first onFrame() (before the first draw / compile).
// Quality presets map to compile-time knobs (see QUALITY_KNOBS): the layer follows ENGINE_QUALITY of each program.
import { ML_NOISE_GLSL } from './noise.glsl.js';
import { ML_STRUCTS_GLSL, ML_TRIPLANAR_GLSL, ML_WEAR_GLSL, ML_DECAL_GLSL, ML_DISPLACE_GLSL } from './surface.glsl.js';
import { compileMaterial, createCompileState, fl, v3, hex } from './nodes.js';
import { displacementBound } from './displace.js';
import { SETS } from './assets/sets.js';
import { makeDecalImage } from './decals.js';

// Cost-scaling knobs per engine quality preset (override any of them: createMaterialLayer({ quality: { high: { ... } } })).
//   triMinWeight     triplanar planes under this blend weight are skipped (2 texture fetches each)
//   lodBias          extra mip bias in octaves for every pbr() fetch (+ = blurrier, cheaper)
//   octaveDrop       octaves removed from every fbm / ridged node
//   curvature        0 disables the 5 curvature taps (wear masks then see curvature 0: AO / noise / gravity only)
//   stableAo         1: while accumulating (stills, offline video) materials that read `ao` get the engine's tap AO
//                    re-evaluated without its per-sample jitter (3 / 5 field taps, same call site as the curvature);
//                    0: they read the jittered value (grain in thresholded masks). Moving frames never pay for it.
//   bump             0 disables procedural bump (4 extra evaluations of each bump height graph)
//   displace         0 disables micro-displacement in map()
//   displaceShadows  0: shadow / AO rays skip the displacement pattern (no micro self-shadowing)
//   decals           0 disables decals
export const QUALITY_KNOBS = Object.freeze({
  draft: Object.freeze({ triMinWeight: 0.15, lodBias: 0.5, octaveDrop: 1, curvature: 1, stableAo: 1, bump: 0, displace: 1, displaceShadows: 0, decals: 1 }),
  high: Object.freeze({ triMinWeight: 0.04, lodBias: 0, octaveDrop: 0, curvature: 1, stableAo: 1, bump: 1, displace: 1, displaceShadows: 1, decals: 1 }),
  ultra: Object.freeze({ triMinWeight: 0.01, lodBias: 0, octaveDrop: 0, curvature: 1, stableAo: 1, bump: 1, displace: 1, displaceShadows: 1, decals: 1 }),
});

const norm3 = (a) => { const l = Math.hypot(...a) || 1; return a.map((x) => x / l); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const v4 = (a) => `vec4(${a.map(fl).join(', ')})`;

// Rows of the world -> decal-box map for a decal centred at `center`, projecting along -normal, image up = `up`,
// size [width, height, depth] in metres (in the decal's frame: world, or a link frame).
export function decalRows({ center = [0, 0, 0], normal = [0, 0, 1], up = [0, 1, 0], size = [0.1, 0.1, 0.02] }) {
  const z = norm3(normal);
  let x = cross(up, z);
  if (Math.hypot(...x) < 1e-6) x = cross([1, 0, 0], z);
  x = norm3(x);
  const y = cross(z, x);
  return [x, y, z].map((a, i) => [a[0] / size[i], a[1] / size[i], a[2] / size[i], -dot3(a, center) / size[i]]);
}
// Rows of the inverse of a rigid local -> world transform (column-major 4x4, as engine/kinematics and three.js use):
// what a frame uniform holds (world -> link).
export function rigidInverseRows(m) {
  const R = [[m[0], m[1], m[2]], [m[4], m[5], m[6]], [m[8], m[9], m[10]]], t = [m[12], m[13], m[14]];
  return R.map((a) => [a[0], a[1], a[2], -dot3(a, t)]);
}

function idTest(sel, v) {
  if (sel === 'all' || sel == null) return '(true)';
  if (typeof sel === 'string') return `(${sel.replace(/\bid\b/g, v)})`;   // GLSL predicate of `id`
  const lo = sel.id ?? sel.min, hi = sel.id ?? sel.max;
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) throw new Error("matlayer: id selector must be 'all', { id }, { min, max } or a GLSL predicate string");
  return `(${v} > ${fl(lo - 0.5)} && ${v} < ${fl(hi + 0.5)})`;
}

export function createMaterialLayer(opts = {}) {
  const knobs = Object.fromEntries(Object.keys(QUALITY_KNOBS).map((q) => [q, { ...QUALITY_KNOBS[q], ...(opts.quality?.[q] || {}) }]));
  const cfg = {
    curvatureRadius: opts.curvatureRadius ?? 0.004,   // metres: tap radius of the curvature estimate (the wear scale)
    curvaturePixels: opts.curvaturePixels ?? 1.5,     // ... but never under this many pixel footprints (stable at distance)
    baseLipschitz: opts.baseLipschitz ?? 1,           // Lipschitz constant of the wrapped field (1 = exact / conservative SDF)
    normalHook: opts.normalHook !== false,
    decalSize: opts.decalSize ?? 512,
  };
  const assigns = [], displacements = [], decals = [], frames = new Map(), decalImages = [];
  let textures = null, decalTex = null, THREE_ = null, compiled = null;

  const frameUniform = (name, i) => `mlF_${name}${i}`;
  function useFrame(name) {
    if (name == null) return null;
    if (!frames.has(name)) throw new Error(`matlayer: unknown frame "${name}" (declare it with layer.frame(name))`);
    return name;
  }

  const layer = {
    knobs,
    // Declare a moving frame (a link): materials, displacement and decals bound to it are evaluated in link space, so
    // they ride the part. Update it every frame with setFrame(name, localToWorld).
    frame(name) {
      if (!/^[A-Za-z]\w*$/.test(name)) throw new Error(`matlayer: bad frame name "${name}"`);
      if (!frames.has(name)) frames.set(name, { rows: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]], dirty: true });
      compiled = null;
      return name;
    },
    // localToWorld: rigid column-major 4x4 (Float32Array / array of 16) of the link at this frame's time
    setFrame(name, localToWorld) {
      const f = frames.get(name);
      if (!f) throw new Error(`matlayer: unknown frame "${name}"`);
      f.rows = rigidInverseRows(localToWorld); f.dirty = true;
    },
    // Material graph for the ids selected by `sel` ('all', { id }, { min, max }, or a GLSL predicate of `id`). First match wins.
    assign(sel, material, { frame = null } = {}) { assigns.push({ sel, material, frame: useFrame(frame) }); compiled = null; return layer; },
    // Bounded micro-displacement f = d - amplitude * g(p) on the selected ids (see displace.js for the bound).
    //   amplitude  metres            shell   pad of the bounding shell in amplitudes (default 1)
    //   lod        [a, b]: the amplitude fades out between a and b pixel footprints per amplitude (default [1, 3]):
    //              displacement far smaller than a pixel is skipped (and with it the step scaling)
    displace(sel, pattern, { amplitude = 2e-4, frame = null, shell = 1, lod = [1, 3] } = {}) {
      if (!pattern || typeof pattern.glsl !== 'function' || !(pattern.lip > 0)) throw new Error('matlayer.displace: pattern must come from M.displace.*');
      displacements.push({ sel, pattern, amplitude, frame: useFrame(frame), shell, lod, bound: displacementBound(pattern, amplitude, cfg.baseLipschitz, shell) });
      compiled = null; return layer;
    },
    // Box-projected decal. image: a design name from decals.js, or (S) => { data, aspect }.
    //   center, normal, up, size [w, h, depth] (metres) in world space, or in `frame` space (rides the link)
    //   fade [cos0, cos1]: normal-angle fade (0 at cos0, full at cos1; default [0.15, 0.55])
    //   opacity, roughness, metal: the decal's own surface (print / sticker / engraved plate)
    //   flatten 0..1: how much the decal hides the underlying normal detail (a sticker bridges pores)
    //   ids: restrict to some ids (same selectors as assign)
    decal(d) {
      let layerIdx = decalImages.indexOf(d.image);
      if (layerIdx < 0) { layerIdx = decalImages.length; decalImages.push(d.image); }
      decals.push({ rows: decalRows(d), layer: layerIdx, frame: useFrame(d.frame ?? null), fade: d.fade ?? [0.15, 0.55], opacity: d.opacity ?? 1,
        roughness: d.roughness ?? 0.45, metal: d.metal ?? 0, flatten: d.flatten ?? 0.6, sel: d.ids ?? 'all' });
      compiled = null; return layer;
    },

    // ---- compile: the GLSL appended after the wrapped model's GLSL, plus what it needs
    compile() {
      if (compiled) return compiled;
      const st = createCompileState(SETS);
      const fns = [], matUses = [];
      assigns.forEach((a, i) => {
        const before = st.uses; st.uses = {};
        fns.push(compileMaterial(a.material, `mlMat${i}`, st));
        matUses.push(st.uses); st.uses = { ...before, ...st.uses };
      });
      const uses = st.uses;
      const hasMat = assigns.length > 0, hasDecal = decals.length > 0, hasDisp = displacements.length > 0;
      const usedFrames = new Set([...assigns, ...decals, ...displacements].map((x) => x.frame).filter(Boolean));
      const rowsOf = (f) => [0, 1, 2].map((i) => frameUniform(f, i)).join(', ');
      const out = [];
      // quality knobs
      const Q = (q) => { const k = knobs[q]; return [`#define ML_TRI_MINW ${fl(k.triMinWeight)}`, `#define ML_LOD_SCALE ${fl(2 ** k.lodBias)}`, `#define ML_OCT_DROP ${k.octaveDrop | 0}`,
        `#define ML_CURV ${k.curvature ? 1 : 0}`, `#define ML_BUMP ${k.bump ? 1 : 0}`, `#define ML_DISP ${k.displace ? 1 : 0}`, `#define ML_DISP_SHADOW ${k.displaceShadows ? 1 : 0}`,
        `#define ML_DECALS ${k.decals ? 1 : 0}`, `#define ML_STABLE_AO ${k.stableAo ? 1 : 0}`].join('\n'); };
      out.push('// ================================================================ engine/matlayer (generated by layer.js)',
        '#if ENGINE_QUALITY == 0', Q('draft'), '#elif ENGINE_QUALITY == 1', Q('high'), '#else', Q('ultra'), '#endif');
      out.push(ML_NOISE_GLSL, ML_STRUCTS_GLSL);
      if (uses.tex) out.push(ML_TRIPLANAR_GLSL);
      if (uses.curv || uses.ao) out.push(ML_WEAR_GLSL);
      if (hasDecal) out.push(ML_DECAL_GLSL);
      if (hasDisp) out.push(ML_DISPLACE_GLSL);
      out.push(`
MlS ml_fromMat(Mat m, vec3 n) {
  MlS s;
  s.albedo = m.albedo; s.roughness = m.roughness; s.metal = m.metal; s.spec = m.spec; s.emissive = m.emissive; s.occ = 1.0;
  s.n = n; s.height = 0.5; s.sss = m.sss; s.bump = m.bump; s.bumpFreq = m.bumpFreq;
  return s;
}
// world -> frame (rows of a rigid transform) and back
MlCtx ml_toFrame(MlCtx c, vec4 r0, vec4 r1, vec4 r2) {
  MlCtx l = c; vec4 p4 = vec4(c.P, 1.0);
  l.P = vec3(dot(r0, p4), dot(r1, p4), dot(r2, p4));
  l.N = vec3(dot(r0.xyz, c.N), dot(r1.xyz, c.N), dot(r2.xyz, c.N));
  l.up = vec3(dot(r0.xyz, c.up), dot(r1.xyz, c.up), dot(r2.xyz, c.up));
  l.dPdx = vec3(dot(r0.xyz, c.dPdx), dot(r1.xyz, c.dPdx), dot(r2.xyz, c.dPdx));
  l.dPdy = vec3(dot(r0.xyz, c.dPdy), dot(r1.xyz, c.dPdy), dot(r2.xyz, c.dPdy));
  return l;
}
vec3 ml_fromFrame(vec3 v, vec4 r0, vec4 r1, vec4 r2) { return r0.xyz * v.x + r1.xyz * v.y + r2.xyz * v.z; }
vec3 ml_dirToFrame(vec3 v, vec4 r0, vec4 r1, vec4 r2) { return vec3(dot(r0.xyz, v), dot(r1.xyz, v), dot(r2.xyz, v)); }`);
      out.push(...st.functions, ...fns);

      // ---- map(): the wrapped field plus bounded micro-displacement inside its shell
      const m = ['', 'vec2 map(vec3 p) {', '  vec2 h = mlBaseMap(p);'];
      if (hasDisp) {
        const maxShell = Math.max(...displacements.map((d) => d.bound.shell));
        m.push('#if ML_DISP', '  float fw = gRayT * gPixel;',
          `  if (h.x < ${fl(maxShell)} + fw + 2.5e-4) {`);
        displacements.forEach((d, i) => {
          const b = d.bound, g = d.pattern;
          const q = d.frame ? `vec3(dot(${frameUniform(d.frame, 0)}, vec4(p, 1.0)), dot(${frameUniform(d.frame, 1)}, vec4(p, 1.0)), dot(${frameUniform(d.frame, 2)}, vec4(p, 1.0)))` : 'p';
          m.push(`    ${i ? 'else ' : ''}if ${idTest(d.sel, 'h.y')} {`,
            `      // ${g.kind}: A = ${b.A} m, g in [${g.min}, ${g.max}], Lip(g) = ${g.lip.toPrecision(5)} / m -> L = ${cfg.baseLipschitz} + A Lip(g) = ${b.L.toPrecision(5)} (step x ${b.stepScale.toPrecision(4)} inside the shell)`,
            `      // LOD: the amplitude fades with the footprint; its slope along the ray (<= 1.5 gPixel / (lod1 - lod0), ~1e-3) is inside the + 0.01 margin of L`,
            `      float a = ${fl(b.A)} * (1.0 - smoothstep(${fl(d.lod[0])}, ${fl(d.lod[1])}, fw / ${fl(b.A)}));`,
            `      if (h.x > a * ${fl(g.max + d.shell)} + 0.9 * fw + 2.5e-4) h.x -= a * ${fl(g.max)};   // outside the shell: conservative bound, pattern not evaluated`,
            '#if !ML_DISP_SHADOW',
            `      else if (gPass >= 2) h.x -= a * ${fl(g.min)};   // shadow / AO rays: >= 0 on every displaced surface point`,
            '#endif',
            `      else if (a > 0.0) h.x = (h.x - a * ${g.glsl(q)}) / ${fl(b.L + 0.01)};`,
            '    }');
        });
        m.push('  }', '#endif');
      }
      m.push('  return h;', '}');
      out.push(m.join('\n'));

      // ---- material(): original material, then the layer, once per pixel at the final hit
      const body = ['', 'void mlMaterialN(float id, vec3 p, inout vec3 n, inout Mat m) {', '  float mlOcc0 = m.occ;', '  mlBaseMaterial(id, p, n, m);'];
      if (hasMat || hasDecal) {
        const any = [...assigns.map((a) => idTest(a.sel, 'id')), ...decals.map((d) => idTest(d.sel, 'id'))];
        if (!any.includes('(true)')) body.push(`  if (!(${any.join(' || ')})) return;`);
        body.push('  MlCtx c; c.P = p; c.N = n; c.up = vec3(0.0, 1.0, 0.0); c.curv = 0.0; c.ao = m.occ; c.t = gRayT; c.id = id;',
          '  ml_footprint(p, n, c.dPdx, c.dPdy, c.fw);',
          '  MlS sB = ml_fromMat(m, n);', '  MlS s = sB;');
        // field taps: ONE call site for the wrapped field (compilers that inline every call would otherwise duplicate the
        // whole scene per material). Curvature only for the ids whose graph reads it; jitter-free AO only for the ids
        // whose graph reads `ao`, and only while the engine jitters its own AO taps (accumulating frames). The model's
        // own cavity factor on m.occ (base material) is kept: m.occ / (the engine's AO it started from).
        const idsOf = (key) => { const t = assigns.filter((a, i) => matUses[i][key]).map((a) => idTest(a.sel, 'id')); return !t.length ? null : t.includes('(true)') ? 'true' : t.join(' || '); };
        const curvIds = idsOf('curv'), aoIds = idsOf('ao');
        if (curvIds || aoIds) {
          const h = `max(${fl(cfg.curvatureRadius)}, ${fl(cfg.curvaturePixels)} * c.fw)`;
          body.push(`  bool mlWc = ${curvIds || 'false'}, mlWa = ML_STABLE_AO == 1 && uStochastic > 0.5 && (${aoIds || 'false'});`,
            `  if (mlWc || mlWa) { vec2 ft = ml_fieldTaps(p, n, ${h}, mlWc, mlWa); c.curv = ft.x; if (mlWa) c.ao = ft.y * (mlOcc0 > 1e-3 ? clamp(m.occ / mlOcc0, 0.0, 1.0) : 1.0); }`);
        }
        assigns.forEach((a, i) => {
          body.push(`  ${i ? 'else ' : ''}if ${idTest(a.sel, 'id')} {`);
          if (a.frame) {
            const r = rowsOf(a.frame);
            body.push(`    MlCtx cl = ml_toFrame(c, ${r}); MlS sL = sB; sL.n = ml_dirToFrame(sB.n, ${r});`,
              `    mlMat${i}(cl, sL, s); s.n = ml_fromFrame(s.n, ${r});`);
          } else body.push(`    mlMat${i}(c, sB, s);`);
          body.push('  }');
        });
        decals.forEach((d) => {
          const cd = d.frame ? `ml_toFrame(c, ${rowsOf(d.frame)})` : 'c';
          body.push(`  if ${idTest(d.sel, 'id')} {`,
            `    MlCtx cd = ${cd};`,
            `    vec4 dc = ml_decal(cd, cd.P, cd.N, ${d.layer}, ${d.rows.map(v4).join(', ')}, vec2(${fl(d.fade[0])}, ${fl(d.fade[1])}));`,
            `    float dk = dc.a * ${fl(d.opacity)};`,
            `    if (dk > 0.0) { s.albedo = mix(s.albedo, dc.rgb, dk); s.roughness = mix(s.roughness, ${fl(d.roughness)}, dk); s.metal = mix(s.metal, ${fl(d.metal)}, dk);`,
            `      s.emissive *= 1.0 - dk; s.n = normalize(mix(s.n, n, dk * ${fl(d.flatten)})); }`,
            '  }');
        });
        body.push('  m.albedo = max(s.albedo, 0.0); m.roughness = clamp(s.roughness, 0.0, 1.0); m.metal = clamp(s.metal, 0.0, 1.0); m.spec = s.spec;',
          '  m.emissive = s.emissive; m.occ *= clamp(s.occ, 0.0, 1.0); m.sss = s.sss; m.bump = s.bump; m.bumpFreq = s.bumpFreq;',
          '  if (dot(s.n, s.n) > 0.0) n = normalize(s.n);');
      }
      body.push('}',
        'void material(float id, vec3 p, vec3 n, inout Mat m) { vec3 ns = n; mlMaterialN(id, p, ns, m); }');
      if (cfg.normalHook && (hasMat || hasDecal)) body.push(
        '// the pipeline calls material(hitId, p, n, m) with a local n: route it to the inout variant so the layer can set the shading normal',
        '#define material(ID, P, N, M) mlMaterialN(ID, P, N, M)');
      out.push(body.join('\n'));

      const uniforms = {};
      for (const f of usedFrames) for (let i = 0; i < 3; i++) uniforms[frameUniform(f, i)] = { type: 'vec4' };
      compiled = { glsl: out.join('\n') + '\n', uniforms, sets: st.sets.slice(), uses: { ...uses, decals: hasDecal, displace: hasDisp },
        frames: [...usedFrames], decalImages: decalImages.slice(), bounds: displacements.map((d) => ({ kind: d.pattern.kind, ...d.bound })) };
      return compiled;
    },
    // the full model GLSL: wrapped source under renamed entry points + the layer
    wrapGlsl(baseGlsl) {
      return `#define map mlBaseMap\n#define material mlBaseMaterial\n${baseGlsl}\n#undef map\n#undef material\n${layer.compile().glsl}`;
    },
    // A new scene model with the layer applied. `overrides.scene` is merged into the scene block (e.g. maxSteps).
    apply(model, overrides = {}) {
      const base = model?.default ?? model;
      const c = layer.compile();
      const src = base.glsl ?? base.glslSource ?? '';
      let probe = src;
      if (typeof src === 'function') { try { probe = src({ params: {} }); } catch { probe = 'void material('; } }   // generators that need real params: assume material()
      const hasMaterial = /\bvoid\s+material\s*\(/.test(probe);
      const stub = hasMaterial ? '' : '\nvoid material(float id, vec3 p, vec3 n, inout Mat m) {}\n';
      const glsl = typeof src === 'function' ? (a) => layer.wrapGlsl(src(a) + stub) : layer.wrapGlsl(src + stub);
      const scene = { ...(base.scene || {}), ...(overrides.scene || {}), uniforms: { ...(base.scene?.uniforms || {}), ...c.uniforms, ...(overrides.scene?.uniforms || {}) } };
      const baseOnFrame = overrides.onFrame ?? base.onFrame;
      const out = { ...base, ...overrides, name: overrides.name ?? `${base.name || 'scene'} + materials`, scene, glsl,
        onFrame(ctx) {
          const r = typeof baseOnFrame === 'function' ? baseOnFrame(ctx) : undefined;
          layer.onFrame(ctx, r);
          return r;
        } };
      delete out.glslSource;
      return out;
    },
    // Per-frame: attach the texture uniforms once (before the first draw), let the scene update its frames, upload them.
    //   updateFrames(ctx, frameData): optional callback set by the scene (layer.updateFrames = ...) that calls setFrame().
    updateFrames: null,
    onFrame(ctx, frameData = null) {
      if (ctx?.sr) layer.attach(ctx.sr);
      if (typeof layer.updateFrames === 'function') layer.updateFrames(ctx, frameData);
      for (const [name, f] of frames) {
        if (!f.dirty || !compiled?.frames.includes(name)) continue;
        f.dirty = false;
        for (let i = 0; i < 3; i++) (ctx.setUniform ?? ctx.sr?.setUniform)?.(frameUniform(name, i), f.rows[i]);
      }
    },
    // Load what the compiled layer needs: PBR sets into the two texture arrays, decal designs into the decal array.
    // opts: { THREE, baseUrl (assets directory URL), textureSize (1024), anisotropy (8) }
    async load({ THREE, baseUrl, textureSize = 1024, anisotropy = 8 } = {}) {
      if (!THREE) throw new Error('matlayer.load: pass { THREE }');
      THREE_ = THREE;
      const c = layer.compile();
      const { loadTextureSets, decalArrayTexture } = await import('./textures.js');
      if (c.sets.length) textures = await loadTextureSets(THREE, c.sets, { ...(baseUrl ? { baseUrl } : {}), size: textureSize, anisotropy });
      if (c.decalImages.length) decalTex = decalArrayTexture(THREE, c.decalImages.map((d) => makeDecalImage(d, cfg.decalSize)), { anisotropy });
      return layer;
    },
    get loaded() { return { sets: textures?.sets ?? [], decals: !!decalTex }; },
    // add the sampler uniforms to a scene renderer (idempotent; must run before its first draw: onFrame() does)
    attach(sr) {
      if (!sr?.uniforms) return;
      if (textures && sr.uniforms.mlTexA?.value !== textures.texA) { sr.uniforms.mlTexA = { value: textures.texA }; sr.uniforms.mlTexB = { value: textures.texB }; }
      if (decalTex && sr.uniforms.mlTexD?.value !== decalTex) sr.uniforms.mlTexD = { value: decalTex };
    },
    dispose() { textures?.dispose(); decalTex?.dispose(); textures = decalTex = null; },
    get THREE() { return THREE_; },
  };
  return layer;
}

export { hex, v3 };
