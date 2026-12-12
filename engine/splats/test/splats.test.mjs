// engine/splats tests (plain node, no deps):  node engine/splats/test/splats.test.mjs   (exit code 1 on failure)
import { parsePly, parseSplat, writeSplat, decimate, fitCount } from '../format.js';
import { packData, packSh, TEX_W } from '../pack.js';
import { projectSplat, splatInFront, rayDistance } from '../project.js';
import { evalSh, shDcColor, shDegreeFromRest, SH_C0, SH_C1 } from '../sh.js';
import { createSorter, bitonicSort } from '../sort.js';
import { syntheticRoom, ROOM } from '../synthetic.js';
import { makeTransform, transformPoint, fitGround } from '../transform.js';

let fails = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) fails++; };
const near = (a, b, eps) => Math.abs(a - b) <= eps;
const sigmoid = (x) => 1 / (1 + Math.exp(-x));

function blank(n, shDegree = 0) {
  const K = (shDegree + 1) * (shDegree + 1);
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
  };
}

const PROPS = [
  'x', 'y', 'z',
  'scale_0', 'scale_1', 'scale_2',
  'rot_0', 'rot_1', 'rot_2', 'rot_3',
  'opacity',
  'f_dc_0', 'f_dc_1', 'f_dc_2',
  ...Array.from({ length: 9 }, (_, i) => `f_rest_${i}`),
];
// One vertex: log-scales, quat wxyz, logit opacity, DC, degree-1 rest (channel-major).
const PLY_VALS = [
  1.5, -2.25, 3.5,
  -1.25, 0.5, -0.75,
  0.5, 0.1, -0.2, 0.3,
  0.8,
  0.25, -0.5, 1.25,
  0.11, 0.12, 0.13,
  -0.21, 0.22, 0.23,
  0.31, -0.32, 0.33,
];

function plyHeader(format) {
  let h = `ply\nformat ${format}\nelement vertex 1\n`;
  for (const name of PROPS) h += `property float ${name}\n`;
  h += 'end_header\n';
  return h;
}

function plyBinary(vals) {
  const head = new TextEncoder().encode(plyHeader('binary_little_endian 1.0'));
  const f32 = Float32Array.from(vals);
  const buf = new ArrayBuffer(head.length + f32.length * 4);
  const out = new Uint8Array(buf);
  out.set(head);
  const view = new DataView(buf);
  for (let i = 0; i < f32.length; i++) view.setFloat32(head.length + i * 4, f32[i], true);
  return { bytes: out, f32 };
}

function plyAscii(vals) {
  const text = plyHeader('ascii 1.0') + vals.join(' ') + '\n';
  return new TextEncoder().encode(text);
}

// 1. binary little-endian PLY roundtrip, plus a tiny ASCII ply
{
  const { bytes, f32 } = plyBinary(PLY_VALS);
  const cloud = parsePly(bytes);
  const expS = [Math.exp(f32[3]), Math.exp(f32[4]), Math.exp(f32[5])];
  ok(cloud.count === 1 && cloud.shDegree === 1 && cloud.shCoeffs === 4, `ply degree-1 count ${cloud.count} shDegree ${cloud.shDegree}`);
  ok(expS.every((e, i) => near(cloud.scale[i], e, 1e-5)), `ply linear scale [${cloud.scale}] ≈ exp(log) [${expS}]`);
  ok(near(cloud.opacity[0], sigmoid(f32[10]), 1e-5), `ply opacity ${cloud.opacity[0]} ≈ sigmoid(${f32[10]})`);
  const qx = f32[7], qy = f32[8], qz = f32[9], qw = f32[6];
  const ql = Math.hypot(qx, qy, qz, qw);
  const qn = [qx / ql, qy / ql, qz / ql, qw / ql];
  ok([0, 1, 2, 3].every((i) => near(cloud.rot[i], qn[i], 1e-5)), `ply quat xyzw [${cloud.rot}] ≈ [${qn}]`);
  // coeff 1 sits just after DC: R = f_rest_0, G = f_rest_3, B = f_rest_6
  ok(cloud.sh && near(cloud.sh[3], f32[14], 1e-6) && near(cloud.sh[4], f32[17], 1e-6) && near(cloud.sh[5], f32[20], 1e-6),
    `ply sh coeff1 [${cloud.sh && cloud.sh[3]}, ${cloud.sh && cloud.sh[4]}, ${cloud.sh && cloud.sh[5]}]`);
  const dc = [f32[11], f32[12], f32[13]];
  const rgb = shDcColor(dc);
  ok([0, 1, 2].every((i) => near(cloud.rgb[i], rgb[i], 1e-5)), `ply rgb [${cloud.rgb}] ≈ 0.5+SH_C0*dc [${rgb}]`);
  let asciiOk = false, asciiErr = '';
  try {
    const a = parsePly(plyAscii(PLY_VALS));
    asciiOk = a.count === 1 && a.shDegree === 1 && Number.isFinite(a.pos[0]) && Number.isFinite(a.opacity[0]);
  } catch (e) { asciiErr = e.message; }
  ok(asciiOk, `ascii ply parses${asciiErr ? ` (${asciiErr})` : ''}`);
}

// 2. writeSplat / parseSplat, 32 bytes per gaussian
{
  const src = blank(1);
  src.pos.set([1.25, -0.5, 4]);
  src.scale.set([0.125, 0.25, 0.5]);
  src.rgb.set([0.2, 0.5, 0.8]);
  src.opacity[0] = 0.6;
  const q = [0.2, -0.4, 0.1, 0.8];
  const ql = Math.hypot(...q);
  const qn = q.map((v) => v / ql);
  src.rot.set(qn);
  const buf = writeSplat(src);
  ok(buf.byteLength === 32 * src.count, `splat bytes ${buf.byteLength} === 32 * ${src.count}`);
  const back = parseSplat(buf);
  ok(back.pos[0] === src.pos[0] && back.pos[1] === src.pos[1] && back.pos[2] === src.pos[2], `splat pos [${back.pos}]`);
  ok(back.scale[0] === src.scale[0] && back.scale[1] === src.scale[1] && back.scale[2] === src.scale[2], `splat scale [${back.scale}]`);
  const cErr = Math.max(...[0, 1, 2].map((i) => Math.abs(back.rgb[i] - src.rgb[i])), Math.abs(back.opacity[0] - src.opacity[0]));
  ok(cErr <= 1 / 255 + 1e-6, `splat rgb/opacity err ${cErr} <= 1/255`);
  const qErr = Math.max(...qn.map((v, i) => Math.abs(back.rot[i] - v)));
  ok(qErr < 1 / 100, `splat quat err ${qErr} (about 1/128) [${back.rot}]`);
}

// 3. decimate: crop, then stride over survivors, then voxel, then max
{
  const c = blank(6);
  const xs = [0, 0.5, 2, 10, 3, 4];
  const ops = [0.5, 0.75, 0.625, 0.75, 0.25, 0.5625];
  for (let i = 0; i < 6; i++) {
    c.pos[i * 3] = xs[i];
    c.scale[i * 3] = c.scale[i * 3 + 1] = c.scale[i * 3 + 2] = 0.05;
    c.rot[i * 4 + 3] = 1;
    c.opacity[i] = ops[i];
  }
  const cropped = decimate(c, { crop: [0, -1, -1, 5, 1, 1], stride: 2 });
  const cx = [...cropped.pos].filter((_, i) => i % 3 === 0);
  // Survivors of the crop are indices 0,1,2,4,5 (x=10 dropped). Stride 2 keeps 0,2,5 → x 0,2,4.
  // Stride-before-crop would have kept original 0,2,4 → x 0,2,3.
  ok(cropped.count === 3 && cx[0] === 0 && cx[1] === 2 && cx[2] === 4, `crop then stride x [${cx}] count ${cropped.count}`);
  const capped = decimate(c, { max: 3 });
  const mx = [...capped.pos].filter((_, i) => i % 3 === 0);
  const mo = [...capped.opacity];
  // opacities desc, tie on 0.75 broken by index: 1 (x 0.5), 3 (x 10), 2 (x 2)
  ok(capped.count === 3 && mx[0] === 0.5 && mx[1] === 10 && mx[2] === 2 && mo[0] === 0.75 && mo[1] === 0.75 && mo[2] === 0.625,
    `max opacity desc x [${mx}] op [${mo}]`);
  const vox = decimate(c, { voxel: 2 });
  const vx = [...vox.pos].filter((_, i) => i % 3 === 0).sort((a, b) => a - b);
  // cells keep the higher opacity: (0, 0.5)→0.5, (2, 3)→2, (4)→4, (10)→10
  ok(vox.count === 4 && vx.length === 4 && vx[0] === 0.5 && vx[1] === 2 && vx[2] === 4 && vx[3] === 10,
    `voxel keeps highest opacity x [${vx}]`);
}

// 4. fitCount strides only when over the cap, else the same object
{
  const c = blank(6);
  for (let i = 0; i < 6; i++) { c.pos[i * 3] = i; c.rot[i * 4 + 3] = 1; c.opacity[i] = 1; }
  ok(fitCount(c, 6) === c && fitCount(c, 100) === c, 'fitCount returns the same cloud when it fits');
  const fitted = fitCount(c, 3);
  const fx = [...fitted.pos].filter((_, i) => i % 3 === 0);
  ok(fitted !== c && fitted.count === 3 && fx[0] === 0 && fx[1] === 2 && fx[2] === 4, `fitCount stride x [${fx}] count ${fitted.count}`);
}

// 5. fitGround percentile 0, y-down frame, scale then translation
{
  const yDown = makeTransform({ frame: 'y-down' });
  const flipped = transformPoint(yDown, [0, 1, 0]);
  ok(near(flipped[0], 0, 1e-6) && near(flipped[1], -1, 1e-6) && near(flipped[2], 0, 1e-6), `y-down (0,1,0) → [${flipped}]`);
  const trs = makeTransform({ scale: [2, 3, 4], translation: [10, 20, 30] });
  const tp = transformPoint(trs, [1, -1, 0.5]);
  ok(near(tp[0], 12, 1e-6) && near(tp[1], 17, 1e-6) && near(tp[2], 32, 1e-6), `scale then translation [${tp}]`);
  const g = blank(3);
  g.pos.set([0, 4, 0,  0, -2, 0,  0, 7, 0]);
  const base = makeTransform({ translation: [2, 5, -1] });
  const targetY = 1;
  const fit = fitGround(g, base, { percentile: 0, targetY });
  const lowest = transformPoint(base, [0, -2, 0]);
  const placed = makeTransform({ translation: fit.translation });
  const onPlane = transformPoint(placed, [0, -2, 0]);
  ok(near(fit.groundY, lowest[1], 1e-6) && near(onPlane[1], targetY, 1e-6) && near(fit.translation[0], 2, 1e-6) && near(fit.translation[2], -1, 1e-6),
    `fitGround percentile 0 groundY ${fit.groundY} → y ${onPlane[1]} (target ${targetY})`);
}

// 6. projectSplat isotropic / anisotropic / behind the near plane
{
  const cam = {
    camPos: [0, 0, 0], camRight: [1, 0, 0], camUp: [0, 1, 0], camBack: [0, 0, 1],
    tanHalfFov: 0.5, aspect: 2, res: [200, 100], sigma: 3, lowPass: 0.3,
    pos: [0, 0, -2], rot: [0, 0, 0, 1],
  };
  const iso = projectSplat({ ...cam, scale: [0.1, 0.1, 0.1] });
  ok(iso.ok === true && iso.z === 2 && iso.cov[1] === 0 && near(iso.cov[0], 25.3, 1e-4) && near(iso.cov[2], 25.3, 1e-4),
    `project iso ok ${iso.ok} z ${iso.z} cov [${iso.cov}]`);
  ok(iso.ok && near(iso.conic[1], 0, 1e-6) && near(iso.conic[0], 1 / iso.cov[0], 1e-6),
    `project conic [${iso.conic}] ≈ diagonal 1/a`);
  const an = projectSplat({ ...cam, scale: [0.2, 0.02, 0.02] });
  ok(an.ok === true && an.cov[0] > an.cov[2], `project aniso cov a ${an.cov[0]} > c ${an.cov[2]}`);
  const nearPlane = projectSplat({ ...cam, pos: [0, 0, -0.05], scale: [0.1, 0.1, 0.1] });
  const behind = projectSplat({ ...cam, pos: [0, 0, 1], scale: [0.1, 0.1, 0.1] });
  ok(nearPlane.ok === false && nearPlane.z <= 0.05 && behind.ok === false && behind.z <= 0.05,
    `project z<=0.05 rejected (z ${nearPlane.z}, ${behind.z})`);
  // Footprint: a clamped splat keeps a gaussian (eigenvalues clamped), and the quad reaches alpha 1/255.
  const big = projectSplat({ ...cam, sigma: 3.33, scale: [2, 0.5, 0.5], maxRadius: 40 });
  const sMax = 40 / 3.33;
  ok(big.ok && near(big.sigmaPx[0], sMax, 1e-9) && near(big.sigmaPx[1], sMax, 1e-9) && big.radius <= 40 + 1e-9 &&
    near(big.cov[0], sMax * sMax, 1e-6) && near(big.conic[0], 1 / (sMax * sMax), 1e-9),
    `project clamps the covariance, not the quad (sigma px [${big.sigmaPx}], radius ${big.radius})`);
  const edge = (r) => r.alpha * Math.exp(-0.5 * r.extent * r.extent);
  const faint = projectSplat({ ...cam, sigma: 3.33, scale: [0.1, 0.1, 0.1], opacity: 0.2 });
  const solid = projectSplat({ ...cam, sigma: 3.33, scale: [0.1, 0.1, 0.1], opacity: 1 });
  ok(near(edge(faint), 1 / 255, 1e-9) && faint.extent < solid.extent && edge(solid) <= 1 / 255 + 1e-4,
    `quad edge alpha ${edge(faint)} / ${edge(solid)} ≈ 1/255 (extent ${faint.extent}, ${solid.extent})`);
  const tilt = projectSplat({ ...cam, scale: [0.3, 0.03, 0.03], rot: [0, 0, Math.sin(0.4), Math.cos(0.4)] });
  const [ux, uy] = tilt.axis, l1 = tilt.sigmaPx[0] ** 2;
  ok(near(tilt.cov[0] * ux + tilt.cov[1] * uy, l1 * ux, 1e-6 * l1) && near(tilt.cov[1] * ux + tilt.cov[2] * uy, l1 * uy, 1e-6 * l1) && Math.abs(ux) > 0.1 && Math.abs(uy) > 0.1,
    `project major axis [${tilt.axis}] is an eigenvector of the covariance`);
  const fadeAt = (z) => projectSplat({ ...cam, pos: [0, 0, -z], scale: [0.01, 0.01, 0.01], near: 0.2, nearFade: 0.6 });
  ok(fadeAt(0.19).ok === false && near(fadeAt(0.4).alpha, 0.5, 1e-9) && fadeAt(0.6).alpha === 1 && fadeAt(0.21).ok === false,
    `near fade: clipped at 0.19, alpha ${fadeAt(0.4).alpha} at 0.4, ${fadeAt(0.6).alpha} at 0.6`);
}

// 7. depth sort front-to-back
{
  const c = blank(3);
  c.pos.set([0, 0, -5,  0, 0, -1,  0, 0, -3]);
  c.scale.fill(0.02);
  const { order, count } = createSorter().sort(c, makeTransform(), {
    pos: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0], back: [0, 0, 1], tan: 1, aspect: 1,
  });
  ok(count === 3 && order[0] === 1 && order[1] === 2 && order[2] === 0, `sort order [${order}] count ${count}`);
}

// 8. bitonic permutation
{
  const idx = bitonicSort([3, 1, 4, 2]);
  ok(idx[0] === 1 && idx[1] === 3 && idx[2] === 0 && idx[3] === 2, `bitonic [${idx}]`);
}

// 9. splat-vs-SDF depth test and ray distance
{
  ok(splatInFront(1, 2) === true, 'splat nearer than the hit');
  ok(splatInFront(2, 1) === false, 'splat farther than the hit');
  ok(splatInFront(1e6, 2.9e4) === true && splatInFront(1e6, 3e4) === true, 'sdf miss keeps the splat');
  const rd = [0, 0.6, -0.8], forward = [0, 0, -1], z = 4;
  const along = z / Math.max(rd[0] * forward[0] + rd[1] * forward[1] + rd[2] * forward[2], 1e-4);
  ok(near(rayDistance(z, rd, forward), along, 1e-9), `rayDistance ${rayDistance(z, rd, forward)} ≈ ${along}`);
  ok(rayDistance(2, [0, 0, 1], [0, 0, -1]) === 2 / 1e-4, 'rayDistance clamps a non-positive forward dot');
}

// 10. spherical harmonics
{
  const dc = [0.2, -0.3, 0.4];
  const deg0 = evalSh(0, [dc], [0, 0, 1]);
  const dcCol = dc.map((v) => 0.5 + SH_C0 * v);
  ok(deg0.every((v, i) => near(v, dcCol[i], 1e-6)) && shDcColor(dc).every((v, i) => near(v, dcCol[i], 1e-6)),
    `evalSh degree 0 [${deg0}]`);
  const c2 = [0.5, -0.25, 0.125];
  const deg1 = evalSh(1, [dc, [0.1, 0.2, 0.3], c2, [9, 9, 9]], [0, 0, 1]);
  const expect1 = dc.map((v, i) => 0.5 + SH_C0 * v + SH_C1 * c2[i]);
  ok(deg1.every((v, i) => near(v, expect1[i], 1e-6)), `evalSh degree 1 dir +Z [${deg1}] ≈ [${expect1}]`);
  ok(shDegreeFromRest(9) === 1 && shDegreeFromRest(24) === 2 && shDegreeFromRest(45) === 3 && shDegreeFromRest(0) === 0,
    `shDegreeFromRest 9/24/45/0 → ${shDegreeFromRest(9)},${shDegreeFromRest(24)},${shDegreeFromRest(45)},${shDegreeFromRest(0)}`);
}

// 11. synthetic room
{
  const room = syntheticRoom(1000, 1);
  let finite = true, opOk = true, qOk = true;
  for (let i = 0; i < room.count; i++) {
    const x = room.pos[i * 3], y = room.pos[i * 3 + 1], z = room.pos[i * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) finite = false;
    const o = room.opacity[i];
    if (!(o > 0 && o <= 1)) opOk = false;
    for (let k = 0; k < 4; k++) if (!Number.isFinite(room.rot[i * 4 + k])) qOk = false;
  }
  ok(room.count === 1000, `syntheticRoom(1000) count ${room.count}`);
  ok(finite && room.pos[1] === 0, `synthetic positions finite, floor Y ${room.pos[1]}`);
  ok(opOk, 'synthetic opacity in (0,1]');
  ok(qOk && room.rot[0] === 0 && room.rot[1] === 0 && room.rot[2] === 0 && room.rot[3] === 1, 'synthetic quats finite (floor identity)');
  const tiny = syntheticRoom(8);
  let tinyFinite = tiny.count >= 1;
  for (let i = 0; i < tiny.count; i++) {
    if (!Number.isFinite(tiny.pos[i * 3]) || !Number.isFinite(tiny.pos[i * 3 + 1]) || !Number.isFinite(tiny.pos[i * 3 + 2])) tinyFinite = false;
  }
  ok(tinyFinite, `syntheticRoom(8) count ${tiny.count} finite`);
  ok(!!ROOM && ROOM.min && ROOM.max && ROOM.min.length === 3 && ROOM.max.length === 3 && ROOM.min[0] < ROOM.max[0] && ROOM.min[1] <= ROOM.max[1] && ROOM.min[2] < ROOM.max[2],
    `ROOM bounds [${ROOM && ROOM.min}] [${ROOM && ROOM.max}]`);
}

// 12. texture packing
{
  const src = blank(1);
  src.pos.set([1.25, -0.5, 4]);
  src.opacity[0] = 0.6;
  src.rot[3] = 1;
  const packed = packData(src);
  ok(packed.data.length === TEX_W * packed.height * 4, `packData length ${packed.data.length} === ${TEX_W}*${packed.height}*4`);
  ok(packed.data[0] === src.pos[0] && packed.data[1] === src.pos[1] && packed.data[2] === src.pos[2] && packed.data[3] === src.opacity[0],
    `packData texel0 [${packed.data[0]}, ${packed.data[1]}, ${packed.data[2]}, ${packed.data[3]}]`);
  ok(packSh(src, 3) === null, 'packSh degree-0 (sh null) is null');
  const ply = parsePly(plyBinary(PLY_VALS).bytes);
  const sh = packSh(ply, 1);
  ok(!!sh && sh.texelsPer === 3, `packSh degree-1 texelsPer ${sh && sh.texelsPer}`);
}

// 13. three's RawShaderMaterial (glslVersion GLSL3) prepends `#version 300 es`. A second one does not compile.
{
  const fs = await import('fs');
  const glsl = fs.readFileSync(new URL('../splat.glsl.js', import.meta.url), 'utf8');
  const gpu = fs.readFileSync(new URL('../gpu-sort.js', import.meta.url), 'utf8');
  ok(!glsl.includes('#version') && !gpu.includes('#version'), 'shaders omit #version (three GLSL3 prepends it)');
}

// 14. A sampler's default precision is lowp. Every shader that declares a sampler asks for highp,
// and the sorted index reaches the vertex stage as an integer attribute.
{
  const { SPLAT_VERT, SPLAT_FRAG, COMBINE_FRAG } = await import('../splat.glsl.js');
  const fs = await import('fs');
  const gpu = fs.readFileSync(new URL('../gpu-sort.js', import.meta.url), 'utf8');
  const stages = [SPLAT_VERT, SPLAT_FRAG, COMBINE_FRAG, ...gpu.split('/* glsl */').slice(1)];
  const bad = stages.filter((src) => /uniform\s+sampler2D/.test(src) && !/precision\s+highp\s+sampler2D/.test(src));
  ok(bad.length === 0, `every sampler stage declares precision highp sampler2D (${stages.length} stages, ${bad.length} without)`);
  ok(/in\s+uint\s+splatIndex/.test(SPLAT_VERT), 'the sort order is an integer vertex attribute');
}

// 15. fitCount keeps exactly the cap when a file is slightly over it, spread over the whole file
{
  const c = blank(1030);
  for (let i = 0; i < 1030; i++) { c.pos[i * 3] = i; c.rot[i * 4 + 3] = 1; c.opacity[i] = 1; }
  const f = fitCount(c, 1000);
  ok(f.count === 1000 && f.pos[0] === 0 && f.pos[999 * 3] >= 1028, `fitCount 1030 -> ${f.count}, last x ${f.pos[999 * 3]}`);
}

console.log(`fails ${fails}`);
process.exit(fails ? 1 : 0);
