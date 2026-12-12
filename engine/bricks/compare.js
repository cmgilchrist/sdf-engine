// Compare two bakes of the same field (CPU against GPU, or two GPUs). Brick sets per level and the
// stored codes of the bricks both have. A sound pair has no one-sided brick except where a centre
// sits within float noise of the occupancy threshold, and codes that differ by a bin or two.

export function compareMaps(a, b) {
  const out = {
    bricksA: a.bricks, bricksB: b.bricks, onlyA: 0, onlyB: 0, common: 0,
    maxCodeDiff: 0, maxAbsDist: 0, meanAbsDist: 0, diffCodes: 0, codes: 0, levels: [],
  };
  let sum = 0;
  const n = Math.min(a.levels.length, b.levels.length);
  if (a.levels.length !== b.levels.length || a.bits !== b.bits || a.N !== b.N) out.mismatch = 'layout';
  for (let li = 0; li < n; li++) {
    const A = a.levels[li], B = b.levels[li];
    const unit = (2 * A.band) / (a.bits === 8 ? 255 : 65535);
    const row = { nearA: A.near, nearB: B.near, onlyA: 0, onlyB: 0, maxCodeDiff: 0 };
    for (const [key, ba] of A.brickByCoord) {
      const bb = B.brickByCoord.get(key);
      if (!bb) { row.onlyA++; continue; }
      out.common++;
      const ca = ba.codes, cb = bb.codes;
      for (let i = 0; i < ca.length; i++) {
        const d = Math.abs(ca[i] - cb[i]);
        if (d) { out.diffCodes++; sum += d * unit; if (d > row.maxCodeDiff) row.maxCodeDiff = d; }
      }
      out.codes += ca.length;
    }
    for (const key of B.brickByCoord.keys()) if (!A.brickByCoord.has(key)) row.onlyB++;
    out.onlyA += row.onlyA; out.onlyB += row.onlyB;
    out.maxCodeDiff = Math.max(out.maxCodeDiff, row.maxCodeDiff);
    out.maxAbsDist = Math.max(out.maxAbsDist, row.maxCodeDiff * unit);
    out.levels.push(row);
  }
  out.meanAbsDist = out.codes ? sum / out.codes : 0;
  return out;
}
