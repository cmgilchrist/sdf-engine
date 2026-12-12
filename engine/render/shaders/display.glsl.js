// Display (resolve) pass: Catmull-Rom upscale of the internal viewport, tonemap (engine/materials), gamma, grain, dither.

export const DISPLAY_HEAD_GLSL = /* glsl */ `
precision highp float;
uniform sampler2D uAccum;
uniform vec2 uUvScale;     // internal viewport / target size
uniform vec2 uUvMax;       // clamp to avoid bleeding past the internal viewport
uniform vec2 uOutRes;
uniform float uGrainSeed;
uniform int uTonemap;      // 0 ACES fitted (default), 1 Khronos PBR Neutral (the GSL viewer's)
out vec4 fragColor;
float h12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
// Catmull-Rom bicubic in 9 bilinear taps (after Jimenez / TheRealMJP). Tap positions are clamped to the internal
// viewport (texel centres 0.5 .. uUvMax) so nothing outside it bleeds in; the result is clamped to the 2x2 texel
// neighbourhood (no negative-lobe ringing around bright HDR highlights).
vec4 catmullRom(vec2 uv) {
  vec2 ts = vec2(textureSize(uAccum, 0));
  vec2 lo = 0.5 / ts;
  vec2 sp = uv * ts;
  vec2 t1 = floor(sp - 0.5) + 0.5;
  vec2 f = sp - t1;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 p0 = clamp((t1 - 1.0) / ts, lo, uUvMax);
  vec2 p3 = clamp((t1 + 2.0) / ts, lo, uUvMax);
  vec2 p12 = clamp((t1 + w2 / w12) / ts, lo, uUvMax);
  vec4 r = (texture(uAccum, vec2(p0.x, p0.y)) * w0.x + texture(uAccum, vec2(p12.x, p0.y)) * w12.x + texture(uAccum, vec2(p3.x, p0.y)) * w3.x) * w0.y
         + (texture(uAccum, vec2(p0.x, p12.y)) * w0.x + texture(uAccum, vec2(p12.x, p12.y)) * w12.x + texture(uAccum, vec2(p3.x, p12.y)) * w3.x) * w12.y
         + (texture(uAccum, vec2(p0.x, p3.y)) * w0.x + texture(uAccum, vec2(p12.x, p3.y)) * w12.x + texture(uAccum, vec2(p3.x, p3.y)) * w3.x) * w3.y;
  ivec2 mx = ivec2(uUvMax * ts);   // last texel of the internal viewport
  ivec2 b = clamp(ivec2(t1 - 0.5), ivec2(0), mx);
  ivec2 b1 = min(b + 1, mx);
  vec4 c00 = texelFetch(uAccum, b, 0), c10 = texelFetch(uAccum, ivec2(b1.x, b.y), 0);
  vec4 c01 = texelFetch(uAccum, ivec2(b.x, b1.y), 0), c11 = texelFetch(uAccum, b1, 0);
  return clamp(r, min(min(c00, c10), min(c01, c11)), max(max(c00, c10), max(c01, c11)));
}
`;

export const DISPLAY_MAIN_GLSL = /* glsl */ `
void main() {
  vec2 uv = gl_FragCoord.xy / uOutRes * uUvScale;
  // reduced internal resolution (adaptive scale while moving): Catmull-Rom upscale, else a plain 1:1 fetch
  vec4 a = (uUvScale.x < 0.999 || uUvScale.y < 0.999) ? catmullRom(uv) : texture(uAccum, min(uv, uUvMax));
  if (uGrainSeed < -1e8) { fragColor = vec4(clamp(a.rgb / 510.0, 0.0, 1.0), 1.0); return; }   // debug counter (ENGINE_COUNT)
  vec3 c = uTonemap == 1 ? pbrNeutral(max(a.rgb, 0.0)) : aces(max(a.rgb, 0.0));
  c = pow(c, vec3(1.0 / 2.2));
  // film grain: luminance-weighted, strongest in mid-tones
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float g = h12(gl_FragCoord.xy + fract(uGrainSeed * 0.6180339) * 1000.0) + h12(gl_FragCoord.xy * 1.731 + fract(uGrainSeed * 0.381966) * 1000.0) - 1.0;
  c += g * clamp(a.a, 0.0, 1.0) * (0.15 + 1.6 * l * (1.0 - l));
  // triangular dither (1 LSB of 8-bit) to kill banding
  float d = h12(gl_FragCoord.xy + 71.3 + uGrainSeed) + h12(gl_FragCoord.xy * 0.913 + 13.7 + uGrainSeed) - 1.0;
  c += d / 255.0;
  fragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
`;
