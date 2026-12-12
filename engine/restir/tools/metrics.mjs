// Image-quality metrics on 8-bit sRGB PNGs, zero dependencies (Node 18+): LDR-FLIP, SSIM, PSNR / MSE / relMSE.
//   node engine/restir/tools/metrics.mjs <ref.png> <test.png> [more test pngs...] [--json] [--flip-map out.png] [--ppd 67]
// prints per test image  `name  FLIP x.xxxx  SSIM x.xxxx  PSNR xx.xx dB`  (--json: one {ref, test, flip, ssim, psnr} line each).
// --flip-map writes the per-pixel FLIP error as a magma-coloured PNG (several test images: out-<test name>.png each).
// Lower FLIP is better (0 = identical, 1 = maximal perceived difference); higher SSIM / PSNR is better.
// API: flip(ref, test, { ppd }) -> { mean, map }, ssim(a, b), mse(a, b), psnr(a, b), relMse(ref, test), writePng(file, w, h, rgba),
//      magma(t) -> [r, g, b]. Images are { w, h, rgba } as returned by readPng (tools/png.mjs); alpha is ignored.
//
// FLIP: Andersson, Nilsson, Akenine-Moller, Oskarsson, Astrom, Fairchild, "FLIP: A Difference Evaluator for Alternating
//   Images", Proc. ACM Comput. Graph. Interact. Tech. 3(2), 2020. LDR pipeline, following the paper and its reference
//   implementation: sRGB -> linear -> YCxCz, contrast-sensitivity prefilter (Gaussian sums per opponent channel at the given
//   pixels per degree), clamp in linear RGB, CIELAB with Hunt adjustment, HyAB distance, error redistribution; feature
//   (edge / point) differences on the unfiltered achromatic channel; error = colour ^ (1 - feature). Borders are replicated.
//   Default 67 ppd = 0.7 m from a 0.7 m wide, 3840 px monitor.
// SSIM: Wang, Bovik, Sheikh, Simoncelli, "Image Quality Assessment: From Error Visibility to Structural Similarity",
//   IEEE Trans. Image Process. 13(4), 2004. Luma (BT.601) of the sRGB values, 11x11 Gaussian window (sigma 1.5),
//   K1 = 0.01, K2 = 0.03, L = 255, mean over the VALID region (no padding: (w-10) x (h-10) windows), no downsampling.
import zlib from 'zlib';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { readPng } from '../../tools/png.mjs';

const same = (a, b) => { if (a.w !== b.w || a.h !== b.h) throw new Error(`size ${a.w}x${a.h} vs ${b.w}x${b.h}`); return a.w * a.h; };

// ---- MSE / PSNR / relMSE (RGB, 0..255) ----
export function mse(a, b) {
  const N = same(a, b); let s = 0;
  for (let i = 0; i < N; i++) for (let c = 0; c < 3; c++) { const d = a.rgba[i * 4 + c] - b.rgba[i * 4 + c]; s += d * d; }
  return s / (N * 3);
}
export function psnr(a, b) { const m = mse(a, b); return m === 0 ? Infinity : 10 * Math.log10((255 * 255) / m); }
// relative MSE on values scaled to 0..1: mean of (test - ref)^2 / (ref^2 + 0.01)
export function relMse(ref, test) {
  const N = same(ref, test); let s = 0;
  for (let i = 0; i < N; i++) for (let c = 0; c < 3; c++) { const r = ref.rgba[i * 4 + c] / 255, d = test.rgba[i * 4 + c] / 255 - r; s += (d * d) / (r * r + 0.01); }
  return s / (N * 3);
}

// ---- separable filtering ----
// correlate one axis with kernel k (odd length); replicate border, or valid region (output shrinks by k.length - 1)
function conv(src, w, h, k, horiz, valid = false) {
  const n = k.length, r = n >> 1;
  if (horiz) {
    const ow = valid ? w - 2 * r : w, dst = new Float32Array(ow * h), off = valid ? 0 : r;
    for (let y = 0; y < h; y++) {
      const so = y * w, o = y * ow;
      for (let x = 0; x < ow; x++) {
        let s = 0; const x0 = x - off;
        if (x0 >= 0 && x0 + n <= w) for (let i = 0; i < n; i++) s += k[i] * src[so + x0 + i];
        else for (let i = 0; i < n; i++) { const xx = x0 + i; s += k[i] * src[so + (xx < 0 ? 0 : xx >= w ? w - 1 : xx)]; }
        dst[o + x] = s;
      }
    }
    return dst;
  }
  const oh = valid ? h - 2 * r : h, dst = new Float32Array(w * oh), off = valid ? 0 : r;
  for (let y = 0; y < oh; y++) {
    const o = y * w;
    for (let i = 0; i < n; i++) {
      const yy = y - off + i, so = (yy < 0 ? 0 : yy >= h ? h - 1 : yy) * w, kv = k[i];
      for (let x = 0; x < w; x++) dst[o + x] += kv * src[so + x];
    }
  }
  return dst;
}

// ---- SSIM ----
export function ssim(a, b) {
  const N = same(a, b), { w, h } = a;
  if (w < 11 || h < 11) throw new Error('ssim: image smaller than the 11x11 window');
  const k = new Float64Array(11); let ks = 0;
  for (let i = 0; i < 11; i++) ks += k[i] = Math.exp(-((i - 5) ** 2) / (2 * 1.5 * 1.5));
  for (let i = 0; i < 11; i++) k[i] /= ks;
  const X = new Float32Array(N), Y = new Float32Array(N), XX = new Float32Array(N), YY = new Float32Array(N), XY = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const x = 0.299 * a.rgba[i * 4] + 0.587 * a.rgba[i * 4 + 1] + 0.114 * a.rgba[i * 4 + 2];
    const y = 0.299 * b.rgba[i * 4] + 0.587 * b.rgba[i * 4 + 1] + 0.114 * b.rgba[i * 4 + 2];
    X[i] = x; Y[i] = y; XX[i] = x * x; YY[i] = y * y; XY[i] = x * y;
  }
  const win = (p) => conv(conv(p, w, h, k, true, true), w - 10, h, k, false, true);
  const mx = win(X), my = win(Y), sxx = win(XX), syy = win(YY), sxy = win(XY);
  const C1 = (0.01 * 255) ** 2, C2 = (0.03 * 255) ** 2;
  let s = 0;
  for (let i = 0; i < mx.length; i++) {
    const ux = mx[i], uy = my[i], vx = sxx[i] - ux * ux, vy = syy[i] - uy * uy, cov = sxy[i] - ux * uy;
    s += ((2 * ux * uy + C1) * (2 * cov + C2)) / ((ux * ux + uy * uy + C1) * (vx + vy + C2));
  }
  return s / mx.length;
}

// ---- FLIP ----
// linear sRGB (D65) -> XYZ, and its inverse
const M = [10135552 / 24577794, 8788810 / 24577794, 4435075 / 24577794, 2613072 / 12288897, 8788810 / 12288897, 887015 / 12288897, 1425312 / 73733382, 8788810 / 73733382, 70074185 / 73733382];
const MI = (() => {
  const [a, b, c, d, e, f, g, h, i] = M, det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [e * i - f * h, c * h - b * i, b * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f, d * h - e * g, b * g - a * h, a * e - b * d].map((v) => v / det);
})();
const WHITE = [M[0] + M[1] + M[2], M[3] + M[4] + M[5], M[6] + M[7] + M[8]];   // XYZ of linear RGB (1,1,1)
const SRGB = Float64Array.from({ length: 256 }, (_, i) => { const v = i / 255; return v > 0.04045 ? ((v + 0.055) / 1.055) ** 2.4 : v / 12.92; });
const labF = (t) => (t > (6 / 29) ** 3 ? Math.cbrt(t) : t / (3 * (6 / 29) ** 2) + 4 / 29);
// linear RGB -> Hunt-adjusted CIELAB [L, a * L/100, b * L/100]
function huntLab(r, g, b, out, o = 0) {
  const fx = labF((M[0] * r + M[1] * g + M[2] * b) / WHITE[0]), fy = labF((M[3] * r + M[4] * g + M[5] * b) / WHITE[1]), fz = labF((M[6] * r + M[7] * g + M[8] * b) / WHITE[2]);
  const L = 116 * fy - 16;
  out[o] = L; out[o + 1] = 0.01 * L * 500 * (fx - fy); out[o + 2] = 0.01 * L * 200 * (fy - fz);
  return out;
}
const QC = 0.7, QF = 0.5, PC = 0.4, PT = 0.95;
const CMAX = (() => { const g = huntLab(0, 1, 0, []), b = huntLab(0, 0, 1, []); return (Math.abs(g[0] - b[0]) + Math.hypot(g[1] - b[1], g[2] - b[2])) ** QC; })();

// sRGB bytes -> planar YCxCz (Y = 116 y - 16, Cx = 500 (x - y), Cz = 200 (y - z), x/y/z relative to WHITE)
function toYCxCz(img) {
  const N = img.w * img.h, Y = new Float32Array(N), Cx = new Float32Array(N), Cz = new Float32Array(N), p = img.rgba;
  for (let i = 0; i < N; i++) {
    const r = SRGB[p[i * 4]], g = SRGB[p[i * 4 + 1]], b = SRGB[p[i * 4 + 2]];
    const x = (M[0] * r + M[1] * g + M[2] * b) / WHITE[0], y = (M[3] * r + M[4] * g + M[5] * b) / WHITE[1], z = (M[6] * r + M[7] * g + M[8] * b) / WHITE[2];
    Y[i] = 116 * y - 16; Cx[i] = 500 * (x - y); Cz[i] = 200 * (y - z);
  }
  return [Y, Cx, Cz];
}
// contrast sensitivity filters: per channel a sum of Gaussians a_i sqrt(pi / b_i) exp(-pi^2 d^2 / b_i), d in degrees,
// normalised to unit 2-D sum; each term is separable, so a channel is a list of 1-D kernels applied along both axes.
const CSF = [[[1, 0.0047]], [[1, 0.0053]], [[34.1, 0.04], [13.5, 0.025]]];   // A, RG, BY: [a, b] terms
function csfKernels(ppd) {
  const r = Math.ceil(3 * Math.sqrt(0.04 / (2 * Math.PI ** 2)) * ppd);       // from the widest Gaussian (BY, b = 0.04)
  return CSF.map((terms) => {
    const ks = terms.map(([a, b]) => {
      const k = new Float64Array(2 * r + 1); let s = 0;
      for (let i = -r; i <= r; i++) s += k[i + r] = Math.exp((-(Math.PI ** 2) * (i / ppd) ** 2) / b);
      return { k, amp: a * Math.sqrt(Math.PI / b), sum: s };
    });
    const tot = ks.reduce((t, e) => t + e.amp * e.sum * e.sum, 0);            // 2-D sum of the whole filter
    return ks.map(({ k, amp }) => k.map((v) => v * Math.sqrt(amp / tot)));    // sqrt: the kernel is applied along x and y
  });
}
// prefilter -> clamp in linear RGB -> Hunt-adjusted Lab, interleaved Float32Array(3N)
function preprocess(ch, w, h, kernels) {
  const N = w * h, f = ch.map((p, c) => {
    let acc = null;
    for (const k of kernels[c]) {
      const t = conv(conv(p, w, h, k, true), w, h, k, false);
      if (!acc) acc = t; else for (let i = 0; i < N; i++) acc[i] += t[i];
    }
    return acc;
  });
  const lab = new Float32Array(N * 3), c01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  for (let i = 0; i < N; i++) {
    const y = (f[0][i] + 16) / 116, X = (f[1][i] / 500 + y) * WHITE[0], Y = y * WHITE[1], Z = (y - f[2][i] / 200) * WHITE[2];
    huntLab(c01(MI[0] * X + MI[1] * Y + MI[2] * Z), c01(MI[3] * X + MI[4] * Y + MI[5] * Z), c01(MI[6] * X + MI[7] * Y + MI[8] * Z), lab, i * 3);
  }
  return lab;
}
// edge (1st) and point (2nd Gaussian derivative) detectors, sd = w/2 * ppd with w = 0.082 deg; positive weights are
// normalised to sum 1 and negative ones to -1 (2-D), which factors into a normalised derivative and a normalised Gaussian.
function featureKernels(ppd) {
  const sd = 0.5 * 0.082 * ppd, r = Math.ceil(3 * sd), n = 2 * r + 1;
  const g = new Float64Array(n), de = new Float64Array(n), dp = new Float64Array(n);
  for (let i = -r; i <= r; i++) { const v = Math.exp(-(i * i) / (2 * sd * sd)); g[i + r] = v; de[i + r] = -i * v; dp[i + r] = (i * i / (sd * sd) - 1) * v; }
  const norm = (k) => { let p = 0, q = 0; for (const v of k) if (v > 0) p += v; else q -= v; return k.map((v) => (v > 0 ? v / p : q ? v / q : v)); };
  return { g: norm(g), de: norm(de), dp: norm(dp) };
}
// gradient-magnitude style responses: [|edge|, |point|] per pixel
function features(Y, w, h, { g, de, dp }) {
  const N = w * h, y = new Float32Array(N);
  for (let i = 0; i < N; i++) y[i] = (Y[i] + 16) / 116;
  const gh = conv(y, w, h, g, true);
  const mag = (d) => {
    const fx = conv(conv(y, w, h, d, true), w, h, g, false), fy = conv(gh, w, h, d, false), m = new Float32Array(N);
    for (let i = 0; i < N; i++) m[i] = Math.hypot(fx[i], fy[i]);
    return m;
  };
  return [mag(de), mag(dp)];
}
export function flip(ref, test, { ppd = 67 } = {}) {
  const N = same(ref, test), { w, h } = ref;
  const R = toYCxCz(ref), T = toYCxCz(test), ck = csfKernels(ppd), fk = featureKernels(ppd);
  const labR = preprocess(R, w, h, ck), labT = preprocess(T, w, h, ck);
  const [eR, pR] = features(R[0], w, h, fk), [eT, pT] = features(T[0], w, h, fk);
  const map = new Float32Array(N), lim = PC * CMAX; let sum = 0;
  for (let i = 0; i < N; i++) {
    const j = i * 3, hyab = Math.abs(labR[j] - labT[j]) + Math.hypot(labR[j + 1] - labT[j + 1], labR[j + 2] - labT[j + 2]);
    const e = hyab ** QC, dc = e < lim ? (PT / lim) * e : PT + ((e - lim) / (CMAX - lim)) * (1 - PT);
    const df = (Math.max(Math.abs(eR[i] - eT[i]), Math.abs(pR[i] - pT[i])) * Math.SQRT1_2) ** QF;
    const v = Math.min(1, Math.max(0, dc ** (1 - Math.min(1, df))));
    map[i] = v; sum += v;
  }
  return { mean: sum / N, map };
}

// ---- PNG output ----
const CRC = Int32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n; });
const crc32 = (buf) => { let c = -1; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
// 8-bit RGBA, non-interlaced, filter 0; rgba is w*h*4 bytes (Buffer / Uint8Array / array)
export function writePng(file, w, h, rgba) {
  if (rgba.length !== w * h * 4) throw new Error(`writePng: ${rgba.length} bytes for ${w}x${h}`);
  const chunk = (type, d) => {
    const b = Buffer.alloc(12 + d.length);
    b.writeUInt32BE(d.length, 0); b.write(type, 4, 'ascii'); Buffer.from(d.buffer, d.byteOffset, d.length).copy(b, 8);
    b.writeUInt32BE(crc32(b.subarray(4, 8 + d.length)), 8 + d.length);
    return b;
  };
  const hdr = Buffer.alloc(13); hdr.writeUInt32BE(w, 0); hdr.writeUInt32BE(h, 4); hdr[8] = 8; hdr[9] = 6;
  const src = Buffer.from(rgba), raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) src.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', hdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}
// magma colour map, piecewise linear through 9 samples of the original: t in [0,1] -> [r, g, b] bytes
const MAGMA = [[0, 0, 4], [28, 16, 68], [79, 18, 123], [129, 37, 129], [181, 54, 122], [229, 80, 100], [251, 135, 97], [254, 194, 135], [252, 253, 191]];
export function magma(t) {
  const x = Math.min(1, Math.max(0, t)) * 8, i = Math.min(7, Math.floor(x)), f = x - i;
  return MAGMA[i].map((v, c) => Math.round(v + (MAGMA[i + 1][c] - v) * f));
}

// ---- CLI ----
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2), valued = new Set(['--flip-map', '--ppd']);
  const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const files = argv.filter((a, i) => !a.startsWith('--') && !valued.has(argv[i - 1]));
  if (files.length < 2) { console.error('usage: metrics.mjs <ref.png> <test.png> [more test pngs...] [--json] [--flip-map out.png] [--ppd 67]'); process.exit(2); }
  const [refF, ...tests] = files, ref = readPng(refF), mapF = opt('--flip-map'), ppd = +opt('--ppd', 67);
  const pad = Math.max(...tests.map((t) => path.basename(t).length));
  for (const t of tests) {
    let img, f;
    try { img = readPng(t); f = flip(ref, img, { ppd }); } catch (e) { console.error(`${path.basename(t)}  ${e.message}`); process.exitCode = 1; continue; }
    const s = ssim(ref, img), p = psnr(ref, img);
    if (argv.includes('--json')) console.log(JSON.stringify({ ref: refF, test: t, flip: +f.mean.toFixed(6), ssim: +s.toFixed(6), psnr: isFinite(p) ? +p.toFixed(4) : null }));
    else console.log(`${path.basename(t).padEnd(pad)}  FLIP ${f.mean.toFixed(4)}  SSIM ${s.toFixed(4)}  PSNR ${isFinite(p) ? p.toFixed(2) : 'inf'} dB`);
    if (mapF) {
      const rgba = Buffer.alloc(f.map.length * 4, 255);
      for (let i = 0; i < f.map.length; i++) { const c = magma(f.map[i]); rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; }
      const e = path.extname(mapF);
      writePng(tests.length > 1 ? mapF.slice(0, mapF.length - e.length) + '-' + path.basename(t, path.extname(t)) + (e || '.png') : mapF, ref.w, ref.h, rgba);
    }
  }
}
