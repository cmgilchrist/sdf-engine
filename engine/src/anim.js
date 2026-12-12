// Animation layering (chase-engine system 6). A stack of named layers with weights. Each layer
// writes an additive delta (radius, bend, gape, a uniform) and the stack sums them, so a swallow
// plays on top of locomotion and the breath never stops. Weights are 0..1 and may change every frame.
//
//   const stack = createLayerStack();
//   stack.add('breathe', { weight: 1, apply(ctx, w) { /* read ctx.sim, write ctx.out */ } });
//   stack.setWeight('swallow', 0.8);
//   stack.apply(ctx);   // ctx.out starts empty; layers add into it
//
// The chase builds its spine with applyDeform (src/deform.js) and uses this stack for the
// scalar channels (gape, exertion blend, which layers are on). Layers are plain functions, so a
// vehicle or a machine can register its own.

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
 * The chase's scalar channels, as one stack. ctx.sim is the chase state.
 * Writes ctx.out = { gape, lift, waveAmp, periAmp, bulgeAmp, breathWeight, breathDepth, breathRate }.
 * Spine positions are still applyDeform's job; this is the blend the uniforms are filled from,
 * so the swallow, the strike and the breath are weights and not separate code paths.
 */
export function chaseLayers() {
  const stack = createLayerStack();
  // idle breath is always on; exertion scales depth and rate inside the sim. Weight stays 1
  // unless a caller turns the layer down.
  stack.add('breathe', (ctx, w) => {
    const s = ctx.sim;
    ctx.out.breathWeight = w * (s.breathWeight ?? 1);
    ctx.out.breathDepth = s.breathDepth;
    ctx.out.breathRate = s.breathRate;
    ctx.out.breaths = s.breaths;
  }, 1);
  stack.add('wave', (ctx, w) => {
    const s = ctx.sim;
    const moving = Math.min(1, (s.head?.speed || 0) / Math.max(s.wormSpeed || 1, 0.5));
    ctx.out.waveAmp = w * (0.05 + 0.16 * moving) * (s.phase === 'tunnel' ? 0.35 : 1);
    ctx.out.wavePhase = (s.t || 0) * (2.2 + 2.4 * moving);
  }, 1);
  stack.add('peristalsis', (ctx, w) => {
    const s = ctx.sim;
    ctx.out.periAmp = w * (0.012 + 0.02 * (s.exertion || 0));
    ctx.out.periPhase = (s.t || 0) * 5.5;
  }, 1);
  stack.add('strike', (ctx, w) => {
    const s = ctx.sim;
    ctx.out.lift = w * (s.strikeLift || 0);
    ctx.out.gape = (ctx.out.gape || 0.32) + w * Math.max(0, (s.gape || 0.32) - 0.32);
  }, 1);
  stack.add('swallow', (ctx, w) => {
    const s = ctx.sim;
    ctx.out.bulgeAmp = w * (s.bulgeAmp || 0);
    ctx.out.bulgeCenter = s.bulgeCenter ?? 0.9;
    ctx.out.bulgeWidth = s.bulgeWidth ?? 0.14;
    if (s.phase === 'swallow') ctx.out.gape = Math.max(ctx.out.gape || 0, 0.42 * w + 0.2);
  }, 1);
  return stack;
}
