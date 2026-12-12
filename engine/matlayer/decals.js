// engine/matlayer: procedural decal images, generated in-repo (no third-party artwork). A tiny 2D signed-distance
// painter rasterises shapes and a stroke font into RGBA8 with analytic anti-aliasing; plain JS (runs in node and in the
// browser). Images are square (S x S) and stretched over the decal box, so each design takes the box aspect (w / h) and
// draws in coordinates x in [-aspect / 2, aspect / 2], y in [-0.5, 0.5] (y up; row 0 of the image is the bottom).
//   createPainter(S, aspect)  -> { fill(sdf, '#rrggbb', alpha), shapes..., text(...), toUint8() }
//   DECAL_DESIGNS             -> { warning, emblem, scale, stencil, plate }: (S) => { data: Uint8Array, aspect }
//   makeDecalImage(name | fn, S)

const GLYPHS = {
  A: '0,0 0,4 1,6 3,6 4,4 4,0;0,3 4,3', B: '0,0 0,6 3,6 4,5 4,4 3,3 0,3;3,3 4,2 4,1 3,0 0,0', C: '4,5 3,6 1,6 0,4 0,2 1,0 3,0 4,1',
  D: '0,0 0,6 2,6 4,4 4,2 2,0 0,0', E: '4,6 0,6 0,0 4,0;0,3 3,3', F: '4,6 0,6 0,0;0,3 3,3', G: '4,4 3,6 1,6 0,4 0,2 1,0 3,0 4,2 4,3 2,3',
  H: '0,0 0,6;4,0 4,6;0,3 4,3', I: '1,6 3,6;2,6 2,0;1,0 3,0', J: '4,6 4,1 3,0 1,0 0,1', K: '0,0 0,6;4,6 1,3 0,3;1,3 4,0',
  L: '0,6 0,0 4,0', M: '0,0 0,6 2,3 4,6 4,0', N: '0,0 0,6 4,0 4,6', O: '1,0 0,2 0,4 1,6 3,6 4,4 4,2 3,0 1,0',
  P: '0,0 0,6 3,6 4,5 4,4 3,3 0,3', Q: '1,0 0,2 0,4 1,6 3,6 4,4 4,2 3,0 1,0;2,2 4,0', R: '0,0 0,6 3,6 4,5 4,4 3,3 0,3;2,3 4,0',
  S: '4,5 3,6 1,6 0,5 0,4 1,3 3,3 4,2 4,1 3,0 1,0 0,1', T: '0,6 4,6;2,6 2,0', U: '0,6 0,2 1,0 3,0 4,2 4,6', V: '0,6 2,0 4,6',
  W: '0,6 1,0 2,3 3,0 4,6', X: '0,0 4,6;0,6 4,0', Y: '0,6 2,3 4,6;2,3 2,0', Z: '0,6 4,6 0,0 4,0', ' ': '',
  0: '1,0 0,1 0,5 1,6 3,6 4,5 4,1 3,0 1,0', 1: '1,5 2,6 2,0;1,0 3,0', 2: '0,5 1,6 3,6 4,5 4,4 0,0 4,0',
  3: '0,5 1,6 3,6 4,5 4,4 3,3 1,3;3,3 4,2 4,1 3,0 1,0 0,1', 4: '3,0 3,6 0,2 4,2', 5: '4,6 0,6 0,3 3,3 4,2 4,1 3,0 1,0 0,1',
  6: '4,5 3,6 1,6 0,5 0,1 1,0 3,0 4,1 4,2 3,3 0,3', 7: '0,6 4,6 1,0', 8: '1,3 0,4 0,5 1,6 3,6 4,5 4,4 3,3 1,3 0,2 0,1 1,0 3,0 4,1 4,2 3,3',
  9: '0,1 1,0 3,0 4,1 4,5 3,6 1,6 0,5 0,4 1,3 4,3', '-': '1,3 3,3', '.': '2,0 2,0', '!': '2,6 2,2;2,0 2,0', '/': '0,0 4,6', ':': '2,4 2,4;2,1 2,1',
};
const GLYPH_SEGS = Object.fromEntries(Object.entries(GLYPHS).map(([ch, s]) => {
  const segs = [];
  for (const line of s.split(';').filter(Boolean)) {
    const pts = line.trim().split(/\s+/).map((t) => t.split(',').map(Number));
    if (pts.length === 1) pts.push(pts[0]);
    for (let i = 0; i + 1 < pts.length; i++) segs.push([pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]]);
  }
  return [ch, segs];
}));

// ---- 2D signed distances (x, y) -> metres-like units of the painter frame
export const sd = {
  box: (cx, cy, hx, hy, r = 0) => (x, y) => { const dx = Math.abs(x - cx) - hx + r, dy = Math.abs(y - cy) - hy + r; return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r; },
  circle: (cx, cy, r) => (x, y) => Math.hypot(x - cx, y - cy) - r,
  segment: (ax, ay, bx, by, w) => (x, y) => {
    const px = x - ax, py = y - ay, vx = bx - ax, vy = by - ay, l2 = vx * vx + vy * vy;
    const h = l2 > 0 ? Math.min(1, Math.max(0, (px * vx + py * vy) / l2)) : 0;
    return Math.hypot(px - vx * h, py - vy * h) - w;
  },
  // convex polygon (counter-clockwise points): max of the edge half-planes (exact inside and along edges)
  convex: (pts) => (x, y) => {
    let d = -1e9;
    for (let i = 0; i < pts.length; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[(i + 1) % pts.length];
      const ex = bx - ax, ey = by - ay, l = Math.hypot(ex, ey);
      d = Math.max(d, ((x - ax) * ey - (y - ay) * ex) / l);
    }
    return d;
  },
  ngon: (cx, cy, r, n, rot = 0) => sd.convex(Array.from({ length: n }, (_, i) => [cx + r * Math.cos(rot + (i * 2 * Math.PI) / n), cy + r * Math.sin(rot + (i * 2 * Math.PI) / n)])),
  union: (...f) => (x, y) => { let d = 1e9; for (const g of f) d = Math.min(d, g(x, y)); return d; },
  subtract: (a, b) => (x, y) => Math.max(a(x, y), -b(x, y)),
  intersect: (a, b) => (x, y) => Math.max(a(x, y), b(x, y)),
  ring: (f, w) => (x, y) => Math.abs(f(x, y)) - w,
  // stroke-font text: cap height h, centred on (cx, cy) (align 0) or left / right aligned (-1 / 1); weight = stroke half width
  text(str, cx, cy, h, weight = h * 0.07, align = 0) {
    const u = h / 6, adv = 6 * u, s = String(str).toUpperCase(), w = s.length * adv - 2 * u;
    const x0 = align === 0 ? cx - w / 2 : align < 0 ? cx : cx - w, y0 = cy - h / 2, segs = [];
    [...s].forEach((ch, i) => { for (const g of GLYPH_SEGS[ch] || []) segs.push([x0 + i * adv + g[0] * u, y0 + g[1] * u, x0 + i * adv + g[2] * u, y0 + g[3] * u]); });
    const bx0 = x0 - weight, bx1 = x0 + w + weight, by0 = y0 - weight, by1 = y0 + h + weight;
    return (x, y) => {
      // bounding-box early out keeps the painter fast: outside the text box the box distance is a valid lower bound
      const ox = Math.max(bx0 - x, x - bx1, 0), oy = Math.max(by0 - y, y - by1, 0);
      if (ox > 0.02 || oy > 0.02) return Math.hypot(ox, oy);
      let d = 1e9;
      for (const g of segs) {
        const px = x - g[0], py = y - g[1], vx = g[2] - g[0], vy = g[3] - g[1], l2 = vx * vx + vy * vy;
        const t = l2 > 0 ? Math.min(1, Math.max(0, (px * vx + py * vy) / l2)) : 0;
        d = Math.min(d, Math.hypot(px - vx * t, py - vy * t));
      }
      return d - weight;
    };
  },
};

const hexRgb = (s) => { const m = /^#?([0-9a-f]{6})$/i.exec(s); if (!m) throw new Error(`decals: bad colour "${s}"`); return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)); };

export function createPainter(S = 512, aspect = 1) {
  const px = new Float32Array(S * S * 4);   // straight alpha, sRGB-encoded 0..255 colour
  const painter = {
    S, aspect,
    // composite `color` over the image where sdf < 0 (anti-aliased over one pixel); alpha scales the coverage
    fill(sdf, color, alpha = 1) {
      const [r, g, b] = hexRgb(color), pxH = 1 / S, pxW = aspect / S, aa = Math.min(pxH, pxW);
      for (let j = 0; j < S; j++) {
        const y = (j + 0.5) / S - 0.5;
        for (let i = 0; i < S; i++) {
          const d = sdf(((i + 0.5) / S - 0.5) * aspect, y);
          const a = Math.min(1, Math.max(0, 0.5 - d / aa)) * alpha;
          if (a <= 0) continue;
          const o = (j * S + i) * 4, da = px[o + 3] / 255, oa = a + da * (1 - a);
          px[o] = (r * a + px[o] * da * (1 - a)) / oa; px[o + 1] = (g * a + px[o + 1] * da * (1 - a)) / oa; px[o + 2] = (b * a + px[o + 2] * da * (1 - a)) / oa;
          px[o + 3] = oa * 255;
        }
      }
      return painter;
    },
    // cut a hole (alpha -> 0) where sdf < 0
    erase(sdf) {
      const aa = Math.min(1, aspect) / S;
      for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) {
        const d = sdf(((i + 0.5) / S - 0.5) * aspect, (j + 0.5) / S - 0.5);
        px[(j * S + i) * 4 + 3] *= 1 - Math.min(1, Math.max(0, 0.5 - d / aa));
      }
      return painter;
    },
    // RGBA8. Fully transparent texels take the colour of `matte` (default: the mean opaque colour) so mip levels and
    // bilinear taps at the decal's edge do not pull in black.
    toUint8(matte = null) {
      let mr = 0, mg = 0, mb = 0, mw = 0;
      for (let o = 0; o < px.length; o += 4) { const a = px[o + 3]; mr += px[o] * a; mg += px[o + 1] * a; mb += px[o + 2] * a; mw += a; }
      const m = matte ? hexRgb(matte) : mw > 0 ? [mr / mw, mg / mw, mb / mw] : [0, 0, 0];
      const out = new Uint8Array(px.length);
      for (let o = 0; o < px.length; o += 4) {
        const a = px[o + 3] / 255;
        out[o] = Math.round(a > 0.004 ? px[o] : m[0]);
        out[o + 1] = Math.round(a > 0.004 ? px[o + 1] : m[1]); out[o + 2] = Math.round(a > 0.004 ? px[o + 2] : m[2]);
        out[o + 3] = Math.round(px[o + 3]);
      }
      return out;
    },
  };
  return painter;
}

// ---------------------------------------------------------------- designs (generic, invented for this repo)
// stencil layout (painter units, half width 1.5): lettering inside |x| <= textHalf (stroke included), chevrons outside it
export const STENCIL = Object.freeze({ textHalf: 1.06, chevron: Object.freeze({ tip: 1.38, back: 1.24, rise: 0.15, weight: 0.023 }) });
export const DECAL_DESIGNS = {
  // warning label, aspect 2: yellow plate, black border, warning triangle, two text lines, hazard stripes
  warning(S = 512) {
    const a = 2, p = createPainter(S, a);
    const plate = sd.box(0, 0, 0.97, 0.47, 0.06);
    p.fill(plate, '#101010').fill(sd.box(0, 0, 0.945, 0.445, 0.045), '#f0c000');
    const tri = sd.convex([[-0.86, -0.12], [-0.42, -0.12], [-0.64, 0.32]]);
    p.fill(tri, '#101010').fill(sd.convex([[-0.79, -0.085], [-0.49, -0.085], [-0.64, 0.24]]), '#f0c000');
    p.fill(sd.text('!', -0.64, 0.045, 0.2, 0.024), '#101010');
    p.fill(sd.text('CAUTION', 0.26, 0.2, 0.2, 0.021), '#101010');
    p.fill(sd.text('MOVING PARTS', 0.26, -0.02, 0.095, 0.0105), '#101010');
    // hazard stripes along the bottom, clipped to the plate interior
    const band = sd.box(0, -0.325, 0.9, 0.075, 0.01);
    p.fill(sd.intersect(band, (x, y) => (Math.abs((((x + y) / 0.16) % 1 + 1) % 1 - 0.5) - 0.25) * 0.16 * Math.SQRT1_2), '#101010');
    return { data: p.toUint8(), aspect: a, S };
  },
  // emblem, aspect 1: ring + hexagon + monogram (alpha cut-out, white paint)
  emblem(S = 512) {
    const p = createPainter(S, 1);
    p.fill(sd.ring(sd.circle(0, 0, 0.43), 0.028), '#f4f4f0');
    p.fill(sd.ring(sd.ngon(0, 0, 0.36, 6, Math.PI / 6), 0.016), '#f4f4f0');
    p.fill(sd.text('SDF', 0, 0.02, 0.17, 0.02), '#f4f4f0');
    p.fill(sd.box(0, -0.13, 0.15, 0.012, 0.01), '#e04a1c');
    return { data: p.toUint8(), aspect: 1, S };
  },
  // scale markings, aspect 4: a ruler 0..10 with minor ticks (white paint on transparent)
  scale(S = 512) {
    const a = 4, p = createPainter(S, a), x0 = -1.8, x1 = 1.8;
    p.fill(sd.box(0, -0.3, 1.82, 0.012), '#f2f2ee');
    for (let i = 0; i <= 50; i++) {
      const x = x0 + ((x1 - x0) * i) / 50, major = i % 5 === 0, h = major ? (i % 10 === 0 ? 0.2 : 0.14) : 0.075;
      p.fill(sd.box(x, -0.3 + h, major ? 0.011 : 0.007, h), '#f2f2ee');
      if (i % 10 === 0) p.fill(sd.text(String(i / 5), x, 0.3, 0.2, 0.019), '#f2f2ee');
    }
    return { data: p.toUint8(), aspect: a, S };
  },
  // paint stencil, aspect 3: text between two chevrons. The cap height shrinks for long texts so the lettering always
  // ends clear of the chevrons (a text of n glyphs is (6 n - 2) / 6 cap heights wide).
  stencil(S = 512, text = 'LIFT HERE') {
    const a = 3, p = createPainter(S, a), n = Math.max(1, String(text).length);
    const h = Math.min(0.3, (2 * STENCIL.textHalf * 6) / (6 * n - 2)), wt = 0.07 * h;
    p.fill(sd.text(text, 0, 0, h, wt), '#f2f2ee');
    const { tip, back, rise, weight } = STENCIL.chevron;
    for (const s of [-1, 1]) p.fill(sd.union(sd.segment(s * tip, 0.0, s * back, rise, weight), sd.segment(s * tip, 0.0, s * back, -rise, weight)), '#f2f2ee');
    return { data: p.toUint8(), aspect: a, S };
  },
  // data plate, aspect 1.6: dark anodised plate with engraved lines and four rivets
  plate(S = 512) {
    const a = 1.6, p = createPainter(S, a);
    p.fill(sd.box(0, 0, 0.78, 0.48, 0.05), '#23262b').fill(sd.ring(sd.box(0, 0, 0.72, 0.42, 0.03), 0.006), '#b9bcc0');
    p.fill(sd.text('TYPE  SDF-01', 0, 0.23, 0.11, 0.011), '#d8dadd');
    p.fill(sd.text('SERIAL 000042', 0, 0.03, 0.1, 0.01), '#d8dadd');
    p.fill(sd.text('MAX 1200 KG', 0, -0.17, 0.1, 0.01), '#d8dadd');
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) p.fill(sd.circle(sx * 0.66, sy * 0.36, 0.028), '#8d9095').fill(sd.circle(sx * 0.66, sy * 0.36, 0.012), '#3a3d42');
    return { data: p.toUint8(), aspect: a, S };
  },
};

export function makeDecalImage(design, S = 512) {
  const fn = typeof design === 'function' ? design : DECAL_DESIGNS[design];
  if (!fn) throw new Error(`matlayer: unknown decal design "${design}" (${Object.keys(DECAL_DESIGNS).join(', ')})`);
  const img = fn(S);
  if (!(img?.data instanceof Uint8Array) || img.data.length !== S * S * 4) throw new Error('matlayer: a decal design must return { data: Uint8Array(S * S * 4), aspect }');
  return img;
}
