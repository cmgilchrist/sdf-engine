// Copyright (c) 2026 Colin M. Gilchrist, MIT (see /LICENSE).
// IEEE 754 half floats (binary16) for baked distance textures (R16F): round to nearest even, little-endian when stored.

const F32 = new Float32Array(1), U32 = new Uint32Array(F32.buffer);

// float -> half bits (round to nearest even; overflow -> +-inf, underflow -> denormal / +-0)
export function toHalf(v) {
  F32[0] = v; const u = U32[0];
  const sign = (u >>> 16) & 0x8000; let exp = ((u >>> 23) & 0xff) - 127 + 15; let mant = u & 0x7fffff;
  if (exp <= 0) { if (exp < -10) return sign; mant |= 0x800000; const sh = 14 - exp; let h = mant >> sh; const rem = mant & ((1 << sh) - 1), hb = 1 << (sh - 1);
    if (rem > hb || (rem === hb && (h & 1))) h++; return sign | h; }
  if (exp >= 31) return sign | 0x7c00;   // (NaN maps to inf: distances are never NaN)
  let h = (exp << 10) | (mant >> 13); const rem = mant & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (h & 1))) h++;
  return sign | h;
}

// half bits -> float
export function fromHalf(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}

// Float32Array of distances -> Uint16Array of halves, clamped to +-band (band = Infinity: no clamp)
export function packHalf(f32, band = Infinity) {
  const out = new Uint16Array(f32.length);
  for (let i = 0; i < f32.length; i++) out[i] = toHalf(Math.max(-band, Math.min(band, f32[i])));
  return out;
}

// Uint16Array of halves -> Float32Array
export function unpackHalf(u16) {
  const out = new Float32Array(u16.length);
  for (let i = 0; i < u16.length; i++) out[i] = fromHalf(u16[i]);
  return out;
}
