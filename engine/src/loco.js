// Locomotion (chase-engine system 2). The head moves in the world; the body is the head's path,
// sampled by arc length, so the skin never slides along the ground. A depth channel (0 on the
// surface, 1 buried) is stored with each sample, so a dive or an emergence stays on the segments
// that were there when the head passed. Pose layers (wave, strike, swell) are NOT stored here —
// they are summed afterwards by src/deform.js, on this path frame.
//
//   const trail = createTrail({ spacing: 0.16 });
//   trail.prefill({ x, z, heading, depth, length });
//   trail.move(x, z, depth, heading);          // call once per sim step
//   const pts = trail.samples(18, bodyLength); // tail -> head, arc-length spaced
//
// y is not stored. The caller drapes each sample with spineHeight(groundY, depth).

/** smoothstep 0..1 */
export function smooth01(t) {
  t = Math.min(1, Math.max(0, t));
  return t * t * (3 - 2 * t);
}

/**
 * Centreline height. depth 0 = belly just in the sand, depth 1 = fully buried.
 * Mid-transition gets an arch (the emerge / dive curve) of `arch` metres.
 */
export function spineHeight(ground, depth, arch = 2.4, bury = 1.05) {
  const d = Math.min(1, Math.max(0, depth));
  const u = smooth01(d);
  const surface = ground + 0.06;
  const buried = ground - bury;
  const lift = Math.sin(Math.PI * (1 - d)) * arch;
  return surface * (1 - u) + buried * u + lift;
}

/**
 * Head-history trail. Samples are plain data ({ x, z, depth, dist, heading }).
 * `head` is the live tip and is ahead of the last dropped sample.
 */
export function createTrail({ spacing = 0.16, keep = 28 } = {}) {
  let samples = [];
  let head = { x: 0, z: 0, depth: 1, dist: 0, heading: 0 };

  function prefill({ x, z, heading, depth = 1, length = 12 }) {
    const n = Math.max(2, Math.ceil(length / spacing));
    const dx = Math.cos(heading), dz = Math.sin(heading);
    samples = [];
    for (let i = n; i >= 1; i--) {
      samples.push({
        x: x - dx * i * spacing,
        z: z - dz * i * spacing,
        depth, heading, dist: (n - i) * spacing,
      });
    }
    head = { x, z, depth, heading, dist: n * spacing };
  }

  function move(x, z, depth, heading) {
    const ds = Math.hypot(x - head.x, z - head.z);
    head = { x, z, depth, heading, dist: head.dist + ds };
    const last = samples[samples.length - 1];
    if (!last || head.dist - last.dist >= spacing) samples.push({ x, z, depth, heading, dist: head.dist });
    const tail = head.dist - keep;
    while (samples.length > 2 && samples[1].dist < tail) samples.shift();
  }

  /** Point `back` metres behind the head (0 = the head). */
  function at(back) {
    const target = head.dist - Math.max(0, back);
    if (target >= head.dist - 1e-6) return { ...head };
    const first = samples[0];
    if (!first || target <= first.dist) {
      const extra = (first ? first.dist : 0) - target;
      const h = first ? first.heading : head.heading;
      const base = first || head;
      return {
        x: base.x - Math.cos(h) * extra,
        z: base.z - Math.sin(h) * extra,
        depth: base.depth, heading: h, dist: target,
      };
    }
    // last sample at or before target, then the head
    let lo = 0, hi = samples.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (samples[m].dist <= target) lo = m; else hi = m - 1;
    }
    const a = samples[lo];
    const b = lo + 1 < samples.length ? samples[lo + 1] : head;
    const span = b.dist - a.dist || 1;
    const u = Math.min(1, Math.max(0, (target - a.dist) / span));
    return {
      x: a.x + (b.x - a.x) * u,
      z: a.z + (b.z - a.z) * u,
      depth: a.depth + (b.depth - a.depth) * u,
      heading: a.heading + (b.heading - a.heading) * u,
      dist: target,
    };
  }

  /** n points, tail (i = 0) -> head (i = n-1), covering `length` metres of arc. */
  function polyline(n, length) {
    const pts = new Array(n);
    for (let i = 0; i < n; i++) {
      const back = length * (1 - (n === 1 ? 0 : i / (n - 1)));
      const p = at(back);
      const arc = n === 1 ? 1 : i / (n - 1);
      pts[i] = { x: p.x, z: p.z, depth: p.depth, heading: p.heading, arc, back };
    }
    return pts;
  }

  return {
    prefill, move, at, polyline,
    get head() { return head; },
    get samples() { return samples; },
    snapshot() { return { samples: samples.map((s) => ({ ...s })), head: { ...head } }; },
    restore(s) {
      samples = s.samples.map((p) => ({ ...p }));
      head = { ...s.head };
    },
  };
}

/** Horizontal unit forward from a heading (0 = +X, radians). */
export function headingDir(heading) {
  return [Math.cos(heading), 0, Math.sin(heading)];
}
