// Zero-cost proof for scenes that do not use the fluid: every existing example model builds byte-identical shader
// programs (draft / high / ultra accumulation programs, TAA and display programs) in this tree and in a reference
// engine tree. The fluid lives in new files only and is linked in by the scene that uses it, so an unchanged program
// text means unchanged pixels and unchanged speed. Runs in node (no browser): the shader builder is plain JS.
// Usage: node engine/fluid/test/parity.mjs <reference engine dir>
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const base = path.resolve(process.argv[2] || '');
if (!process.argv[2] || !fs.existsSync(path.join(base, 'render/shader.js'))) { console.error('usage: node fluid/test/parity.mjs <reference engine dir>'); process.exit(2); }
// the scene model module of every page in tools/gate-scenes.json
const MODELS = {
  'examples/sandworm/preview.html': 'examples/sandworm/sandworm.implicit.js',
  'examples/chase/preview.html': 'examples/chase/chase.implicit.js',
  'examples/creature/preview.html': 'examples/creature/creature.model.js',
  'examples/primitives/preview.html': 'examples/primitives/sdf.implicit.js',
  'examples/worldbench/preview.html': 'examples/worldbench/worldbench.model.js',
};
const scenes = JSON.parse(fs.readFileSync(path.join(root, 'tools/gate-scenes.json'), 'utf8'));
const pages = [...new Set(scenes.map((s) => s.page))];
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
async function build(dir, modelPath) {
  const sh = await import(pathToFileURL(path.join(dir, 'render/shader.js')).href);
  const mod = await import(pathToFileURL(path.join(dir, modelPath)).href);
  const sm = sh.normalizeSceneModel(mod.default ?? mod);
  const out = {};
  for (const q of ['draft', 'high', 'ultra']) out[q] = sh.buildSceneFragmentShader(sm, { defines: sh.SCENE_QUALITY_PRESETS[q].defines }).source;
  out.taa = sh.SCENE_TAA_FRAGMENT; out.display = sh.SCENE_DISPLAY_FRAGMENT; out.vertex = sh.SCENE_VERTEX_SHADER;
  return out;
}
let fails = 0;
for (const page of pages) {
  const modelPath = MODELS[page];
  if (!modelPath) { console.log(`FAIL ${page}: no model module listed in parity.mjs`); fails++; continue; }
  try {
    const [a, b] = [await build(root, modelPath), await build(base, modelPath)];
    for (const k of Object.keys(a)) {
      const ok = a[k] === b[k];
      if (!ok) fails++;
      console.log(`${ok ? 'PASS' : 'FAIL'} ${page} ${k.padEnd(7)} ${sha(a[k])} ${ok ? '==' : '!='} ${sha(b[k])}  (${a[k].length} chars)`);
    }
  } catch (e) { fails++; console.log(`FAIL ${page}: ${String(e).split('\n')[0]}`); }
}
const n = scenes.filter((s) => MODELS[s.page]).length;
console.log(fails ? `PARITY FAIL (${fails})` : `PARITY PASS (${pages.length} models, ${n} gate scenes: identical programs)`);
process.exit(fails ? 1 : 0);
