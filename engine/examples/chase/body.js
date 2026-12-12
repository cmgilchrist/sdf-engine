// Worm body profile shared by the chase and creature examples (example code, not engine).

/** Rest radius of a worm, tail -> head, metres. */
export function bodyRadius(arc01) {
  const a = Math.min(1, Math.max(0, arc01));
  const tail = a * a * (3 - 2 * a);
  const s = Math.min(1, Math.max(0, (a - 0.08) / 0.2));
  const head = Math.min(1, Math.max(0, (a - 0.78) / 0.14));
  const tip = Math.min(1, Math.max(0, (a - 0.93) / 0.07));
  let r = 0.14 + 0.28 * (s * s * (3 - 2 * s));
  r += 0.10 * (head * head * (3 - 2 * head));
  r -= 0.12 * (tip * tip * (3 - 2 * tip));
  return r * (0.55 + 0.45 * tail);
}
