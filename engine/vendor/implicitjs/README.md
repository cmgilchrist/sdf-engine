# vendor/implicitjs

A vendored fork of [implicit.js](https://github.com/earthtojake/implicit.js) by earthtojake (MIT, see `LICENSE`).
`src/` is a copy of `implicit.js/package/src`, with a photoreal scene renderer that was added under `src/lib/scene/`
and now lives in `engine/render` (`src/lib/scene/*.js` are thin re-export shims for old import paths).

## Changes to upstream files (kept small)

- `lib/implicitCad/render.js`: the GLSL helper library (all `implicit_*` functions) is moved into an exported
  `implicitGlslLibrary()`. `implicitCadUniformDeclarations` and `normalizeImplicitCadGlslFloatLiterals` are now exported too.
- `lib/implicitCad/model.js`: `uniformsFromParams` is exported.

Everything else is unchanged. The browser path is `engine/render/*`, then `implicitCad/{render,model,animation,sdfEvaluator,...}.js`,
then `common/*.js`. All of these imports are relative except `three`, which the page importmap resolves. No bundler is needed.
The scene renderer reads parameters through `common/parameters.js`, `uniformsFromParams` and `implicitCad/animation.js` directly.
It does not go through `normalizeImplicitCadDefinition`, because that path needs `sdf()` or JS-evaluated auto-bounds.


The scene model format and the renderer are documented in `engine/render/README.md`.
