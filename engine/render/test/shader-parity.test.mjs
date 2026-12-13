// Program-text pin: the assembled shaders must not change silently. History:
//   pre-refactor renderer (byte-identical after the move): draft 57c0e9faa123dc35, high 98a915af1b83f14a, ultra b9ddcaaa2b7ace58
//   + hybrid AO ray set up inside the inner loop (no warp barrier between shadow and AO ray; same values, gate 0.000):
//     draft fee7ea20d17d0ea7, high f7716872d7a4f2ee, ultra 9600e74d7738baa8
//   + ENGINE_COUNT debug eval counter (off by default; no define emitted)
//   + hybrid fill-light GGX lobe (as the path tracer's fill NEE; quality change, FLIP vs the path-traced reference
//     down), then Env.fillSpec (per-model weight of that lobe, default 1, so only models that set it change),
//     then the ambient ray set up at the inner loop's exit again (4-8 % faster on the NVIDIA RTX PRO 4000 Blackwell Laptop GPU, gate 0.000): the hashes below. Update them only together with a gate run that documents the image (non-)change.
//   node --test render/test/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildSceneFragmentShader, normalizeSceneModel, SCENE_QUALITY_PRESETS, SCENE_TAA_FRAGMENT, SCENE_DISPLAY_FRAGMENT, SCENE_VERTEX_SHADER } from '../shader.js';

const h = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const PINNED = { draft: 'effaf17ffb8c7911', high: 'c489432803091261', ultra: '07521c6ca32cbdcb', taa: 'e5e9450eb65d82c9', display: '7bb53464a5c4116a', vertex: '3194d498111f2da3' };
const model = normalizeSceneModel({ name: 't', glsl: 'vec2 map(vec3 p){return vec2(length(p)-1.0,1.0);}' });

for (const q of ['draft', 'high', 'ultra']) {
  test(`accumulation program (${q}) is unchanged`, () => {
    assert.equal(h(buildSceneFragmentShader(model, { defines: SCENE_QUALITY_PRESETS[q].defines }).source), PINNED[q]);
  });
}
test('TAA / display / vertex programs are unchanged', () => {
  assert.equal(h(SCENE_TAA_FRAGMENT), PINNED.taa);
  assert.equal(h(SCENE_DISPLAY_FRAGMENT), PINNED.display);
  assert.equal(h(SCENE_VERTEX_SHADER), PINNED.vertex);
});
