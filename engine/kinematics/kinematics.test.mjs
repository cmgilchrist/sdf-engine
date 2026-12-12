// node engine/kinematics/kinematics.test.mjs  — FK vs three.js Matrix4 (bit-identical), limits, URDF.
import assert from 'assert/strict';
import fs from 'fs';
import { fileURLToPath } from 'url';
import * as THREE from '../../stepsdf/viewer/vendor/three.module.min.js';
import { chainFromJSON, chainFromURDF, parseURDF, mat4 } from './index.js';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const k = JSON.parse(fs.readFileSync(here('../../stepsdf/library/arm/kinematics.json'), 'utf8'));
const up = new THREE.Matrix4().set(1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1);
const chain = chainFromJSON(k, { root: up.elements });

// reference: the pre-refactor viewer's three.js chain (StepSdfScene._axisMatrix/_updateGroups)
function threeWorld(c) {
  const out = [];
  const axisM = (j, v) => {
    const M = new THREE.Matrix4();
    if (!j || j.type === 'fixed') return M;
    if (j.type === 'linear') { const d = new THREE.Vector3(...j.axis).normalize(); return M.makeTranslation(d.x * v, d.y * v, d.z * v); }
    const d = new THREE.Vector3(...j.axis).normalize(), o = new THREE.Vector3(...j.pivot);
    return M.makeTranslation(o.x, o.y, o.z).multiply(new THREE.Matrix4().makeRotationAxis(d, THREE.MathUtils.degToRad(v))).multiply(new THREE.Matrix4().makeTranslation(-o.x, -o.y, -o.z));
  };
  const res = (i) => out[i] || (out[i] = (c.links[i].parent >= 0 ? res(c.links[i].parent) : up).clone().multiply(axisM(c.links[i].joint, c.values[i])));
  c.links.forEach((_, i) => res(i));
  return out;
}

let v0 = chain.version;
chain.setMany({ J1: 33.3, J2: -71.25, J3: 400, J4: 12.5 });
assert.ok(chain.dirty);
const ref = threeWorld(chain);
chain.links.forEach((_, i) => assert.deepEqual(Array.from(chain.world(i)), ref[i].elements, `link ${i} world`));
assert.equal(chain.version, v0 + 1);
assert.equal(chain.update(), false, 'no recompute when clean');
const inv = chain.packInverse3x4();
chain.links.forEach((_, i) => {
  const e = ref[i].clone().invert().elements;
  assert.deepEqual(Array.from(inv.subarray(i * 12, i * 12 + 12)), Array.from(new Float32Array([e[0], e[4], e[8], e[12], e[1], e[5], e[9], e[13], e[2], e[6], e[10], e[14]])));
});

// limits: clamp (J3 has finite limits), continuous wrap
const j3 = chain.joints.find((j) => j.name === 'J3');
assert.equal(chain.get('J3'), Math.min(j3.max, 400));
const wrap = chainFromJSON({ links: [{ name: 'a' }, { name: 'b', parent: 'a' }], joints: [{ name: 's', type: 'continuous', parent: 'a', child: 'b', axis: [0, 0, 1], limit: { lower: -180, upper: 180 } }] });
assert.equal(wrap.set('s', 370), 10);
assert.equal(wrap.set('s', -370), -10);
// unchanged value -> no new version
wrap.update(); v0 = wrap.version; wrap.set('s', -10); wrap.update(); assert.equal(wrap.version, v0);

// URDF: two-link arm, origin offsets + revolute about z, in mm/deg
const urdf = `<?xml version="1.0"?><robot name="t"><link name="base"/><link name="arm"><visual><stepsdf:sdf instance="3"/></visual></link>
<joint name="j" type="revolute"><parent link="base"/><child link="arm"/><origin xyz="0.1 0 0.2" rpy="0 0 1.5707963267948966"/>
<axis xyz="0 0 1"/><limit lower="-1.5707963267948966" upper="1.5707963267948966"/></joint></robot>`;
const p = parseURDF(urdf);
assert.equal(p.links[1].instances[0], 3);
const uc = chainFromURDF(urdf);
assert.equal(uc.joints[0].max, 90);
uc.set('j', 90);
const w = uc.world(1);
// local x of arm -> yaw 90 (origin) + 90 (joint) = 180 deg: maps (1,0,0) to (-1,0,0); origin at (100,0,200) mm
assert.ok(Math.abs(w[0] + 1) < 1e-12 && Math.abs(w[1]) < 1e-12);
assert.deepEqual([w[12], w[13], w[14]].map((x) => +x.toFixed(9)), [100, 0, 200]);
const id = mat4.multiply(w, mat4.invert(w));
for (let i = 0; i < 16; i++) assert.ok(Math.abs(id[i] - (i % 5 === 0 ? 1 : 0)) < 1e-12);
console.log('kinematics: ok');
