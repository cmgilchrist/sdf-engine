// Animation layer stack (engine/motion). A stack of named layers with weights. Each layer
// writes an additive delta (radius, bend, gape, a uniform) and the stack sums them, so a swallow
// plays on top of locomotion and the breath never stops. Weights are 0..1 and may change every frame.
//
//   const stack = createLayerStack();
//   stack.add('breathe', { weight: 1, apply(ctx, w) { /* read ctx.sim, write ctx.out */ } });
//   stack.setWeight('swallow', 0.8);
//   stack.apply(ctx);   // ctx.out starts empty; layers add into it
//
// A body builds its spine with applyDeform (deform.js) and uses this stack for the scalar
// channels (gape, exertion blend, which layers are on). Layers are plain functions, so a
// vehicle or a machine can register its own. breathLayer / ingestLayer below are the stock ones.

export function createLayerStack() {
  const layers = [];
  const byName = new Map();
  return {
    /** fn(ctx, weight). Later layers see earlier writes. */
    add(name, fn, weight = 1) {
      if (byName.has(name)) throw new Error(`anim: duplicate layer "${name}"`);
      const L = { name, fn, weight };
      layers.push(L);
      byName.set(name, L);
      return this;
    },
    setWeight(name, w) {
      const L = byName.get(name);
      if (!L) throw new Error(`anim: no layer "${name}"`);
      L.weight = w;
      return this;
    },
    get weight() { return Object.fromEntries(layers.map((L) => [L.name, L.weight])); },
    /**
     * Run every layer whose weight is above 1e-4. ctx is shared; a layer that should add
     * (not replace) reads what is already there. Returns ctx.out (created if missing).
     */
    apply(ctx) {
      if (!ctx.out) ctx.out = {};
      for (const L of layers) {
        if (L.weight > 1e-4) L.fn(ctx, L.weight);
      }
      return ctx.out;
    },
    /** Names in order, for a HUD or a dump. */
    names() { return layers.map((L) => L.name); },
  };
}

/**
 * Sum a scalar channel. Layers contribute `weight * value`; missing values contribute 0.
 * `fn(layerName) -> number`. Used when the contribution is a single number per layer
 * (a gape, a lift) rather than a spine rewrite.
 */
export function sumChannel(stack, fn) {
  let s = 0;
  for (const [name, w] of Object.entries(stack.weight)) {
    if (w > 1e-4) s += w * (Number(fn(name)) || 0);
  }
  return s;
}

/**
 * Breathing channel as a layer. Reads ctx.sim.{ breaths, breathRate, breathDepth, breathWeight? } (a sim maps its
 * exertion signal to rate and depth); writes ctx.out.{ breathWeight, breathDepth, breathRate, breaths }.
 */
export function breathLayer(stack, name = 'breathe', weight = 1) {
  return stack.add(name, (ctx, w) => {
    const s = ctx.sim;
    ctx.out.breathWeight = w * (s.breathWeight ?? 1);
    ctx.out.breathDepth = s.breathDepth;
    ctx.out.breathRate = s.breathRate;
    ctx.out.breaths = s.breaths;
  }, weight);
}

/**
 * Ingest + travelling bulge as a layer (a swallow, a pig in a python, a pulse along a hose). Reads
 * ctx.sim.{ bulgeAmp, bulgeCenter?, bulgeWidth?, [openKey] } and, while `isOpen(sim)` is true, opens the mouth channel
 * ctx.out[gapeKey] to at least `open * w + openBase`. Writes ctx.out.{ bulgeAmp, bulgeCenter, bulgeWidth }.
 */
export function ingestLayer(stack, { name = 'ingest', weight = 1, isOpen = () => false, gapeKey = 'gape', open = 0.42, openBase = 0.2,
  center = 0.9, width = 0.14 } = {}) {
  return stack.add(name, (ctx, w) => {
    const s = ctx.sim;
    ctx.out.bulgeAmp = w * (s.bulgeAmp || 0);
    ctx.out.bulgeCenter = s.bulgeCenter ?? center;
    ctx.out.bulgeWidth = s.bulgeWidth ?? width;
    if (isOpen(s)) ctx.out[gapeKey] = Math.max(ctx.out[gapeKey] || 0, open * w + openBase);
  }, weight);
}
