// Chase example: the worm's scalar animation channels, as one layer stack on the generic engine/motion/anim.js layers
// (breathLayer, ingestLayer = the swallow bulge) plus the chase-specific wave / peristalsis / strike layers.
import { createLayerStack, breathLayer, ingestLayer } from '../../motion/index.js';

/**
 * The chase's scalar channels, as one stack. ctx.sim is the chase state.
 * Writes ctx.out = { gape, lift, waveAmp, periAmp, bulgeAmp, breathWeight, breathDepth, breathRate }.
 */
export function chaseLayers() {
  const stack = createLayerStack();
  breathLayer(stack, 'breathe', 1);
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
  ingestLayer(stack, { name: 'swallow', isOpen: (s) => s.phase === 'swallow', open: 0.42, openBase: 0.2, center: 0.9, width: 0.14 });
  return stack;
}
