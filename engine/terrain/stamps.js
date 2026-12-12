// Displacement stamps for engine/terrain (createTerrain().stamp / add). Pure kernels, deterministic.
// Kernel = fn(dx, dz, r01, hOld, hBase) -> new total height, with fn.radius as the default stamp radius.
// dx, dz: sample offset from the stamp centre (m); r01 = distance / radius; hOld = current total height; hBase = base height.
// These are idempotent (max / min against a target surface), so stamping every frame along a path does not pile up.
const smooth01 = (x) => { x = Math.min(1, Math.max(0, x)); return x * x * (3 - 2 * x); };
const kernel = (radius, fn) => Object.assign(fn, { radius });

// raised dome of `height` m above the base; never lowers the ground. Smooth (C1) at the rim.
// mound(...).dh(dx, dz, r01) is the bare bump for add(): a TRAVELLING mound that leaves no ridge is
//   terrain.add(xPrev, zPrev, r, (a, b, c) => -m.dh(a, b, c)); terrain.add(x, z, r, m.dh);
export function mound(radius, height) {
  const dh = (dx, dz, r01) => { const w = 1 - r01 * r01; return height * w * w; };
  return Object.assign(kernel(radius, (dx, dz, r01, hOld, hBase) => Math.max(hOld, hBase + dh(dx, dz, r01))), { dh });
}
// trench along (dirX, dirZ): parabolic section `width` m half-width, `depth` m below the base, low berms (0.3 depth)
// beside it, rounded ends. Blends toward the trench with a smooth weight (no cliffs into raised ground), only lowers
// inside, only raises on the berms.
export function furrow(dirX, dirZ, width, depth) {
  const L = Math.hypot(dirX, dirZ) || 1, nx = -dirZ / L, nz = dirX / L;
  return kernel(width * 2, (dx, dz, r01, hOld, hBase) => {
    const l = Math.abs(dx * nx + dz * nz) / width;
    const end = 1 - smooth01((r01 - 0.5) / 0.5);
    const wIn = (1 - smooth01((l - 0.5) / 0.9)) * end;               // 1 in the trench, 0 past 1.4 widths
    const dug = hOld + (hBase - depth * Math.max(0, 1 - l * l) - hOld) * wIn;
    const b = Math.max(0, 1 - Math.abs(l - 1.35) / 0.55);
    const berm = hBase + 0.3 * depth * b * b * (3 - 2 * b) * end;
    const v = Math.min(hOld, dug);
    return berm > v ? v + (berm - v) * b : v;                           // raise toward the berm, weight b
  });
}
// impact / eruption crater: bowl `depth` m deep at the centre, 0 at 0.75 radius, rim `rim` m high at ~0.8 radius, fading to 0 at the radius;
// blended with a smooth weight like furrow()
export function crater(radius, depth, rim) {
  return kernel(radius, (dx, dz, r01, hOld, hBase) => {
    const bowl = -depth * Math.max(0, 1 - (r01 / 0.75) ** 2);
    const t = (r01 - 0.8) / (r01 < 0.8 ? 0.15 : 0.2);
    const ring = rim * Math.exp(-t * t * 2.5) * (1 - smooth01((r01 - 0.8) / 0.2));
    const w = 1 - smooth01((r01 - 0.6) / 0.4);
    const target = hBase + bowl + ring;
    const v = hOld + (target - hOld) * w;
    return bowl + ring < 0 ? Math.min(hOld, v) : Math.max(hOld, v);
  });
}

// water / sand splash: a shallow dish `depth` m deep with a thin raised lip (`rim` m at ~0.85 radius) and one outer ripple
// ring (`ripple` m at ~0.55 of the way out, 0 by default). Same smooth blend as crater(); never cliffs into raised ground.
export function splash(radius, depth, rim, ripple = 0) {
  return kernel(radius, (dx, dz, r01, hOld, hBase) => {
    const dish = -depth * Math.max(0, 1 - (r01 / 0.7) ** 2) ** 2;
    const lt = (r01 - 0.85) / 0.08;
    const lip = rim * Math.exp(-lt * lt);
    const rt = (r01 - 0.55) / 0.06;
    const ring = ripple * Math.exp(-rt * rt) * (r01 > 0.7 ? 0 : 1);
    const w = 1 - smooth01((r01 - 0.75) / 0.25);
    const target = hBase + dish + lip + ring;
    return hOld + (target - hOld) * w;
  });
}
