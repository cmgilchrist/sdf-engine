// Connects a fluid (./fluid.js) to a scene renderer (engine/render createSceneRenderer): registers the uniforms that
// FLUID_RENDER_GLSL declares on sr.uniforms and keeps them pointing at the simulation's current textures. The
// simulation's WebGLTextures are wrapped as THREE.ExternalTexture (same GL context: no copy).
//   const link = attachFluid(THREE, renderer, sr, fluid, { water, film, iso });   // BEFORE the first sr.render()
//   link.update()                 after fluid.step(): re-point ping-pong textures, restart accumulation, reset three's GL state
//   link.setWater(params)         Water struct values (engine/water WATER_PRESETS / COOLANT_FLUIDS[..].water)
//   link.setFilm({ tint, darken, gloss, milk }), link.setEnabled(on)
export function attachFluid(THREE, renderer, sr, fluid, opts = {}) {
  const info = fluid.info, u = sr.uniforms;
  const wrap = new Map();
  const ext = (glTex) => {
    if (!glTex) return null;
    let t = wrap.get(glTex);
    if (!t) { t = new THREE.ExternalTexture(glTex); t.generateMipmaps = false; wrap.set(glTex, t); }
    return t;
  };
  const set = (name, value) => { if (u[name]) u[name].value = value; else u[name] = { value }; };
  const hf = info.heightfield;
  set('uFlBMin', new THREE.Vector3(...info.bounds[0]));
  set('uFlBMax', new THREE.Vector3(...info.bounds[1]));
  set('uFlN', new THREE.Vector3(...info.grid));
  set('uFlCN', new THREE.Vector3(...info.coarseGrid));
  set('uFlGrid', new THREE.Vector4(info.cell, info.tilesX, info.coarseTilesX, opts.iso ?? info.iso ?? 0.2));
  // render volume (finer than the simulation grid): nodes, cell / tilesX / atlas size
  const v = info.volume;
  set('uFlVN', new THREE.Vector3(...v.grid));
  set('uFlVGrid', new THREE.Vector4(v.cell, v.tilesX, v.atlas[0], v.atlas[1]));
  // distance field of the particle liquid (shadow rays): nodes, cell / tilesX / margin
  set('uFlDN', new THREE.Vector3(...info.dist.grid));
  set('uFlDGrid', new THREE.Vector4(info.dist.cell, info.dist.tilesX, info.dist.margin, 0));
  set('uFlHfRect', new THREE.Vector4(...(hf ? hf.rect : [0, 0, 1, 1])));
  set('uFlHfInfo', new THREE.Vector4(hf ? hf.cell : 1, hf ? hf.minDepth : 1, hf ? 1 : 0, opts.splashSpeed ?? 0.9));
  set('uFlFilmInfo', new THREE.Vector4(info.film ? info.film.max : 1, info.film ? 1 : 0, 0.22, 0.8));
  set('uFlFilmTint', new THREE.Vector4(1, 1, 1, 0.3));   // rgb tint, a = opacity cap of the thick-film veil
  set('uFlOn', 1);
  set('uWatA', new THREE.Vector4(1.33, 0, 0.05, 1));
  set('uWatB', new THREE.Vector4(0, 0, 0, 0));
  set('uWatAbsorb', new THREE.Vector3(0.45, 0.09, 0.06));
  set('uWatAlbedo', new THREE.Vector3(1, 1, 1));
  set('uWatFoamColor', new THREE.Vector3(1, 1, 1));
  for (const k of ['uFlVol', 'uFlCoarse', 'uFlDist', 'uFlHf', 'uFlFilm']) set(k, null);
  function textures() {
    const t = fluid.textures;
    u.uFlVol.value = ext(t.volume); u.uFlCoarse.value = ext(t.coarse); u.uFlDist.value = ext(t.dist);
    u.uFlHf.value = ext(t.height ?? t.coarse); u.uFlFilm.value = ext(t.film ?? t.volume);
  }
  function setWater(w = {}) {
    u.uWatA.value.set(w.ior ?? 1.33, w.scattering ?? 0, w.roughness ?? 0.05, w.foam ?? 1);
    u.uWatB.value.set(w.phase ?? 0, 0, 0, 0);
    u.uWatAbsorb.value.set(...(w.absorption ?? [0.45, 0.09, 0.06]));
    u.uWatAlbedo.value.set(...(w.albedo ?? [1, 1, 1]));
    u.uWatFoamColor.value.set(...(w.foamColor ?? [1, 1, 1]));
    sr.resetAccumulation();
  }
  function setFilm(f = {}) {
    u.uFlFilmInfo.value.z = f.darken ?? 0.22; u.uFlFilmInfo.value.w = f.gloss ?? 0.8;
    u.uFlFilmTint.value.set(...(f.tint ?? [1, 1, 1]), f.milk ?? 0.3);
  }
  if (opts.water) setWater(opts.water);
  if (opts.film) setFilm(opts.film);
  textures();
  return {
    setWater, setFilm,
    setEnabled(on) { u.uFlOn.value = on ? 1 : 0; sr.resetAccumulation(); sr.markChanged(); },
    // call after fluid.step() (or any raw GL work in the shared context)
    update() { textures(); renderer.resetState(); sr.resetAccumulation(); sr.markChanged(); },
  };
}
