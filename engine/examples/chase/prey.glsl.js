// Desert ungulate (oryx / gazelle). Local +Z forward, +Y up, hooves on y = 0.
// Muzzle capsule (0, 0.96, 0.78) -> (0, 0.90, 0.96), r 0.042. Tip = end + unit direction * r.
export const PREY_NOSE = [0, 0.887, 1.000];

export const PREY_GLSL = /* glsl */ `
float chTargetShadow(vec3 p) {
  return min(wpEllipsoid(p - vec3(0.0, 0.78, 0.0), vec3(0.28, 0.30, 0.70)),
             wpCapsule(p, vec3(0.0, 0.26, -0.34), vec3(0.0, 0.26, 0.36), 0.30));
}
vec2 chTarget(vec3 p) {
  float chest  = wpEllipsoid(p - vec3(0.0, 0.795, 0.26), vec3(0.205, 0.160, 0.200));
  float barrel = wpEllipsoid(p - vec3(0.0, 0.785, 0.00), vec3(0.175, 0.165, 0.240));
  float rump   = wpEllipsoid(p - vec3(0.0, 0.775, -0.26), vec3(0.168, 0.155, 0.190));
  float torso  = kit_smin(chest, barrel, 0.10);
  torso = kit_smin(torso, rump, 0.10);

  float neck   = wpCapsule(p, vec3(0.0, 0.90, 0.40), vec3(0.0, 1.02, 0.64), 0.068);
  float skull  = wpEllipsoid(p - vec3(0.0, 1.00, 0.72), vec3(0.090, 0.080, 0.120));
  float muzzle = wpCapsule(p, vec3(0.0, 0.96, 0.78), vec3(0.0, 0.90, 0.96), 0.042);
  float head   = kit_smin(neck, skull, 0.08);
  head = kit_smin(head, muzzle, 0.06);

  float earL = wpEllipsoid(p - vec3(-0.058, 1.16, 0.66), vec3(0.024, 0.110, 0.032));
  float earR = wpEllipsoid(p - vec3( 0.058, 1.16, 0.66), vec3(0.024, 0.110, 0.032));

  float tailA = wpCapsule(p, vec3(0.0, 0.86, -0.40), vec3(0.0, 0.74, -0.58), 0.042);
  float tailB = wpCapsule(p, vec3(0.0, 0.74, -0.56), vec3(0.0, 0.64, -0.74), 0.018);
  float tuft  = wpEllipsoid(p - vec3(0.0, 0.62, -0.76), vec3(0.034, 0.028, 0.036));
  float tail  = kit_smin(tailA, tailB, 0.06);
  tail = kit_smin(tail, tuft, 0.05);

  float body = kit_smin(torso, head, 0.10);
  body = kit_smin(body, tail, 0.08);

  float legs = 1000.0;
  for (int i = ENGINE_ZERO; i < 4; i++) {
    float sx = (i & 1) == 0 ? -0.11 : 0.11;
    float sz = i < 2 ? 0.24 : -0.26;
    float sw = 0.16 * sin(chGait + float(i) * 1.57);
    vec3 hip  = vec3(sx, 0.62, sz);
    vec3 knee = vec3(sx, 0.34, sz + sw * 0.35);
    vec3 fet  = vec3(sx, 0.07, sz + sw);
    float thigh  = wpCapsule(p, hip, knee, 0.048);
    float cannon = wpCapsule(p, knee, fet, 0.026);
    float hoof   = wpEllipsoid(p - vec3(sx, 0.030, sz + sw), vec3(0.032, 0.026, 0.042));
    legs = min(legs, min(kit_smin(thigh, cannon, 0.06), hoof));
  }
  float d = kit_smin(body, legs, 0.05);
  d = min(d, min(earL, earR));
  return vec2(d, 3.0);
}
`;
