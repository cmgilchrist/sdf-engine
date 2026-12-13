// Screen-space EWA splats. Each gaussian is one quad (two triangles) in pixel space — the standard
// 3DGS raster, not a mesh of the scene. The SDF scene is never rasterized; its linear colour and hit
// distance come from the raymarch (depthExport). Fragments behind that hit are discarded, then the
// surviving splats are accumulated front-to-back and composited over the SDF colour.
// The covariance math matches engine/splats/project.js.
//
// Precision: GLSL ES gives sampler2D a default precision of lowp, and `precision highp float` does not
// change it. A GPU that honours relaxed precision (seen on an NVIDIA RTX PRO 4000 Blackwell Laptop GPU through ANGLE Vulkan) then returns
// float texels at 16 bits, which rounds a splat index above 2048 to a neighbour. Every shader here
// declares `precision highp sampler2D`, and the sort order is an integer vertex attribute, so an index
// never passes through a float texel on the default path.

import { TONEMAP_GLSL } from '../materials/tonemap.glsl.js';

export const SPLAT_VERT = /* glsl */ `precision highp float;
precision highp int;
precision highp sampler2D;

in vec3 position;
// Sorted splat index, one per instance (integer attribute). uOrderTex = 1 reads the GPU sort's
// texture instead.
in uint splatIndex;

uniform sampler2D uData;
uniform sampler2D uOrder;
uniform sampler2D uSh;
uniform int uCount;
uniform int uOrderTex;
uniform int uTexW;
uniform int uShDegree;
uniform int uShTexels;
uniform vec3 uCamPos;
uniform mat3 uCamRot;
uniform float uTanHalfFov;
uniform float uAspect;
uniform vec2 uRes;
uniform vec3 uScale;
uniform vec4 uRot;
uniform vec3 uTrans;
uniform float uSigma;
uniform float uMaxRadius;
uniform float uLowPass;
uniform float uNear;
uniform float uNearFade;
#ifdef PROBE
// Self-check: instance k writes what this stage computed into pixel k of a small float target.
uniform int uProbeW;
flat out vec4 vProbe;
vec4 probeCell() {
  int k = gl_InstanceID;
  vec2 c = vec2(float(k - (k / uProbeW) * uProbeW), float(k / uProbeW)) + 0.5 + position.xy * 0.5;
  return vec4(c / float(uProbeW) * 2.0 - 1.0, 0.0, 1.0);
}
#define CULL { gl_Position = probeCell(); return; }
#else
#define CULL { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
#endif

flat out vec3 vColor;
flat out float vOpacity;
flat out float vEdge;
flat out float vZ;
out vec2 vUv;

vec4 fetchData(int t) {
  int x = t - (t / uTexW) * uTexW;
  return texelFetch(uData, ivec2(x, t / uTexW), 0);
}
vec4 fetchSh(int t) {
  int x = t - (t / uTexW) * uTexW;
  return texelFetch(uSh, ivec2(x, t / uTexW), 0);
}
vec3 quatRotate(vec4 q, vec3 v) {
  vec3 t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}
vec4 quatMul(vec4 a, vec4 b) {
  return vec4(
    a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z);
}
vec3 shRest(int splat, int coeff) {
  return fetchSh(splat * uShTexels + coeff).rgb;
}
vec3 shade(int idx, vec3 base, vec3 dir) {
  vec3 color = base;
  if (uShDegree > 0) {
    float x = dir.x, y = dir.y, z = dir.z;
    const float C1 = 0.4886025119029199;
    color += C1 * (-y * shRest(idx, 0) + z * shRest(idx, 1) - x * shRest(idx, 2));
    if (uShDegree > 1) {
      float xx = x * x, yy = y * y, zz = z * z, xy = x * y, yz = y * z, xz = x * z;
      color += 1.0925484305920792 * xy * shRest(idx, 3);
      color += -1.0925484305920792 * yz * shRest(idx, 4);
      color += 0.31539156525252005 * (2.0 * zz - xx - yy) * shRest(idx, 5);
      color += -1.0925484305920792 * xz * shRest(idx, 6);
      color += 0.5462742152960396 * (xx - yy) * shRest(idx, 7);
      if (uShDegree > 2) {
        color += -0.5900435899266435 * y * (3.0 * xx - yy) * shRest(idx, 8);
        color += 2.890611442640554 * xy * z * shRest(idx, 9);
        color += -0.4570457994644658 * y * (4.0 * zz - xx - yy) * shRest(idx, 10);
        color += 0.3731763325901154 * z * (2.0 * zz - 3.0 * xx - 3.0 * yy) * shRest(idx, 11);
        color += -0.4570457994644658 * x * (4.0 * zz - xx - yy) * shRest(idx, 12);
        color += 1.445305721320277 * z * (xx - yy) * shRest(idx, 13);
        color += -0.5900435899266435 * x * (xx - 3.0 * yy) * shRest(idx, 14);
      }
    }
  }
  return max(color, vec3(0.0));
}

void main() {
  int inst = gl_InstanceID;
  if (inst >= uCount) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  int idx = int(splatIndex);
  if (uOrderTex == 1) {
    int ox = inst - (inst / uTexW) * uTexW;
    idx = int(texelFetch(uOrder, ivec2(ox, inst / uTexW), 0).r + 0.5);
  }
  int base = idx * 4;
  vec4 p0 = fetchData(base);
  vec4 p1 = fetchData(base + 1);
  vec4 p2 = fetchData(base + 2);
  vec4 p3 = fetchData(base + 3);
  vec3 pos = quatRotate(uRot, p0.xyz) * uScale + uTrans;
  vec3 scl = max(abs(p1.xyz), vec3(1e-6));
  vec4 q = quatMul(uRot, normalize(p2));
  float opacity = p0.w;
#ifdef PROBE
  vProbe = vec4(float(idx), 0.0, p0.x + p0.y + p0.z, opacity);
#endif
  vec3 rel = pos - uCamPos;
  vec3 right = uCamRot[0];
  vec3 up = uCamRot[1];
  vec3 back = uCamRot[2];
  float x = dot(rel, right);
  float y = dot(rel, up);
  float z = -dot(rel, back);
  // Near clip, then a fade up to uNearFade: the projection below is a linearisation about the
  // centre, and it is wrong for a gaussian the camera is almost inside.
  if (z < uNear) CULL
  opacity *= smoothstep(uNear, uNearFade, z);
  if (opacity < 1.0 / 255.0) CULL
  vec3 ax = quatRotate(q, vec3(scl.x, 0.0, 0.0)) * uScale;
  vec3 ay = quatRotate(q, vec3(0.0, scl.y, 0.0)) * uScale;
  vec3 az = quatRotate(q, vec3(0.0, 0.0, scl.z)) * uScale;
  vec3 vx = vec3(dot(ax, right), dot(ax, up), -dot(ax, back));
  vec3 vy = vec3(dot(ay, right), dot(ay, up), -dot(ay, back));
  vec3 vz = vec3(dot(az, right), dot(az, up), -dot(az, back));
  float s00 = vx.x * vx.x + vy.x * vy.x + vz.x * vz.x;
  float s01 = vx.x * vx.y + vy.x * vy.y + vz.x * vz.y;
  float s02 = vx.x * vx.z + vy.x * vy.z + vz.x * vz.z;
  float s11 = vx.y * vx.y + vy.y * vy.y + vz.y * vz.y;
  float s12 = vx.y * vx.z + vy.y * vy.z + vz.y * vz.z;
  float s22 = vx.z * vx.z + vy.z * vy.z + vz.z * vz.z;
  float fx = uRes.y / (2.0 * uTanHalfFov);
  float invZ = 1.0 / z;
  float invZ2 = invZ * invZ;
  float j00 = fx * invZ;
  // Guard band of the reference rasteriser: the Jacobian is taken no further than 1.3x the frustum.
  float limX = 1.3 * uAspect * uTanHalfFov;
  float limY = 1.3 * uTanHalfFov;
  float jx = clamp(x * invZ, -limX, limX) * z;
  float jy = clamp(y * invZ, -limY, limY) * z;
  float j02 = -fx * jx * invZ2;
  float j11 = fx * invZ;
  float j12 = -fx * jy * invZ2;
  float r0c0 = j00 * s00 + j02 * s02;
  float r0c1 = j00 * s01 + j02 * s12;
  float r0c2 = j00 * s02 + j02 * s22;
  float r1c1 = j11 * s11 + j12 * s12;
  float r1c2 = j11 * s12 + j12 * s22;
  float a = r0c0 * j00 + r0c2 * j02 + uLowPass;
  float b = r0c1 * j11 + r0c2 * j12;
  float c = r1c1 * j11 + r1c2 * j12 + uLowPass;
  float det = a * c - b * b;
  if (det <= 1e-6) CULL
  // Eigen-decomposition of the 2D covariance. The quad is laid along the two axes and reaches the
  // radius where alpha falls to 1/255, so its edge never cuts the gaussian. A footprint over
  // uMaxRadius has its eigenvalues clamped: it is drawn as a smaller gaussian, not a cropped one.
  float mid = 0.5 * (a + c);
  float dev = length(vec2(0.5 * (a - c), b));
  float l1 = mid + dev;
  float l2 = max(mid - dev, 0.1);
  vec2 v1 = abs(b) > 1e-6 * l1 ? normalize(vec2(b, l1 - a)) : (a >= c ? vec2(1.0, 0.0) : vec2(0.0, 1.0));
  vec2 v2 = vec2(-v1.y, v1.x);
  float full = sqrt(2.0 * log(255.0 * opacity));
  float k = min(uSigma, full);
  float sMax = uMaxRadius / uSigma;
  float s1 = min(sqrt(l1), sMax);
  float s2 = min(sqrt(l2), sMax);
  float radius = k * s1;
  if (radius < 0.2) CULL
  float px = (x * invZ / (uAspect * uTanHalfFov) * 0.5 + 0.5) * uRes.x;
  float py = (y * invZ / uTanHalfFov * 0.5 + 0.5) * uRes.y;
  vec2 pix = vec2(px, py) + position.x * k * s1 * v1 + position.y * k * s2 * v2;
  gl_Position = vec4(pix.x / uRes.x * 2.0 - 1.0, pix.y / uRes.y * 2.0 - 1.0, 0.0, 1.0);
  vUv = position.xy * k;
  // A preset whose uSigma stops short of the 1/255 radius ramps to zero at its edge instead of stepping.
  vEdge = k < full ? exp(-0.5 * k * k) : 0.0;
  vOpacity = opacity;
  vZ = z;
  vColor = shade(idx, p3.rgb, normalize(rel));
#ifdef PROBE
  vProbe.y = radius;
  gl_Position = probeCell();
#endif
}
`;

export const SPLAT_FRAG = /* glsl */ `precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uDepth;
uniform vec3 uCamPos;
uniform mat3 uCamRot;
uniform float uTanHalfFov;
uniform float uAspect;
uniform vec2 uFull;
uniform vec2 uView;
uniform float uDepthBias;
uniform float uDepthSlope;
uniform float uExposure;

flat in vec3 vColor;
flat in float vOpacity;
flat in float vEdge;
flat in float vZ;
in vec2 vUv;
out vec4 fragColor;
#ifdef PROBE
flat in vec4 vProbe;
#endif

void main() {
#ifdef PROBE
  fragColor = vProbe;
  return;
#endif
  // vUv is the offset from the centre in standard deviations, so this is exp(-0.5 d^2) exactly.
  float alpha = vOpacity * max(exp(-0.5 * dot(vUv, vUv)) - vEdge, 0.0) / (1.0 - vEdge);
  if (alpha < 1.0 / 255.0) discard;
  vec2 fc = gl_FragCoord.xy;
  vec2 dp = clamp(fc * uView / uFull, vec2(0.0), uView - 1.0);
  float sdfT = texelFetch(uDepth, ivec2(dp), 0).r;
  vec2 ndc = fc / uFull * 2.0 - 1.0;
  vec3 rd = normalize(uCamRot * vec3(ndc.x * uAspect * uTanHalfFov, ndc.y * uTanHalfFov, -1.0));
  vec3 fwd = -uCamRot[2];
  float tSplat = vZ / max(dot(rd, fwd), 1e-4);
  if (sdfT < 29000.0 && tSplat > sdfT * (1.0 + uDepthSlope) + uDepthBias) discard;
  fragColor = vec4(vColor * (alpha * uExposure), alpha);
}
`;

export const COMBINE_VERT = /* glsl */ `precision highp float;
in vec3 position;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

export const COMBINE_FRAG = /* glsl */ `precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uSplat;
uniform sampler2D uSdf;
uniform vec2 uFull;
uniform vec2 uView;
uniform int uTonemap;
uniform float uVignette;
uniform float uGrainSeed;
out vec4 fragColor;
${TONEMAP_GLSL}
float h12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
void main() {
  ivec2 sp = ivec2(gl_FragCoord.xy);
  vec4 s = texelFetch(uSplat, sp, 0);
  vec2 dp = clamp(gl_FragCoord.xy * uView / uFull, vec2(0.0), uView - 1.0);
  vec4 sdf = texelFetch(uSdf, ivec2(dp), 0);
  float a = clamp(s.a, 0.0, 1.0);
  vec3 lin = s.rgb + sdf.rgb * (1.0 - a);
  if (uVignette > 0.0) {
    vec2 q = gl_FragCoord.xy / uFull;
    float vig = pow(16.0 * q.x * q.y * (1.0 - q.x) * (1.0 - q.y), 0.25);
    lin = s.rgb * mix(1.0, vig, clamp(uVignette, 0.0, 1.0)) + sdf.rgb * (1.0 - a);
  }
  vec3 c = uTonemap == 1 ? pbrNeutral(max(lin, 0.0)) : aces(max(lin, 0.0));
  c = pow(c, vec3(1.0 / 2.2));
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float g = h12(gl_FragCoord.xy + fract(uGrainSeed * 0.6180339) * 1000.0) + h12(gl_FragCoord.xy * 1.731 + fract(uGrainSeed * 0.381966) * 1000.0) - 1.0;
  c += g * clamp(sdf.a, 0.0, 1.0) * (0.15 + 1.6 * l * (1.0 - l));
  float d = h12(gl_FragCoord.xy + 71.3 + uGrainSeed) + h12(gl_FragCoord.xy * 0.913 + 13.7 + uGrainSeed) - 1.0;
  c += d / 255.0;
  fragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
`;
