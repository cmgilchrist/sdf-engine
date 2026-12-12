// Minimal PNG decoder (8-bit RGB/RGBA, non-interlaced: what Chrome screenshots produce) -> { w, h, rgba }.
import zlib from 'zlib';
import fs from 'fs';
export function readPng(file) {
  const b = fs.readFileSync(file);
  let p = 8, w = 0, h = 0, ct = 0, bd = 0; const idat = [];
  while (p < b.length) {
    const len = b.readUInt32BE(p), type = b.toString('ascii', p + 4, p + 8), d = b.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); bd = d[8]; ct = d[9]; if (d[12]) throw new Error('interlaced PNG'); }
    else if (type === 'IDAT') idat.push(d);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (bd !== 8 || (ct !== 2 && ct !== 6)) throw new Error(`unsupported PNG bd=${bd} ct=${ct}`);
  const bpp = ct === 6 ? 4 : 3, stride = w * bpp, raw = zlib.inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), o = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[o + x - bpp] : 0, up = y ? px[o - stride + x] : 0, c = y && x >= bpp ? px[o - stride + x - bpp] : 0;
      let v = src[x];
      if (f === 1) v += a; else if (f === 2) v += up; else if (f === 3) v += (a + up) >> 1;
      else if (f === 4) { const pp = a + up - c, pa = Math.abs(pp - a), pb = Math.abs(pp - up), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c; }
      px[o + x] = v & 255;
    }
  }
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) { rgba[i * 4] = px[i * bpp]; rgba[i * 4 + 1] = px[i * bpp + 1]; rgba[i * 4 + 2] = px[i * bpp + 2]; rgba[i * 4 + 3] = 255; }
  return { w, h, rgba };
}
// mean |d| over RGB (in 0..255 units) and % of pixels whose max channel |d| > 16
export function diffPng(fa, fb) {
  const A = readPng(fa), B = readPng(fb);
  if (A.w !== B.w || A.h !== B.h) return { mean: Infinity, px16: 100, note: `size ${A.w}x${A.h} vs ${B.w}x${B.h}` };
  let sum = 0, n16 = 0; const N = A.w * A.h;
  for (let i = 0; i < N; i++) {
    let m = 0;
    for (let c = 0; c < 3; c++) { const d = Math.abs(A.rgba[i * 4 + c] - B.rgba[i * 4 + c]); sum += d; if (d > m) m = d; }
    if (m > 16) n16++;
  }
  return { mean: sum / (N * 3), px16: (100 * n16) / N };
}
