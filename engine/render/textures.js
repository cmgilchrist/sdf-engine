// Model textures for the accumulation program: baked 3D distance textures (scene.textures3d, R16F / R32F) and 2D
// textures (scene.textures2d, e.g. heightfields) with dirty-row texSubImage2D updates.
// createSceneTextures({ THREE, gl, renderer, uniforms, scene, baseUrl, on3d, on2d }) registers `<name>` + `<name>Ready`
// uniforms and returns { setTexture, texturesReady, tex3dDefs, tex2dDefs, dispose }.
// on3d() / on2d(): called after a 3D / 2D upload (the renderer restarts accumulation and marks a geometry change).
import { normalizeSceneTextures3d, normalizeSceneTextures2d } from "./shader.js";

export function createSceneTextures({ THREE, gl, renderer, uniforms, scene: sc, baseUrl: texBase = null, on3d, on2d }) {
  // ---- baked 3D textures (scene.textures3d): THREE.Data3DTexture uniforms (three assigns the units), a 1x1x1 placeholder
  // and <name>Ready = 0 until the data is uploaded; files are fetched asynchronously (never blocks compile or drawing).
  // Relative `file` URLs resolve against opts.baseUrl, then model.baseUrl (the model module's directory), then
  // document.baseURI; `url` / absolute files are used as they are. sr.texturesReady resolves when all are loaded.
  const tex3dDefs = normalizeSceneTextures3d(sc.textures3d);
  const floatLinear = !!gl.getExtension("OES_texture_float_linear");
  function makeTex3d(d, data, size) {
    const [nx, ny, nz] = size;
    const half = d.format === "r16f";
    const t = new THREE.Data3DTexture(data, nx, ny, nz);
    t.format = THREE.RedFormat;
    t.type = half ? THREE.HalfFloatType : THREE.FloatType;
    t.internalFormat = half ? "R16F" : "R32F";
    const lin = d.filter === "linear" && (half || floatLinear);
    t.minFilter = t.magFilter = lin ? THREE.LinearFilter : THREE.NearestFilter;
    t.wrapS = t.wrapT = t.wrapR = THREE.ClampToEdgeWrapping;
    t.generateMipmaps = false;
    t.unpackAlignment = 1;
    t.needsUpdate = true;
    return t;
  }
  function setTexture(name, data, size = null) {
    if (tex2dDefs[name]) return setTexture2d(name, data, size);
    const d = tex3dDefs[name];
    if (!d) throw new Error(`setTexture: "${name}" is not declared in scene.textures3d`);
    const sz = size ? size.map((x) => Math.max(1, Math.floor(+x))) : d.size;
    const half = d.format === "r16f";
    const n3 = sz[0] * sz[1] * sz[2];
    let arr = data;
    if (data instanceof ArrayBuffer) arr = half ? new Uint16Array(data) : new Float32Array(data);
    else if (half && !(data instanceof Uint16Array)) throw new Error(`setTexture: ${name} is r16f, expects a Uint16Array (half floats)`);
    else if (!half && !(data instanceof Float32Array)) arr = Float32Array.from(data);
    if (arr.length !== n3) throw new Error(`setTexture: ${name} has ${arr.length} texels, expected ${sz.join("x")} = ${n3}`);
    const old = uniforms[name].value;
    uniforms[name].value = makeTex3d(d, arr, sz);
    old?.dispose?.();
    uniforms[`${name}Ready`].value = 1;
    on3d?.();
  }
  const texLoads = [];
  for (const [name, d] of Object.entries(tex3dDefs)) {
    if (uniforms[name] || uniforms[`${name}Ready`]) throw new Error(`scene.textures3d.${name} collides with an engine or param uniform`);
    uniforms[name] = { value: makeTex3d({ ...d, filter: "nearest" }, d.format === "r16f" ? new Uint16Array(1) : new Float32Array(1), [1, 1, 1]) };
    uniforms[`${name}Ready`] = { value: 0 };
    if (d.data) { texLoads.push(Promise.resolve().then(() => setTexture(name, d.data))); continue; }
    const src = d.url ?? d.file;
    if (!src) continue;
    let url;
    try { url = new URL(src, texBase ?? globalThis.document?.baseURI ?? undefined).href; } catch (e) { console.error(`scene.textures3d.${name}: bad URL "${src}"`, e); continue; }
    texLoads.push(fetch(url).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); })
      .then((buf) => setTexture(name, buf))
      .catch((e) => console.error(`scene.textures3d.${name}: loading ${url} failed (the model keeps its exact field)`, e)));
  }
  // ---- 2D textures (scene.textures2d): THREE.DataTexture, same placeholder / <name>Ready / file rules as textures3d.
  // sr.setTexture(name, data, { rows: [y0, y1], size }) : data = the FULL array (r16f Uint16Array, r32f Float32Array,
  // rgba8 Uint8Array); with `rows` only rows y0..y1-1 are re-uploaded (texture.addUpdateRange -> texSubImage2D per row).
  // Uploads are eager (renderer.initTexture), so a partial update never lands on an unallocated texture.
  const tex2dDefs = normalizeSceneTextures2d(sc.textures2d);
  function makeTex2d(d, data, size) {
    const [nx, nz] = size;
    const t = new THREE.DataTexture(data, nx, nz);
    if (d.format === "rgba8") { t.format = THREE.RGBAFormat; t.type = THREE.UnsignedByteType; t.internalFormat = "RGBA8"; }
    else {
      const half = d.format === "r16f";
      t.format = THREE.RedFormat;
      t.type = half ? THREE.HalfFloatType : THREE.FloatType;
      t.internalFormat = half ? "R16F" : "R32F";
    }
    const lin = d.filter === "linear" && (d.format !== "r32f" || floatLinear);
    t.minFilter = t.magFilter = lin ? THREE.LinearFilter : THREE.NearestFilter;
    t.wrapS = t.wrapT = d.wrap === "repeat" ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
    t.generateMipmaps = false;
    t.flipY = false;
    t.unpackAlignment = 1;
    t.needsUpdate = true;
    return t;
  }
  function setTexture2d(name, data, opts2 = null) {
    const d = tex2dDefs[name];
    const o2 = Array.isArray(opts2) ? { size: opts2 } : (opts2 || {});
    const sz = o2.size ? o2.size.map((x) => Math.max(1, Math.floor(+x))) : d.size;
    const ch = d.format === "rgba8" ? 4 : 1;
    const Arr = d.format === "rgba8" ? Uint8Array : d.format === "r16f" ? Uint16Array : Float32Array;
    let arr = data;
    if (data instanceof ArrayBuffer) arr = new Arr(data);
    else if (!(data instanceof Arr)) {
      if (d.format === "r32f") arr = Float32Array.from(data);
      else throw new Error(`setTexture: ${name} is ${d.format}, expects a ${Arr.name}`);
    }
    if (arr.length !== sz[0] * sz[1] * ch) throw new Error(`setTexture: ${name} has ${arr.length} values, expected ${sz.join("x")}x${ch}`);
    const cur = uniforms[name].value;
    const live = uniforms[`${name}Ready`].value === 1 && cur.image.width === sz[0] && cur.image.height === sz[1];
    if (o2.rows && live) {
      // rows: [y0, y1] (half-open) or a list of such runs [[y0, y1], ...]; a run may carry a changed column span
      // [y0, y1, x0, x1] (half-open): only those texels of each row are re-uploaded (terrain stamps)
      let nRows = 0;
      for (const r of Array.isArray(o2.rows[0]) ? o2.rows : [o2.rows]) {
        const y0 = Math.max(0, Math.floor(r[0])), y1 = Math.min(sz[1], Math.ceil(r[1]));
        const x0 = r.length >= 4 ? Math.max(0, Math.floor(r[2])) : 0, x1 = r.length >= 4 ? Math.min(sz[0], Math.ceil(r[3])) : sz[0];
        if (x1 <= x0) continue;
        // three's update ranges count 4 components per texel whatever the format: one range per row (start, count in x4 units)
        for (let y = y0; y < y1; y++, nRows++) cur.addUpdateRange((y * sz[0] + x0) * 4, (x1 - x0) * 4);
      }
      if (!nRows) return;
      // past 1/4 of the rows one whole-image texSubImage2D (no reallocation) beats one call per row
      if (nRows * 4 > sz[1]) cur.clearUpdateRanges();
      cur.image.data = arr;
      cur.needsUpdate = true;
      renderer.initTexture(cur);
    } else {
      const t = makeTex2d(d, arr, sz);
      renderer.initTexture(t);
      uniforms[name].value = t;
      cur?.dispose?.();
      uniforms[`${name}Ready`].value = 1;
    }
    on2d?.();
  }
  for (const [name, d] of Object.entries(tex2dDefs)) {
    if (uniforms[name] || uniforms[`${name}Ready`]) throw new Error(`scene.textures2d.${name} collides with an engine, param or 3D texture uniform`);
    const ph = d.format === "rgba8" ? new Uint8Array(4) : d.format === "r16f" ? new Uint16Array(1) : new Float32Array(1);
    uniforms[name] = { value: makeTex2d({ ...d, filter: "nearest" }, ph, [1, 1]) };
    uniforms[`${name}Ready`] = { value: 0 };
    if (d.data) { texLoads.push(Promise.resolve().then(() => setTexture2d(name, d.data))); continue; }
    const src = d.url ?? d.file;
    if (!src) continue;
    let url;
    try { url = new URL(src, texBase ?? globalThis.document?.baseURI ?? undefined).href; } catch (e) { console.error(`scene.textures2d.${name}: bad URL "${src}"`, e); continue; }
    texLoads.push(fetch(url).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); })
      .then((buf) => setTexture2d(name, buf))
      .catch((e) => console.error(`scene.textures2d.${name}: loading ${url} failed`, e)));
  }
  const texturesReady = Promise.all(texLoads).then(() => undefined);
  function dispose() {
    for (const k of Object.keys(tex3dDefs)) uniforms[k].value?.dispose?.();
    for (const k of Object.keys(tex2dDefs)) uniforms[k].value?.dispose?.();
  }
  return { setTexture, texturesReady, tex3dDefs, tex2dDefs, dispose };
}
