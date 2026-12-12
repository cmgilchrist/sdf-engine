// SDF sculptures for the splat demo. The captured room is not in this field: it is a gaussian backdrop
// composited against the raymarch's hit distance. These props are closed-form primitives only.
// sphereCenter() is the same point the shader bobs, so the page can name the pixel an occlusion test reads.
import { SDFKIT_GLSL } from '../../core/index.js';

export const SPHERE_REST = [0, 0.58, 0];
export const BOB_RATE = 0.7;

export function sphereCenter(t, amp = 0.035) {
  return [SPHERE_REST[0], SPHERE_REST[1] + Math.sin(t * BOB_RATE) * amp, SPHERE_REST[2]];
}

const GLSL = /* glsl */ `
${SDFKIT_GLSL}

vec2 map(vec3 p) {
  float lift = sin(iTime * ${BOB_RATE}) * bob;
  float ped = kit_sdCylY(p - vec3(0.0, 0.14, 0.0), 0.42, 0.14);
  float sph = kit_sdSphere(p - vec3(0.0, 0.58 + lift, 0.0), 0.30);
  float box = kit_sdRoundBox(p - vec3(1.15, 0.28, 0.45), vec3(0.26, 0.22, 0.18), 0.035);
  float tor = kit_sdTorus(p - vec3(-1.0, 0.46, -0.15), vec2(0.26, 0.07));
  float rod = kit_sdCapsule(p, vec3(-0.35, 0.06, -1.15), vec3(-0.35, 0.92, -1.2), 0.045);
  float d = ped; float id = 1.0;
  if (sph < d) { d = sph; id = 2.0; }
  if (box < d) { d = box; id = 3.0; }
  if (tor < d) { d = tor; id = 4.0; }
  if (rod < d) { d = rod; id = 5.0; }
  return vec2(d, id);
}

bool sceneBounds(vec3 ro, vec3 rd, out float t0, out float t1) {
  return engineBoxClip(ro, rd, vec3(-1.55, -0.05, -1.5), vec3(1.6, 1.2, 0.85), t0, t1);
}

void material(float id, vec3 p, vec3 n, inout Mat m) {
  m.sss = 0.0; m.emissive = vec3(0.0); m.occ = 1.0; m.bump = 0.0;
  if (id < 1.5) {
    m.albedo = vec3(0.16, 0.15, 0.14); m.roughness = 0.72; m.metal = 0.0; m.spec = 0.04;
  } else if (id < 2.5) {
    m.albedo = vec3(0.72, 0.62, 0.48); m.roughness = 0.28; m.metal = 0.0; m.spec = 0.05;
  } else if (id < 3.5) {
    m.albedo = vec3(0.55, 0.62, 0.68); m.roughness = 0.22; m.metal = 0.85; m.spec = 0.06;
  } else if (id < 4.5) {
    m.albedo = vec3(0.72, 0.38, 0.18); m.roughness = 0.32; m.metal = 0.9; m.spec = 0.05;
  } else {
    m.albedo = vec3(0.12, 0.13, 0.14); m.roughness = 0.35; m.metal = 0.7; m.spec = 0.05;
  }
}

vec3 sky(vec3 rd) { return vec3(0.015, 0.014, 0.013); }

void environment(inout Env e) {
  e.sunDir = normalize(vec3(0.42, 0.86, 0.28));
  e.sunColor = vec3(3.1, 2.85, 2.5);
  e.skyColor = vec3(0.03, 0.028, 0.025);
  e.bounceColor = vec3(0.09, 0.08, 0.07);
  e.fillDir = normalize(vec3(-0.6, 0.35, -0.4));
  e.fillColor = vec3(0.35, 0.40, 0.48);
  e.fogDensity = 0.0;
  e.shadowSoftness = 10.0;
  e.sunScatter = 0.15;
  e.rim = 0.18;
  e.grain = 0.0;
  e.vignette = 0.22;
}
`;

export default {
  schema: 'implicit.js/0.1.0',
  name: 'Splat composite',
  description: 'SDF sculptures depth-composited into a gaussian-splat room. The room is not a mesh and not an SDF.',
  units: 'm',
  params: {
    bob: { type: 'number', label: 'Bob', min: 0, max: 0.12, step: 0.005, default: 0.035 },
  },
  animations: {},
  bounds: [[-1.55, -0.05, -1.5], [1.6, 1.2, 0.85]],
  scene: {
    maxDist: 16, maxSteps: 96, shadowSteps: 32,
    exposure: 1.05, background: [0.015, 0.014, 0.013],
    aoRadius: 0.18, shadowBias: 0.006,
  },
  glsl: GLSL,
};
