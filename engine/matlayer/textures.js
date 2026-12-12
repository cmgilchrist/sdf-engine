// engine/matlayer: texture loading (browser). PBR sets (assets/<slug>/{color,normal,arm,height}.jpg) are decoded and
// packed into two mip-mapped, anisotropically filtered 2D texture ARRAYS (one layer per set), decal images into a third:
//   mlTexA  sRGB8_ALPHA8  rgb = base colour, a = height             (sRGB decode and mip filtering in linear light on the GPU)
//   mlTexB  RGBA8         rg = normal xy, b = roughness, a = AO
//   mlTexD  sRGB8_ALPHA8  decal colour + coverage, clamped
// Arrays (not atlases): every layer tiles with hardware REPEAT and has its own mip chain, so there is no bleeding.
// Rows are flipped on upload (row 0 = bottom), so v runs up and OpenGL-convention normal maps keep their handedness.
import { SETS } from './assets/sets.js';

const ASSETS_URL = new URL('./assets/', import.meta.url);

async function loadImageData(url, size) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`matlayer: ${url} -> HTTP ${r.status}`);
  // re-wrap as image/jpeg: some static servers send .jpg as application/octet-stream
  const blob = new Blob([await r.arrayBuffer()], { type: /\.png$/i.test(String(url)) ? 'image/png' : 'image/jpeg' });
  const bmp = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(size, size) : Object.assign(document.createElement('canvas'), { width: size, height: size });
  const g = cv.getContext('2d', { willReadFrequently: true });
  g.drawImage(bmp, 0, 0, size, size);
  bmp.close?.();
  return g.getImageData(0, 0, size, size).data;
}

function arrayTexture(THREE, data, size, depth, { srgb, repeat, anisotropy }) {
  const t = new THREE.DataArrayTexture(data, size, size, depth);
  t.format = THREE.RGBAFormat; t.type = THREE.UnsignedByteType;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true; t.anisotropy = anisotropy; t.unpackAlignment = 1; t.flipY = false;
  t.needsUpdate = true;
  return t;
}

// Load and pack the given sets (slugs, in array-layer order). size: texel size of each layer (1024 = as shipped; lower
// values downscale on load, e.g. 512 for weak GPUs). Returns { texA, texB, sets, size, dispose() }.
export async function loadTextureSets(THREE, slugs, { baseUrl = ASSETS_URL, size = 1024, anisotropy = 8 } = {}) {
  const n = slugs.length, px = size * size * 4;
  const A = new Uint8Array(Math.max(n, 1) * px), B = new Uint8Array(Math.max(n, 1) * px);
  await Promise.all(slugs.map(async (slug, layer) => {
    if (!SETS[slug]) throw new Error(`matlayer: unknown texture set "${slug}" (${Object.keys(SETS).join(', ')})`);
    const [color, normal, arm, height] = await Promise.all(['color', 'normal', 'arm', 'height'].map((m) => loadImageData(new URL(`${slug}/${m}.jpg`, baseUrl), size)));
    for (let y = 0; y < size; y++) {
      const src = (size - 1 - y) * size * 4, dst = layer * px + y * size * 4;
      for (let x = 0; x < size * 4; x += 4) {
        A[dst + x] = color[src + x]; A[dst + x + 1] = color[src + x + 1]; A[dst + x + 2] = color[src + x + 2]; A[dst + x + 3] = height[src + x];
        B[dst + x] = normal[src + x]; B[dst + x + 1] = normal[src + x + 1]; B[dst + x + 2] = arm[src + x + 1]; B[dst + x + 3] = arm[src + x];
      }
    }
  }));
  const texA = arrayTexture(THREE, A, size, Math.max(n, 1), { srgb: true, repeat: true, anisotropy });
  const texB = arrayTexture(THREE, B, size, Math.max(n, 1), { srgb: false, repeat: true, anisotropy });
  return { texA, texB, sets: slugs.slice(), size, dispose() { texA.dispose(); texB.dispose(); } };
}

// Pack decal images ({ data: Uint8Array(S * S * 4) } each, same S) into one clamped array texture.
export function decalArrayTexture(THREE, images, { anisotropy = 8 } = {}) {
  const S = images[0]?.S ?? Math.round(Math.sqrt((images[0]?.data.length ?? 4) / 4));
  const data = new Uint8Array(Math.max(images.length, 1) * S * S * 4);
  images.forEach((im, i) => {
    if (im.data.length !== S * S * 4) throw new Error('matlayer: decal images must all have the same size');
    data.set(im.data, i * S * S * 4);
  });
  return arrayTexture(THREE, data, S, Math.max(images.length, 1), { srgb: true, repeat: false, anisotropy });
}
