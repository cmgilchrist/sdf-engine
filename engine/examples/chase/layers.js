// Chase example: the worm's scalar animation channels, as one layer stack on the generic engine/motion/anim.js layers
// (breathLayer, ingestLayer = the swallow bulge) plus the chase-specific wave / peristalsis / strike layers.
// Spine positions are still applyDeform's job; this is the blend the uniforms are filled from, so the swallow, the strike
// and the breath are weights and not separate code paths.
import { createLayerStack, breathLayer, ingestLayer } from '../../motion/index.js';

/**
 * The chase's scalar channels, as one stack. ctx.sim is the chase state.
 * Writes ctx.out = { gape, lift, waveAmp, periAmp, bulgeAmp, breathWeight, breathDepth, breathRate }.
 */
export function chaseLayers() {
  const stack = createLayerStack();
  // idle breath is always on; exertion scales depth and rate inside the sim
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
    ctx.out.gape = w * (s.gape ?? 0.12);   // the sim owns the gape (including the swallow)
  }, 1);
  // the swallow bulge; the mouth stays where the sim's gape puts it (isOpen never forces it open)
  ingestLayer(stack, { name: 'swallow', center: 0.9, width: 0.09 });
  return stack;
}
