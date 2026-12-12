// node engine/stepsdf/stepsdf.test.mjs — CPU side of the STEP runtime on the public sample entries:
// picked-folder sources, scene build, kinematic links, part bounds. (GPU parity: stepsdf/viewer/tools/gate.mjs)
import assert from 'assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { StepSdfScene, filesLibrary } from './index.js';

const libDir = fileURLToPath(new URL('../../stepsdf/library/', import.meta.url));

// a picked library folder: File-like objects with webkitRelativePath "<picked>/<id>/<file>"
const files = [];
for (const id of fs.readdirSync(libDir)) {
  for (const f of ['manifest.json', 'sdf.bin', 'kinematics.json']) {
    const p = path.join(libDir, id, f);
    if (fs.existsSync(p)) files.push({ path: `picked/${id}/${f}`, file: new Blob([fs.readFileSync(p)]) });
  }
}
const lib = filesLibrary(files);
assert.ok(lib.ids.includes('arm') && lib.ids.includes('mini-machine'), lib.ids.join());
assert.equal((await lib.entry('arm')('nope.json')).status, 404);

for (const id of ['arm', 'mini-machine']) {
  const s = await StepSdfScene.load(lib.entry(id));
  assert.ok(s.axes.length > 0, `${id}: joints`);
  assert.equal(s.chain.links.length, s.groups.length);
  const parts = s.partBounds();
  assert.equal(parts.length, s._instOrder.length);
  // moving a joint moves that link's parts and nothing above it in the chain
  const ax = s.axes[s.axes.length - 1];
  const before = s.partBounds();
  const v0 = s.chain.version;
  s.setAxis(ax.name, (ax.home + (ax.max !== ax.home ? ax.max : ax.min)) / 2);
  assert.ok(s.chain.version > v0, `${id}: chain recomputed`);
  const after = s.partBounds();
  const moved = after.filter((p, i) => JSON.stringify(p) !== JSON.stringify(before[i]));
  assert.ok(moved.length > 0 && moved.every((p) => p.link === ax.link || s.chain.links[s.chain.byName.get(p.link)].parent >= 0), `${id}: moved parts`);
  // limits enforced through the chain
  s.setAxis(ax.name, ax.max + 1e6);
  assert.equal(s.getAxis(ax.name), ax.continuous ? s.chain.limit(s.chain.jointIndex(ax.name), ax.max + 1e6) : ax.max);
  // uGroupXf is the chain's packed inverse (one Float32Array, updated in place)
  assert.ok(s._groupXf instanceof Float32Array && s._groupXf.length === s.groups.length * 12);
  assert.deepEqual(Array.from(s._groupXf), Array.from(s.chain.packInverse3x4()));
  s.dispose();
}
console.log('stepsdf: ok');
