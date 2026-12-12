// Materials showcase lab page (engine/matlayer). One page, several demos, hosted by the shared raylab:
//   ?demo=gallery      the material gallery (PBR sets, procedural, wear, decals, micro-displacement)   [default]
//   ?demo=sandworm     the sandworm example re-skinned (weathered chitin, caked sand)
//   ?demo=primitives   the SDF-library example re-skinned (worn enamel, cast iron, concrete)
//   &before=1          the same scene WITHOUT the material layer (before / after stills)
//   &bench=1           live benchmark: window.__bench = { frames, gpuMsMean, gpuMsP95, fps, ... } (see bench.js)
//   &tex=512           texture-array layer size (default 1024)      &aniso=4   anisotropy of the texture arrays (default 8)
//   &ml=k:v,k:v        override layer quality knobs for every preset, e.g. &ml=curvature:0,bump:0,triMinWeight:0.1
//                      (engine/matlayer/layer.js QUALITY_KNOBS; for tuning the cost on the target GPU without code edits)
// plus every raylab option (?view=, ?quality=draft|high|ultra, ?shot=<view>&t=&w=&h=&spp=, model params).
import * as THREE from 'three';
import { createRayLab } from '../../host/index.js';
import { installBench } from './bench.js';

const Q = new URLSearchParams(location.search);
const demo = Q.get('demo') || 'gallery';
const before = Q.get('before') === '1';

// ?ml=knob:value,... -> createMaterialLayer({ quality }) overrides, applied to draft / high / ultra alike
const knobs = Object.fromEntries((Q.get('ml') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split(':'); return [k, +v]; }));
const layerOpts = Object.keys(knobs).length ? { quality: { draft: knobs, high: knobs, ultra: knobs } } : {};

const DEMOS = {
  async gallery() {
    const g = await import('./gallery.model.js');
    const { model, layer } = g.createGallery(layerOpts);
    return { model, layer, base: g.galleryBase, views: g.VIEWS,
      lab: { title: 'MATERIAL GALLERY', timeline: { duration: 12, animation: 'turn' }, panel: ['wear', 'grime', 'turn'], demos: [['TURN', 'turn']],
        credit: 'PBR textures: Poly Haven, CC0' } };
  },
  async sandworm() { return (await import('./reskin-sandworm.js')).createSandwormReskin(layerOpts); },
  async primitives() { return (await import('./reskin-primitives.js')).createPrimitivesReskin(layerOpts); },
};
if (!DEMOS[demo]) throw new Error(`materials-showcase: unknown demo "${demo}" (${Object.keys(DEMOS).join(', ')})`);

const d = await DEMOS[demo]();
const model = before ? d.base : d.model;
// textures first: the sampler uniforms must exist before the first draw, and shots must not race the decode
if (!before) await d.layer.load({ THREE, textureSize: +(Q.get('tex') || 1024), anisotropy: +(Q.get('aniso') || 8) });
const bench = Q.get('bench') === '1' ? installBench() : null;
const lab = createRayLab({
  toggles: [], panel: [], demos: [], ...d.lab,
  title: before ? `${d.lab.title} · BEFORE` : d.lab.title,
  model, views: d.views, onFrame: (ctx) => { bench?.onFrame(ctx); return model.onFrame?.(ctx); },
  ...(d.baseUrl ? { baseUrl: d.baseUrl } : {}),
});
bench?.start(lab, { demo, before });
window.__matlayer = { demo, before, layer: d.layer, lab };
