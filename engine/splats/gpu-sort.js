// Optional GPU sort (?sort=gpu). WebGL2 has no compute or atomics, so this is a bitonic network of
// fragment passes over an RGBA32F buffer. The compare is the same one bitonicSort() runs on the CPU
// (sort.js): ascending when (i & k) == 0, lower key first, original index breaks ties.
// Each record is (index in r, view-z in g). Pads use a key of 1e9 and sort last; the draw count stays
// at the real splat count, so pads are never rasterized. Behind-camera splats use 1e8 and also sort
// last; the vertex shader culls them. 1M splats is 210 passes, which is not the 60 fps path — the
// worker radix sort is the default.

import { TEX_W } from './pack.js';

const VERT = /* glsl */ `precision highp float;
in vec3 position;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const KEY_FRAG = /* glsl */ `precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uData;
uniform int uCount;
uniform int uN;
uniform int uTexW;
uniform vec3 uCamPos;
uniform mat3 uCamRot;
uniform vec3 uScale;
uniform vec4 uRot;
uniform vec3 uTrans;
out vec4 fragColor;

vec4 fetchData(int t) {
  int x = t - (t / uTexW) * uTexW;
  return texelFetch(uData, ivec2(x, t / uTexW), 0);
}
vec3 quatRotate(vec4 q, vec3 v) {
  vec3 t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}
ivec2 pix(int i) { return ivec2(i - (i / uTexW) * uTexW, i / uTexW); }

void main() {
  int i = int(gl_FragCoord.y) * uTexW + int(gl_FragCoord.x);
  if (i >= uN) { fragColor = vec4(0.0); return; }
  if (i >= uCount) { fragColor = vec4(float(i), 1e9, 0.0, 1.0); return; }
  vec3 p = quatRotate(uRot, fetchData(i * 4).xyz) * uScale + uTrans;
  vec3 rel = p - uCamPos;
  float z = -dot(rel, uCamRot[2]);
  float key = (z <= 0.05 || z >= 200.0) ? 1e8 : z;
  fragColor = vec4(float(i), key, 0.0, 1.0);
}
`;

const STEP_FRAG = /* glsl */ `precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uSrc;
uniform int uN;
uniform int uTexW;
uniform int uK;
uniform int uJ;
out vec4 fragColor;
ivec2 pix(int i) { return ivec2(i - (i / uTexW) * uTexW, i / uTexW); }
void main() {
  int i = int(gl_FragCoord.y) * uTexW + int(gl_FragCoord.x);
  if (i >= uN) { fragColor = vec4(0.0); return; }
  int partner = i ^ uJ;
  vec4 a = texelFetch(uSrc, pix(i), 0);
  vec4 b = texelFetch(uSrc, pix(partner), 0);
  bool ascending = (i & uK) == 0;
  bool wantLower = (i < partner) == ascending;
  bool iIsLower = a.g < b.g || (a.g == b.g && a.r <= b.r);
  fragColor = (wantLower == iIsLower) ? a : b;
}
`;

function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function makeTarget(THREE, w, h) {
  const rt = new THREE.WebGLRenderTarget(w, h, {
    type: THREE.FloatType,
    format: THREE.RGBAFormat,
    depthBuffer: false,
    stencilBuffer: false,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    generateMipmaps: false,
  });
  rt.texture.flipY = false;
  return rt;
}

export function createGpuSorter(THREE, renderer) {
  const gl = renderer.getContext();
  const supported = !!gl.getExtension('EXT_color_buffer_float');
  if (!supported) return { supported: false, sort() { return null; }, dispose() {} };

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  const cam = new THREE.Camera();
  const keyU = {
    uData: { value: null }, uCount: { value: 0 }, uN: { value: 0 }, uTexW: { value: TEX_W },
    uCamPos: { value: new THREE.Vector3() }, uCamRot: { value: new THREE.Matrix3() },
    uScale: { value: new THREE.Vector3(1, 1, 1) }, uRot: { value: new THREE.Vector4(0, 0, 0, 1) },
    uTrans: { value: new THREE.Vector3() },
  };
  const stepU = {
    uSrc: { value: null }, uN: { value: 0 }, uTexW: { value: TEX_W }, uK: { value: 2 }, uJ: { value: 1 },
  };
  const matOpts = { glslVersion: THREE.GLSL3, vertexShader: VERT, depthTest: false, depthWrite: false, blending: THREE.NoBlending };
  const keyMat = new THREE.RawShaderMaterial({ ...matOpts, fragmentShader: KEY_FRAG, uniforms: keyU });
  const stepMat = new THREE.RawShaderMaterial({ ...matOpts, fragmentShader: STEP_FRAG, uniforms: stepU });
  const mesh = new THREE.Mesh(geo, keyMat);
  mesh.frustumCulled = false;
  const scene = new THREE.Scene();
  scene.add(mesh);

  let rtA = null, rtB = null, rh = 0, ready = false;

  function ensure(nPad) {
    const h = Math.max(1, Math.ceil(nPad / TEX_W));
    if (rtA && rh === h && ready) return true;
    rtA?.dispose();
    rtB?.dispose();
    rtA = makeTarget(THREE, TEX_W, h);
    rtB = makeTarget(THREE, TEX_W, h);
    rh = h;
    renderer.setRenderTarget(rtA);
    ready = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    renderer.setRenderTarget(null);
    return ready;
  }

  return {
    supported: true,
    // dataTex is the packed splat texture. camera is { pos, right, up, back }. transform is makeTransform().
    // Returns the order texture (index in .r, front-to-back) or null if the float target is incomplete.
    sort({ dataTex, count, transform, camera }) {
      const n = count | 0;
      if (n <= 0) return null;
      const nPad = nextPow2(n);
      if (!ensure(nPad)) return null;
      keyU.uData.value = dataTex;
      keyU.uCount.value = n;
      keyU.uN.value = nPad;
      keyU.uCamPos.value.set(camera.pos[0], camera.pos[1], camera.pos[2]);
      const r = camera.right, u = camera.up, b = camera.back;
      keyU.uCamRot.value.set(r[0], u[0], b[0], r[1], u[1], b[1], r[2], u[2], b[2]);
      keyU.uScale.value.set(transform.scale[0], transform.scale[1], transform.scale[2]);
      keyU.uRot.value.set(transform.rotation[0], transform.rotation[1], transform.rotation[2], transform.rotation[3]);
      keyU.uTrans.value.set(transform.translation[0], transform.translation[1], transform.translation[2]);
      stepU.uN.value = nPad;
      const ac = renderer.autoClear;
      renderer.autoClear = false;
      mesh.material = keyMat;
      renderer.setRenderTarget(rtA);
      renderer.render(scene, cam);
      let src = rtA, dst = rtB;
      for (let k = 2; k <= nPad; k <<= 1) {
        for (let j = k >> 1; j > 0; j >>= 1) {
          stepU.uSrc.value = src.texture;
          stepU.uK.value = k;
          stepU.uJ.value = j;
          mesh.material = stepMat;
          renderer.setRenderTarget(dst);
          renderer.render(scene, cam);
          const t = src; src = dst; dst = t;
        }
      }
      renderer.setRenderTarget(null);
      renderer.autoClear = ac;
      return src.texture;
    },
    dispose() {
      rtA?.dispose(); rtB?.dispose();
      keyMat.dispose(); stepMat.dispose(); geo.dispose();
      rtA = rtB = null;
    },
  };
}
