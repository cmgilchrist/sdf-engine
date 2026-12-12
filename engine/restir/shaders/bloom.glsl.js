// Cheap glow for small bright emitters, between the TAA resolve and the engine's display pass (which stays unchanged):
//   BLOOM_DOWN_FRAGMENT   quarter-resolution bright pass: 4 bilinear taps (a 4x4 box of the source), soft threshold on
//                         luminance, a per-channel cap so one hot texel cannot paint the whole kernel
//   BLOOM_BLUR_FRAGMENT   separable 13-tap gaussian at quarter resolution (uDir = one texel step along the axis, scaled
//                         by the radius; bilinear taps)
//   BLOOM_ADD_FRAGMENT    source + strength * glow at output resolution; alpha (the display pass's grain weight) passes
// The source is the pre-exposed linear HDR image the display pass tonemaps, so the threshold is in display-input units
// (about 1 = paper white before the tonemap).
const HEAD = /* glsl */ `precision highp float;
out vec4 fragColor;
uniform sampler2D uSrc;
`;

export const BLOOM_DOWN_FRAGMENT = HEAD + /* glsl */ `
uniform vec2  uSrcTexel;       // 1 / source size
uniform vec2  uDstRes;
uniform vec2  uUvMax;
uniform float uThreshold;
void main() {
  vec2 uv = gl_FragCoord.xy / uDstRes;
  vec3 sum = vec3(0.0);
  for (int i = 0; i < 4; i++) {
    vec2 o = vec2(i == 0 || i == 2 ? -1.0 : 1.0, i < 2 ? -1.0 : 1.0);
    vec3 c = max(texture(uSrc, min(uv + o * uSrcTexel, uUvMax)).rgb, 0.0);
    float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c *= max(l - uThreshold, 0.0) / max(l, 1e-4);
    sum += min(c, vec3(48.0));
  }
  if (any(isnan(sum)) || any(isinf(sum))) sum = vec3(0.0);
  fragColor = vec4(sum * 0.25, 1.0);
}
`;

export const BLOOM_BLUR_FRAGMENT = HEAD + /* glsl */ `
uniform vec2 uDstRes;
uniform vec2 uDir;             // uv step between taps
void main() {
  vec2 uv = gl_FragCoord.xy / uDstRes;
  vec3 sum = vec3(0.0);
  float wsum = 0.0;
  for (int i = -6; i <= 6; i++) {
    float w = exp(-float(i * i) / 12.5);     // sigma = 2.5 taps
    sum += texture(uSrc, uv + uDir * float(i)).rgb * w;
    wsum += w;
  }
  fragColor = vec4(sum / wsum, 1.0);
}
`;

export const BLOOM_ADD_FRAGMENT = HEAD + /* glsl */ `
uniform sampler2D uGlow;
uniform vec2  uOutRes;
uniform vec2  uUvMax;
uniform float uStrength;
void main() {
  vec2 uv = gl_FragCoord.xy / uOutRes;
  vec4 a = texture(uSrc, min(uv, uUvMax));
  fragColor = vec4(a.rgb + texture(uGlow, uv).rgb * uStrength, a.a);
}
`;
