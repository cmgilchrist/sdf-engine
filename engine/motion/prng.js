// Seedable PRNG for the deterministic sim. Mulberry32: 32-bit state, so the whole generator is one integer that a
// snapshot can carry (createSim stores it; a restored sim draws the same numbers a fresh run would).
//
//   const rng = createRng(42); rng();  rng.state  (read / write the 32-bit state)
//   const f = mulberry32(42);  f()                (plain function, same sequence)

function next(a) {
  a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return [a, ((t ^ (t >>> 14)) >>> 0) / 4294967296];
}

/** Mulberry32 with readable / writable state: rng() -> [0, 1); rng.state is the int32 state. */
export function createRng(seed) {
  let a = ((seed >>> 0) || 1) | 0;
  const rng = () => { const r = next(a); a = r[0]; return r[1]; };
  Object.defineProperty(rng, 'state', { get: () => a, set: (s) => { a = s | 0; }, enumerable: true });
  return rng;
}

/** Mulberry32. Same seed => same sequence. */
export function mulberry32(seed) { return createRng(seed); }
