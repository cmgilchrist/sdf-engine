// Temporal accumulation (TAAU) resolve for moving frames, full output resolution. See the header comment in
// engine/render/renderer.js and the notes below.

// Temporal accumulation (TAAU) for moving frames, at FULL output resolution. Each moving frame renders one sample per internal
// pixel, jittered (Halton) by uJitter internal px, at the adaptive internal scale, with its hit distance in a second
// attachment. Per output pixel:
//   current  = Gaussian-weighted (sigma ~0.3 internal px) 3x3 of the jittered samples around the pixel centre, weighted by
//              depth similarity to the nearest one (upsampling without dark halos from misses)
//   history  = previous output, reprojected through the nearest sample's hit distance into the previous camera
//              (misses: by direction), 5-tap Catmull-Rom
//   clip     = history clipped toward the 3x3 neighbourhood box in YCoCg of c / (1 + max(c)) (blend in linear HDR, in the
//              compressed space only for very bright pixels): min/max box, widened when upsampling, for camera-only motion where the
//              history's depth matches; variance box within min/max when geometry changes or at silhouettes
//   blend    = (1 - feedback) scaled by how close the nearest sample is to the pixel centre (in output px, TAAU); 1 when
//              the reprojection leaves the screen, raised toward 1 when the history's distance does not match
//              (disocclusion), feedback lowered with large motion. Geometry changes (time, params) lower uFeedback (JS).
// uMode 1: reset (history = current); 2: copy uCur (viewport uCurSize, bilinear) -> output (seeds the history from a still

export const TAA_FRAGMENT = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uCur;      // current sample(s), internal viewport at the lower left of a full-size target
uniform sampler2D uCurAux;   // x: hit distance (>= 3e4: miss)
uniform sampler2D uHist;     // history, full output resolution
uniform sampler2D uHistAux;
uniform vec2 uCurSize;       // internal viewport (px)
uniform vec2 uOutRes;
uniform vec2 uJitter;        // jitter of the current samples (internal px)
uniform int uMode;
uniform float uFeedback;
uniform float uClipWiden;    // 1: camera-only motion (history trusted where its depth matches: the clip box widens with the
                             // upscale factor); 0: geometry changing (tight clip)
uniform vec3 uCamPos;
uniform mat3 uCamRot;
uniform float uTanHalfFov;
uniform float uAspect;
uniform vec3 uPrevCamPos;
uniform mat3 uPrevCamRot;
uniform float uPrevTanHalfFov;
uniform float uPrevAspect;
layout(location = 0) out vec4 fragColor;
layout(location = 1) out vec4 fragAux;
const float MISS = 3e4;
vec3 toY(vec3 c) {
  c = max(c, 0.0);
  c /= 1.0 + max(c.r, max(c.g, c.b));
  return vec3(dot(c, vec3(0.25, 0.5, 0.25)), dot(c, vec3(0.5, 0.0, -0.5)), dot(c, vec3(-0.25, 0.5, -0.25)));
}
vec3 fromY(vec3 y) {
  vec3 c = max(vec3(y.x + y.y - y.z, y.x + y.z, y.x - y.y - y.z), 0.0);
  return c / max(1.0 - max(c.r, max(c.g, c.b)), 1e-3);
}
// 5-tap Catmull-Rom (Jimenez): corners dropped, renormalised
vec3 histCR(vec2 uv) {
  vec2 ts = vec2(textureSize(uHist, 0));
  vec2 sp = uv * ts;
  vec2 t1 = floor(sp - 0.5) + 0.5;
  vec2 f = sp - t1;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 p0 = (t1 - 1.0) / ts, p3 = (t1 + 2.0) / ts, p12 = (t1 + w2 / w12) / ts;
  float a = w12.x * w0.y, b = w0.x * w12.y, c = w12.x * w12.y, d = w3.x * w12.y, e = w12.x * w3.y;
  vec3 r = texture(uHist, vec2(p12.x, p0.y)).rgb * a + texture(uHist, vec2(p0.x, p12.y)).rgb * b + texture(uHist, p12).rgb * c
         + texture(uHist, vec2(p3.x, p12.y)).rgb * d + texture(uHist, vec2(p12.x, p3.y)).rgb * e;
  return max(r / (a + b + c + d + e), 0.0);
}
vec3 clipBox(vec3 h, vec3 lo, vec3 hi) {
  vec3 c = 0.5 * (lo + hi), e = 0.5 * (hi - lo) + 1e-5;
  vec3 v = h - c;
  vec3 a = abs(v / e);
  float m = max(a.x, max(a.y, a.z));
  return m > 1.0 ? c + v / m : h;
}
void main() {
  vec2 frag = gl_FragCoord.xy;
  vec2 uv = frag / uOutRes;
  if (uMode == 2) {
    vec2 ts = vec2(textureSize(uCur, 0));
    vec2 q = clamp(uv * uCurSize, vec2(0.5), uCurSize - 0.5) / ts;
    vec4 c = texture(uCur, q);
    fragColor = vec4(max(c.rgb, 0.0), c.a);
    fragAux = vec4(texelFetch(uCurAux, ivec2(min(uv * uCurSize, uCurSize - 1.0)), 0).x, 0.0, 0.0, 1.0);
    return;
  }
  // ---- current: 3x3 jittered samples around the output pixel centre
  vec2 ip = uv * uCurSize;
  ivec2 base = ivec2(floor(ip - uJitter));
  ivec2 kmax = ivec2(uCurSize) - 1;
  vec3 sum = vec3(0.0), m1 = vec3(0.0), m2 = vec3(0.0), mn = vec3(1e9), mx = vec3(-1e9);
  vec3 ys[9]; float ts[9], ws[9];
  float d2min = 1e9, tNear = MISS, grain = 0.0;
  for (int i = 0; i < 9; i++) {
    ivec2 k = clamp(base + ivec2(i % 3 - 1, i / 3 - 1), ivec2(0), kmax);
    vec4 c = texelFetch(uCur, k, 0);
    vec3 y = toY(c.rgb);
    float t = texelFetch(uCurAux, k, 0).x;
    vec2 d = ip - (vec2(k) + 0.5 + uJitter);
    float d2 = dot(d, d);
    ys[i] = y; ts[i] = t; ws[i] = exp(-6.0 * d2);
    m1 += y; m2 += y * y; mn = min(mn, y); mx = max(mx, y);
    if (d2 < d2min) { d2min = d2; tNear = t; grain = c.a; }
  }
  // reconstruction weighted by depth similarity to the nearest sample: silhouettes stay hard edges of the surface the
  // pixel belongs to (no dark halo from background misses / other surfaces), the history anti-aliases them over frames
  vec3 sum0 = vec3(0.0);
  float wsum = 0.0;
  bool nearMiss = tNear >= MISS;
  for (int i = 0; i < 9; i++) {
    bool m = ts[i] >= MISS;
    float sim = nearMiss || m ? (m == nearMiss ? 1.0 : 0.0) : 1.0 - smoothstep(0.02, 0.06, abs(ts[i] - tNear) / max(tNear, 1e-4));
    float w = ws[i] * sim;
    sum0 += ys[i] * w; wsum += w;
  }
  vec3 cur = sum0 / max(wsum, 1e-6);
  float s = uCurSize.y / uOutRes.y;
  // ---- reprojection into the previous camera
  vec2 ndc = uv * 2.0 - 1.0;
  vec3 rd = normalize(uCamRot * vec3(ndc.x * uAspect * uTanHalfFov, ndc.y * uTanHalfFov, -1.0));
  bool miss = tNear >= MISS;
  vec3 wp = uCamPos + rd * tNear;
  vec3 pl = transpose(uPrevCamRot) * (miss ? rd : wp - uPrevCamPos);
  float dExp = miss ? MISS : length(wp - uPrevCamPos);
  vec2 puv = pl.xy / (max(-pl.z, 1e-6) * uPrevTanHalfFov * vec2(uPrevAspect, 1.0)) * 0.5 + 0.5;
  bool onScreen = pl.z < 0.0 && all(greaterThanEqual(puv, vec2(0.0))) && all(lessThanEqual(puv, vec2(1.0)));
  float alpha = 1.0;
  vec3 res = cur;
  if (uMode == 0 && onScreen) {
    // disocclusion: best match of the history's 2x2 hit distances against the expected one
    vec2 hts = vec2(textureSize(uHistAux, 0));
    ivec2 hb = ivec2(floor(puv * hts - 0.5));
    ivec2 hm = ivec2(hts) - 1;
    // (or against any of the 3x3 current samples: at a silhouette the nearest sample need not be this pixel's surface
    // when upsampling; a surface that is still in the neighbourhood is an edge, not a disocclusion -> left to the clip)
    float errE = 1e9, errN = 1e9;
    for (int j = 0; j < 4; j++) {
      float hd = texelFetch(uHistAux, clamp(hb + ivec2(j & 1, j >> 1), ivec2(0), hm), 0).x;
      bool hmiss = hd >= MISS;
      errE = min(errE, miss || hmiss ? (miss == hmiss ? 0.0 : 1.0) : abs(hd - dExp) / max(dExp, 1e-4));
      for (int i = 0; i < 9; i++) {
        bool m = ts[i] >= MISS;
        errN = min(errN, m || hmiss ? (m == hmiss ? 0.0 : 1.0) : abs(hd - ts[i]) / max(ts[i], 1e-4));
      }
    }
    errN = min(errN, errE);
    // tolerance grows with the upscale factor (the nearest sample is up to ~0.7 / s output px away on sloped surfaces).
    // disocc: the history's surface is nowhere in the neighbourhood -> rejected; edge: it is in the neighbourhood but not
    // this pixel's own surface -> tight clip and a higher current weight (anti-aliased edge, no trail)
    float lo0 = min(0.03 / s, 0.15), hi0 = min(0.12 / s, 0.35);
    // geometry changing (no motion vectors): only the pixel's own surface counts, else moving objects would keep the
    // background they uncovered (translucent objects) whenever it is still in their neighbourhood
    float disocc = smoothstep(lo0, hi0, mix(errE, errN, uClipWiden));
    float edge = smoothstep(lo0, hi0, errE);
    float motion = length((puv - uv) * uOutRes);
    float fb = uFeedback - 0.1 * clamp(motion / 48.0, 0.0, 1.0);
    float conf = exp(-2.0 * d2min / (s * s));   // nearest sample's closeness to this output pixel
    alpha = clamp((1.0 - fb) * (0.25 + 1.5 * conf), 0.0, 1.0);
    alpha = max(mix(alpha, 1.0, disocc), mix(alpha, 0.4, edge));
    vec3 mean = m1 / 9.0, sd = sqrt(max(m2 / 9.0 - mean * mean, 0.0));
    // camera-only motion with a matching depth: the history is the same surface, so the min/max box (keeps 1-px dark
    // creases the variance box would lift) grown with the upscale factor (one internal sample covers 1/s^2 output px:
    // x2 at s = 0.5, x4 at s = 0.25); geometry changing or at silhouettes: variance box within min/max
    float trust = uClipWiden * (1.0 - edge);
    vec3 lo = min(mix(max(mn, mean - 1.25 * sd), mn, trust), cur), hi = max(mix(min(mx, mean + 1.25 * sd), mx, trust), cur);
    float widen = trust * (0.25 + clamp(1.0 / s - 1.0, 0.0, 3.0));
    vec3 bc = 0.5 * (lo + hi), be = 0.5 * (hi - lo) * (1.0 + widen);
    vec3 h = clipBox(toY(histCR(puv)), bc - be, bc + be);
    res = mix(h, cur, alpha);
    // blend in linear HDR (an average in the compressed space is biased dark against the still accumulation); keep the
    // compressed-space blend where the current frame is far brighter (firefly-like highlights do not flash)
    vec3 lin = mix(fromY(h), fromY(cur), alpha);
    float k = smoothstep(0.5, 0.9, max(cur.x, h.x));
    res = mix(toY(lin), res, k);
  }
  vec3 o = fromY(res);
  if (any(isnan(o)) || any(isinf(o))) o = fromY(cur);
  fragColor = vec4(o, grain);
  fragAux = vec4(tNear, 0.0, 0.0, 1.0);
}
`;
