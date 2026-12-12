// 3D Gaussian Splat files.
//   .ply  — the INRIA 3DGS binary (or ascii) ply: xyz, optional normals, f_dc, optional f_rest,
//           opacity logit, log scale, quaternion rot_0..3 = w x y z. Property order follows the header.
//   .splat — 32 bytes per gaussian (the antimatter15 layout): float32 xyz, float32 linear scale,
//           uint8 rgba (rgb = 0.5 + SH_C0 * f_dc, a = sigmoid opacity), uint8 quaternion wxyz
//           packed as round(q * 128 + 128).
// Higher SH bands survive a ply load and are dropped by a .splat write: the 32-byte record has no room.
import { shDegreeFromRest, shCoeffsFor, shDcColor, SH_C0 } from './sh.js';

const TYPE_SIZE = {
  char: 1, uchar: 1, int8: 1, uint8: 1,
  short: 2, ushort: 2, int16: 2, uint16: 2,
  int: 4, uint: 4, int32: 4, uint32: 4, float: 4, float32: 4,
  double: 8, float64: 8,
};

function sigmoid(x) {
  if (x >= 0) { const z = Math.exp(-x); return 1 / (1 + z); }
  const z = Math.exp(x); return z / (1 + z);
}

function findHeaderEnd(bytes) {
  const needle = [101, 110, 100, 95, 104, 101, 97, 100, 101, 114]; // end_header
  outer: for (let i = 0; i + needle.length < bytes.length && i < 1_000_000; i++) {
    for (let k = 0; k < needle.length; k++) if (bytes[i + k] !== needle[k]) continue outer;
    let e = i + needle.length;
    if (bytes[e] === 13) e++;
    if (bytes[e] === 10) e++;
    return e;
  }
  throw new Error('ply: missing end_header');
}

function emptyCloud(n, shDegree) {
  const K = shCoeffsFor(shDegree);
  return {
    count: n,
    pos: new Float32Array(n * 3),
    scale: new Float32Array(n * 3),
    rot: new Float32Array(n * 4),
    opacity: new Float32Array(n),
    rgb: new Float32Array(n * 3),
    sh: shDegree > 0 ? new Float32Array(n * K * 3) : null,
    shDegree,
    shCoeffs: K,
    source: 'ply',
  };
}

function readProp(view, offset, type, little) {
  switch (type) {
    case 'char': case 'int8': return view.getInt8(offset);
    case 'uchar': case 'uint8': return view.getUint8(offset);
    case 'short': case 'int16': return view.getInt16(offset, little);
    case 'ushort': case 'uint16': return view.getUint16(offset, little);
    case 'int': case 'int32': return view.getInt32(offset, little);
    case 'uint': case 'uint32': return view.getUint32(offset, little);
    case 'double': case 'float64': return view.getFloat64(offset, little);
    default: return view.getFloat32(offset, little);
  }
}

function normalizeQuat(rot, o) {
  const x = rot[o], y = rot[o + 1], z = rot[o + 2], w = rot[o + 3];
  const l = Math.hypot(x, y, z, w);
  if (!(l > 1e-8)) { rot[o] = 0; rot[o + 1] = 0; rot[o + 2] = 0; rot[o + 3] = 1; return; }
  rot[o] = x / l; rot[o + 1] = y / l; rot[o + 2] = z / l; rot[o + 3] = w / l;
}

function finishRow(cloud, i, row, index) {
  const g = (name, d = 0) => (index[name] == null ? d : row[index[name]]);
  const o3 = i * 3, o4 = i * 4;
  cloud.pos[o3] = g('x'); cloud.pos[o3 + 1] = g('y'); cloud.pos[o3 + 2] = g('z');
  const hasDc = index.f_dc_0 != null;
  if (hasDc) {
    const ls0 = g('scale_0'), ls1 = g('scale_1', ls0), ls2 = g('scale_2', ls0);
    cloud.scale[o3] = Math.exp(Math.min(8, Math.max(-20, ls0)));
    cloud.scale[o3 + 1] = Math.exp(Math.min(8, Math.max(-20, ls1)));
    cloud.scale[o3 + 2] = Math.exp(Math.min(8, Math.max(-20, ls2)));
    cloud.opacity[i] = sigmoid(Math.min(20, Math.max(-20, g('opacity'))));
    // file is w x y z; we store x y z w
    cloud.rot[o4] = g('rot_1'); cloud.rot[o4 + 1] = g('rot_2'); cloud.rot[o4 + 2] = g('rot_3'); cloud.rot[o4 + 3] = g('rot_0', 1);
    const dc = [g('f_dc_0'), g('f_dc_1'), g('f_dc_2')];
    const col = shDcColor(dc);
    cloud.rgb[o3] = col[0]; cloud.rgb[o3 + 1] = col[1]; cloud.rgb[o3 + 2] = col[2];
    if (cloud.sh) {
      const K = cloud.shCoeffs;
      const s = i * K * 3;
      cloud.sh[s] = dc[0]; cloud.sh[s + 1] = dc[1]; cloud.sh[s + 2] = dc[2];
    }
  } else {
    cloud.scale[o3] = Math.abs(g('scale_0', g('sx', 0.01))) || 0.01;
    cloud.scale[o3 + 1] = Math.abs(g('scale_1', g('sy', cloud.scale[o3])));
    cloud.scale[o3 + 2] = Math.abs(g('scale_2', g('sz', cloud.scale[o3])));
    const a = index.opacity != null ? g('opacity') : (index.alpha != null ? g('alpha') / 255 : 1);
    cloud.opacity[i] = a > 1 ? a / 255 : Math.min(1, Math.max(0, a));
    cloud.rot[o4] = g('rot_1'); cloud.rot[o4 + 1] = g('rot_2'); cloud.rot[o4 + 2] = g('rot_3'); cloud.rot[o4 + 3] = g('rot_0', 1);
    const r = index.red != null ? g('red') / 255 : 0.7;
    const gv = index.green != null ? g('green') / 255 : 0.7;
    const b = index.blue != null ? g('blue') / 255 : 0.7;
    cloud.rgb[o3] = r; cloud.rgb[o3 + 1] = gv; cloud.rgb[o3 + 2] = b;
  }
  normalizeQuat(cloud.rot, o4);
}

function headerProps(text) {
  const lines = text.split(/\r?\n/);
  let format = 'ascii';
  let count = 0;
  let inVertex = false;
  const props = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith('comment') || t.startsWith('obj_info')) continue;
    if (t.startsWith('format ')) format = t.split(/\s+/)[1];
    else if (t.startsWith('element ')) {
      const p = t.split(/\s+/);
      inVertex = p[1] === 'vertex';
      if (inVertex) count = Math.max(0, (+p[2]) | 0);
    } else if (inVertex && t.startsWith('property ')) {
      const p = t.split(/\s+/);
      if (p[1] === 'list') throw new Error('ply: list properties on vertex are not supported');
      const type = p[1], name = p[2];
      if (!TYPE_SIZE[type] && type !== 'float') throw new Error(`ply: unsupported property type ${type}`);
      props.push({ name, type, size: TYPE_SIZE[type] || 4 });
    }
  }
  if (!count || !props.length) throw new Error('ply: no vertex data');
  return { format, count, props };
}

export function parsePly(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const end = findHeaderEnd(bytes);
  const text = new TextDecoder().decode(bytes.subarray(0, end));
  const { format, count, props } = headerProps(text);
  const restNames = props.map((p) => p.name).filter((n) => n.startsWith('f_rest_'))
    .sort((a, b) => (+a.slice(7)) - (+b.slice(7)));
  const degree = shDegreeFromRest(restNames.length);
  const cloud = emptyCloud(count, degree);
  const index = Object.fromEntries(props.map((p, i) => [p.name, i]));
  const little = !format.includes('big');
  if (format.startsWith('binary')) {
    const stride = props.reduce((s, p) => s + p.size, 0);
    const view = new DataView(bytes.buffer, bytes.byteOffset + end, bytes.byteLength - end);
    const row = new Float64Array(props.length);
    for (let i = 0; i < count; i++) {
      let o = i * stride;
      for (let k = 0; k < props.length; k++) {
        row[k] = readProp(view, o, props[k].type, little);
        o += props[k].size;
      }
      finishRow(cloud, i, row, index);
      if (degree > 0) writeRest(cloud, i, row, index, restNames, degree);
    }
  } else {
    const body = new TextDecoder().decode(bytes.subarray(end)).trim().split(/\s+/);
    const row = new Float64Array(props.length);
    for (let i = 0; i < count; i++) {
      for (let k = 0; k < props.length; k++) row[k] = +body[i * props.length + k] || 0;
      finishRow(cloud, i, row, index);
      if (degree > 0) writeRest(cloud, i, row, index, restNames, degree);
    }
  }
  return cloud;
}

// f_rest is channel-major: all R coefficients, then G, then B (INRIA ply).
function writeRest(cloud, i, row, index, restNames, degree) {
  const nRest = restNames.length / 3;
  const K = cloud.shCoeffs;
  const s = i * K * 3;
  for (let c = 0; c < nRest; c++) {
    for (let ch = 0; ch < 3; ch++) {
      const name = restNames[ch * nRest + c];
      cloud.sh[s + (c + 1) * 3 + ch] = index[name] == null ? 0 : row[index[name]];
    }
  }
}

export function parseSplat(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength % 32 !== 0) throw new Error('splat: byte length is not a multiple of 32');
  const n = bytes.byteLength / 32;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cloud = emptyCloud(n, 0);
  cloud.source = 'splat';
  for (let i = 0; i < n; i++) {
    const o = i * 32, o3 = i * 3, o4 = i * 4;
    cloud.pos[o3] = view.getFloat32(o, true);
    cloud.pos[o3 + 1] = view.getFloat32(o + 4, true);
    cloud.pos[o3 + 2] = view.getFloat32(o + 8, true);
    cloud.scale[o3] = view.getFloat32(o + 12, true);
    cloud.scale[o3 + 1] = view.getFloat32(o + 16, true);
    cloud.scale[o3 + 2] = view.getFloat32(o + 20, true);
    cloud.rgb[o3] = view.getUint8(o + 24) / 255;
    cloud.rgb[o3 + 1] = view.getUint8(o + 25) / 255;
    cloud.rgb[o3 + 2] = view.getUint8(o + 26) / 255;
    cloud.opacity[i] = view.getUint8(o + 27) / 255;
    const w = (view.getUint8(o + 28) - 128) / 128;
    const x = (view.getUint8(o + 29) - 128) / 128;
    const y = (view.getUint8(o + 30) - 128) / 128;
    const z = (view.getUint8(o + 31) - 128) / 128;
    cloud.rot[o4] = x; cloud.rot[o4 + 1] = y; cloud.rot[o4 + 2] = z; cloud.rot[o4 + 3] = w;
    normalizeQuat(cloud.rot, o4);
  }
  return cloud;
}

export function parseGaussian(buffer, name = '') {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const head = new TextDecoder().decode(bytes.subarray(0, Math.min(64, bytes.byteLength))).trimStart();
  if (head.startsWith('ply') || /\.ply$/i.test(name)) return parsePly(bytes);
  return parseSplat(bytes);
}

export async function loadGaussian(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`could not load splat file (${res.status})`);
  const buf = await res.arrayBuffer();
  const name = String(url).split('?')[0].split('/').pop();
  return parseGaussian(buf, name);
}

function packByte(q) {
  return Math.max(0, Math.min(255, Math.round(q * 128 + 128)));
}

export function writeSplat(cloud) {
  const n = cloud.count | 0;
  const buf = new ArrayBuffer(n * 32);
  const view = new DataView(buf);
  for (let i = 0; i < n; i++) {
    const o = i * 32, o3 = i * 3, o4 = i * 4;
    view.setFloat32(o, cloud.pos[o3], true);
    view.setFloat32(o + 4, cloud.pos[o3 + 1], true);
    view.setFloat32(o + 8, cloud.pos[o3 + 2], true);
    view.setFloat32(o + 12, cloud.scale[o3], true);
    view.setFloat32(o + 16, cloud.scale[o3 + 1], true);
    view.setFloat32(o + 20, cloud.scale[o3 + 2], true);
    let r, g, b;
    if (cloud.sh && cloud.shDegree > 0) {
      const s = i * cloud.shCoeffs * 3;
      const col = shDcColor([cloud.sh[s], cloud.sh[s + 1], cloud.sh[s + 2]]);
      r = col[0]; g = col[1]; b = col[2];
    } else if (cloud.rgb) {
      r = cloud.rgb[o3]; g = cloud.rgb[o3 + 1]; b = cloud.rgb[o3 + 2];
    } else {
      r = g = b = 1;
    }
    const byte = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));
    view.setUint8(o + 24, byte(r));
    view.setUint8(o + 25, byte(g));
    view.setUint8(o + 26, byte(b));
    view.setUint8(o + 27, byte(cloud.opacity[i]));
    const x = cloud.rot[o4], y = cloud.rot[o4 + 1], z = cloud.rot[o4 + 2], w = cloud.rot[o4 + 3];
    const l = Math.hypot(x, y, z, w) || 1;
    view.setUint8(o + 28, packByte(w / l));
    view.setUint8(o + 29, packByte(x / l));
    view.setUint8(o + 30, packByte(y / l));
    view.setUint8(o + 31, packByte(z / l));
  }
  return buf;
}

function gather(cloud, idx) {
  const n = idx.length;
  const out = emptyCloud(n, cloud.shDegree | 0);
  out.source = cloud.source;
  if (!cloud.sh) out.sh = null;
  for (let k = 0; k < n; k++) {
    const i = idx[k];
    out.pos.set(cloud.pos.subarray(i * 3, i * 3 + 3), k * 3);
    out.scale.set(cloud.scale.subarray(i * 3, i * 3 + 3), k * 3);
    out.rot.set(cloud.rot.subarray(i * 4, i * 4 + 4), k * 4);
    out.opacity[k] = cloud.opacity[i];
    if (cloud.rgb) out.rgb.set(cloud.rgb.subarray(i * 3, i * 3 + 3), k * 3);
    if (out.sh && cloud.sh) {
      const K = cloud.shCoeffs * 3;
      out.sh.set(cloud.sh.subarray(i * K, i * K + K), k * K);
    }
  }
  return out;
}

// crop AABB, then stride over the survivors, then one splat per voxel (highest opacity), then a hard max.
export function decimate(cloud, { crop = null, stride = 0, voxel = 0, max = 0 } = {}) {
  const n = cloud.count | 0;
  const pos = cloud.pos;
  const idx = [];
  for (let i = 0; i < n; i++) {
    if (crop) {
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
      if (x < crop[0] || y < crop[1] || z < crop[2] || x > crop[3] || y > crop[4] || z > crop[5]) continue;
    }
    idx.push(i);
  }
  const st = stride | 0;
  let list = st > 1 ? idx.filter((_, i) => i % st === 0) : idx;
  if (voxel > 0) {
    const map = new Map();
    const s = voxel;
    for (const i of list) {
      const key = `${Math.floor(pos[i * 3] / s)},${Math.floor(pos[i * 3 + 1] / s)},${Math.floor(pos[i * 3 + 2] / s)}`;
      const prev = map.get(key);
      if (prev == null || cloud.opacity[i] > cloud.opacity[prev]) map.set(key, i);
    }
    list = [...map.values()];
  }
  if (max > 0 && list.length > max) {
    list.sort((a, b) => cloud.opacity[b] - cloud.opacity[a] || a - b);
    list.length = max;
  }
  return gather(cloud, list);
}

// Even fractional stride so a file larger than the preset still covers the capture and keeps exactly
// max splats (an integer stride halves a file that is 3% over). Deterministic.
export function fitCount(cloud, max) {
  if (!max || cloud.count <= max) return cloud;
  const m = Math.max(1, max | 0);
  const idx = new Array(m);
  for (let k = 0; k < m; k++) idx[k] = Math.floor((k * cloud.count) / m);
  return gather(cloud, idx);
}

// Silence an unused import warning if a bundler checks SH_C0 — it is part of the documented format.
export { SH_C0 };
