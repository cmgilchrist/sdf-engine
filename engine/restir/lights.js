// Light list -> GPU light table for the ReSTIR direct-lighting module (pure JS: runs in node for the tests).
// A light is a plain object:
//   { type: 'point',  pos, color, intensity, radius }                       radius = soft-shadow size (0 = hard)
//   { type: 'spot',   pos, dir, color, intensity, radius, inner, outer }    dir = unit direction it shines; cone half-angles in deg
//   { type: 'sphere', pos, color, intensity, radius }                       emissive sphere (area light)
//   { type: 'tube',   pos, end, color, intensity, radius }                  emissive capsule from pos to end (area light)
//   { type: 'dir',    dir, color, intensity, radius }                       directional; dir = unit vector TOWARD the light,
//                                                                           radius = angular radius of its disc (radians)
// color is linear RGB; intensity is radiant intensity in engine units: a surface at distance d facing the light
// receives the irradiance-scale colour color * intensity / d^2, and the diffuse response is albedo * E (the same
// convention as the engine's sun: Env.sunColor of about 3). For 'dir' lights E = color * intensity.
// Emitters keep that far-field intensity whatever their size: a sphere of radius r has radiance I / (pi r^2), a tube of
// radius r and length L has I / (2 r L) (I = intensity seen broadside).
//
// Table layout (RGBA32F, LIGHT_TEX_W texels wide, 4 texels per light, light i at x = (i % 64) * 4, y = i / 64):
//   texel 0: pos.xyz, type            texel 1: color * intensity (rgb), radius
//   texel 2: dir.xyz | tube axis (end - pos) | direction toward a 'dir' light, cos(outer)
//   texel 3: cos(inner), selection probability, alias threshold, alias index
// Lights are picked proportionally to their power with Walker / Vose alias sampling (one fetch per candidate).

export const LIGHT_TYPES = Object.freeze({ point: 0, spot: 1, sphere: 2, tube: 3, dir: 4 });
export const LIGHT_TEXELS = 4;
export const LIGHTS_PER_ROW = 64;
export const LIGHT_TEX_W = LIGHT_TEXELS * LIGHTS_PER_ROW;
export const LIGHT_STRIDE = LIGHT_TEXELS * 4;   // floats per light

const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const DEG = Math.PI / 180;

// Relative power used for the selection probability (not a radiometric power: it only has to rank lights sensibly).
export function lightPower(l) {
  const I = Math.max(0, +(l.intensity ?? 1)) * Math.max(0, lum(l.color || [1, 1, 1]));
  if (l.type === 'spot') {
    // cone solid angle relative to the sphere, floor at 5 % so narrow spots are still found
    const co = Math.cos(Math.min(89.9, +(l.outer ?? 30)) * DEG);
    return I * Math.max(0.05, 0.5 * (1 - co) * 4);
  }
  return I;
}

// Walker / Vose alias table for weights w[0..n): returns { prob: Float32Array (weight / sum), q: Float32Array (alias
// threshold), alias: Int32Array }. Sampling: i = floor(u1 * n); pick i if u2 < q[i], else alias[i]. All-zero weights
// give the uniform distribution.
export function buildAliasTable(w, n = w.length) {
  const prob = new Float32Array(n), q = new Float32Array(n), alias = new Int32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.max(0, w[i]) || 0;
  const scaled = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = sum > 0 ? (Math.max(0, w[i]) || 0) / sum : 1 / n;
    prob[i] = p; scaled[i] = p * n;
  }
  const small = [], large = [];
  for (let i = 0; i < n; i++) (scaled[i] < 1 ? small : large).push(i);
  while (small.length && large.length) {
    const s = small.pop(), g = large.pop();
    q[s] = scaled[s]; alias[s] = g;
    scaled[g] = scaled[g] + scaled[s] - 1;
    (scaled[g] < 1 ? small : large).push(g);
  }
  for (const i of large) { q[i] = 1; alias[i] = i; }
  for (const i of small) { q[i] = 1; alias[i] = i; }   // numerical leftovers
  return { prob, q, alias };
}

// CPU mirror of the shader's pick (tests): returns the light index for (u1, u2) in [0, 1)^2.
export function aliasPick(table, n, u1, u2) {
  const i = Math.min(n - 1, Math.floor(u1 * n));
  return u2 < table.q[i] ? i : table.alias[i];
}

// Packed light table. set(lights) repacks everything; the alias table is rebuilt only when a power or the count changed.
export function createLightTable(maxLights = 1024) {
  const cap = Math.max(1, Math.ceil(maxLights / LIGHTS_PER_ROW) * LIGHTS_PER_ROW);
  const rows = cap / LIGHTS_PER_ROW;
  const data = new Float32Array(cap * LIGHT_STRIDE);
  const power = new Float64Array(cap);
  let count = 0, table = null, version = 0;
  function set(lights) {
    const n = Math.min(lights.length, cap);
    if (lights.length > cap) throw new Error(`restir: ${lights.length} lights exceed maxLights (${cap})`);
    let powerChanged = n !== count;
    for (let i = 0; i < n; i++) {
      const l = lights[i], o = i * LIGHT_STRIDE;
      const type = LIGHT_TYPES[l.type ?? 'point'];
      if (type == null) throw new Error(`restir: unknown light type "${l.type}"`);
      const I = Math.max(0, +(l.intensity ?? 1)), c = l.color || [1, 1, 1], p = l.pos || [0, 0, 0];
      data[o] = p[0]; data[o + 1] = p[1]; data[o + 2] = p[2]; data[o + 3] = type;
      data[o + 4] = c[0] * I; data[o + 5] = c[1] * I; data[o + 6] = c[2] * I; data[o + 7] = Math.max(0, +(l.radius ?? 0));
      let d = [0, -1, 0], co = -1, ci = -1;
      if (type === 1) {
        d = norm(l.dir || [0, -1, 0]);
        const outer = Math.min(89.9, Math.max(0.1, +(l.outer ?? 30))), inner = Math.min(outer - 0.05, Math.max(0, +(l.inner ?? outer * 0.7)));
        co = Math.cos(outer * DEG); ci = Math.cos(inner * DEG);
      } else if (type === 3) {
        const e = l.end || p;
        d = [e[0] - p[0], e[1] - p[1], e[2] - p[2]];
      } else if (type === 4) d = norm(l.dir || [0, 1, 0]);
      data[o + 8] = d[0]; data[o + 9] = d[1]; data[o + 10] = d[2]; data[o + 11] = co;
      data[o + 12] = ci;
      const pw = lightPower(l);
      if (pw !== power[i]) { power[i] = pw; powerChanged = true; }
    }
    count = n;
    if (powerChanged || !table) table = buildAliasTable(power, Math.max(n, 1));
    for (let i = 0; i < n; i++) {
      const o = i * LIGHT_STRIDE;
      data[o + 13] = table.prob[i]; data[o + 14] = table.q[i]; data[o + 15] = table.alias[i];
    }
    version++;
    return n;
  }
  return {
    data, rows, width: LIGHT_TEX_W, capacity: cap, set,
    get count() { return count; },
    get version() { return version; },
    get alias() { return table; },
  };
}

function norm(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
