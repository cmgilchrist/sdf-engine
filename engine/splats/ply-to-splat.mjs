// Convert a 3D Gaussian Splatting .ply (or a .splat) to the 32-byte .splat interchange file.
// Order of operations: crop AABB, stride, voxel (keep the highest opacity), then a hard max by opacity.
//   node engine/splats/ply-to-splat.mjs in.ply out.splat [--crop minx,miny,minz,maxx,maxy,maxz]
//       [--max N] [--stride K] [--voxel S]
import fs from 'fs';
import { parseGaussian, writeSplat, decimate } from './format.js';

const argv = process.argv.slice(2);
const opt = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const k = a.slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : '1';
    opt[k] = v;
  } else pos.push(a);
}
if (opt.help || pos.length < 2) {
  console.log(`usage: node engine/splats/ply-to-splat.mjs in.ply out.splat [--crop minx,miny,minz,maxx,maxy,maxz] [--max N] [--stride K] [--voxel S]`);
  process.exit(pos.length < 2 && !opt.help ? 1 : 0);
}
const [input, output] = pos;
const crop = opt.crop ? opt.crop.split(',').map(Number) : null;
if (crop && (crop.length !== 6 || crop.some((n) => !Number.isFinite(n)))) {
  console.error('--crop needs six comma-separated numbers: minx,miny,minz,maxx,maxy,maxz');
  process.exit(1);
}
const num = (k) => (opt[k] == null ? 0 : Number(opt[k]));
const cloud = parseGaussian(fs.readFileSync(input), input);
const out = decimate(cloud, { crop, stride: num('stride'), voxel: num('voxel'), max: num('max') });
fs.writeFileSync(output, Buffer.from(writeSplat(out)));
console.log(`wrote ${output}  ${out.count} splats (from ${cloud.count})`);
