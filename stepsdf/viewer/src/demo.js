// Auto demo sequences for joint (axis) animation. Pure functions of time so the interactive viewer
// and the headless shoot (joints.mp4) play exactly the same motion.
//   makeDemo(modelId, axes) -> { name, duration (s), at(t) -> {axisName: value} }
// axes: StepSdfScene.axes entries ({name, label, type, min, max, home, continuous}).

const ease = (u) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, u)));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// piecewise timeline of eased moves: keys = [[time, value], ...] (value held after the last key)
function track(keys) {
  return (t) => {
    if (t <= keys[0][0]) return keys[0][1];
    for (let i = 1; i < keys.length; i++) {
      const [t1, v1] = keys[i], [t0, v0] = keys[i - 1];
      if (t <= t1) return v0 + (v1 - v0) * ease((t - t0) / Math.max(1e-6, t1 - t0));
    }
    return keys[keys.length - 1][1];
  };
}

// a reachable excursion for a joint: towards `frac` of the way to the upper (sign>0) or lower limit
function reach(a, frac, sign = 1) {
  if (a.continuous || (a.type === 'rotary' && a.max - a.min >= 720)) return a.home + sign * 90;
  const lim = sign > 0 ? a.max : a.min;
  return a.home + (lim - a.home) * frac;
}

function find(axes, re) { return axes.find((a) => re.test(a.name) || re.test(a.label || '')); }

function indexerDemo(axes) {
  // rotary table: 4 x 90 deg indexing steps with dwell, then continuous rotation
  const a = axes.find((x) => x.type === 'rotary') || axes[0];
  const move = 0.7, dwell = 0.55, spin = 4.6;
  const keys = [[0, a.home]];
  let t = 0.3, v = a.home;
  for (let i = 0; i < 4; i++) { keys.push([t, v]); t += move; v += 90; keys.push([t, v]); t += dwell; }
  const tIndex = t;
  const duration = tIndex + spin + 0.4;
  const idx = track(keys);
  const at = (tt) => {
    const out = {};
    for (const x of axes) out[x.name] = x.home;
    let val;
    if (tt <= tIndex) val = idx(tt);
    else { // ramp up, constant speed (1 rev / ~3 s), ramp down
      const u = Math.min(tt - tIndex, spin), acc = 0.6, w = 120; // deg/s
      const s = u < acc ? 0.5 * w / acc * u * u : u > spin - acc ? w * (spin - acc) - 0.5 * w / acc * (spin - u) ** 2 : w * (u - acc / 2);
      val = v + s;
    }
    out[a.name] = val;
    return out;
  };
  return { name: 'indexing + continuous rotation', duration, at };
}

function millDemo(axes) {
  // sequential X, Y, Z, A, C, spindle moves, then a combined 5-axis move
  const order = [/^x$|(^|[-_ ])x([-_ ]|$)|^x axis/i, /^y$|(^|[-_ ])y([-_ ]|$)|^y axis/i, /^z$|(^|[-_ ])z([-_ ]|$)|^z axis/i, /^a$|tilt|trunnion|(^|[-_ ])a([-_ ]|$)/i, /^c$|platter|rotary|(^|[-_ ])c([-_ ]|$)/i, /spindle|^s$/i];
  const seq = [];
  for (const re of order) { const a = find(axes, re); if (a && !seq.includes(a)) seq.push(a); }
  for (const a of axes) if (!seq.includes(a) && !/door/i.test(a.name)) seq.push(a); // doors: hidden in cutaway
  const per = 1.35, comb = 3.0;
  const tracks = new Map();
  seq.forEach((a, i) => {
    const t0 = 0.2 + i * per;
    const v1 = /spindle|^s$/i.test(a.name) ? a.home + 720 : reach(a, 0.75, 1);
    const v2 = /spindle|^s$/i.test(a.name) ? a.home + 720 : reach(a, 0.75, -1);
    tracks.set(a, [[t0, a.home], [t0 + per * 0.45, v1], [t0 + per, v1 === v2 ? v1 : a.home]]);
  });
  const tc = 0.2 + seq.length * per + 0.2;
  const duration = tc + comb + 0.3;
  const fns = new Map([...tracks].map(([a, k]) => [a, track(k)]));
  const at = (t) => {
    const out = {};
    for (const a of axes) {
      const f = fns.get(a);
      if (!f) { out[a.name] = a.home; continue; } // joints left out of the demo (doors) stay home
      let v = f(t);
      if (t > tc) { // combined: every joint moves at once on a smooth closed path
        const u = clamp((t - tc) / comb, 0, 1), s = Math.sin(Math.PI * u) ** 2;
        const k = seq.indexOf(a);
        const amp = (reach(a, 0.6, k % 2 ? -1 : 1) - a.home);
        // smooth closed path, starts and ends at home (sin(pi u) envelope), full amplitude mid-move
        v = /spindle|^s$/i.test(a.name) ? a.home + 720 + 1440 * u
          : a.home + amp * Math.sqrt(s) * Math.sin(2 * Math.PI * u * (1 + (k % 2) * 0.5) + 0.5 + k);
      }
      out[a.name] = v;
    }
    return out;
  };
  return { name: 'sequential axes + combined 5-axis', duration, at };
}

function genericDemo(axes) {
  // each joint in turn: home -> lower -> upper -> home
  const per = axes.length ? Math.max(2.2, Math.min(4, 10 / axes.length)) : 1;
  const fns = axes.map((a, i) => {
    const t0 = 0.2 + i * per;
    const lo = a.continuous ? a.home - 180 : a.min, hi = a.continuous ? a.home + 180 : a.max;
    const span = Math.abs(a.home - lo) + Math.abs(hi - lo) + Math.abs(hi - a.home) || 1;
    const t1 = t0 + per * Math.abs(a.home - lo) / span, t2 = t1 + per * Math.abs(hi - lo) / span;
    return track([[t0, a.home], [t1, lo], [t2, hi], [t0 + per, a.home]]);
  });
  return {
    name: 'sweep each joint', duration: 0.4 + axes.length * per,
    at: (t) => Object.fromEntries(axes.map((a, i) => [a.name, fns[i](t)])),
  };
}

export function makeDemo(modelId = '', axes = []) {
  const id = String(modelId).toLowerCase();
  if (!axes.length) return { name: 'none', duration: 1, at: () => ({}) };
  // one rotary joint: indexing + spin; X, Y and Z joints present: machine-style sequence; else sweep each joint
  if (axes.length === 1 && axes[0].type === 'rotary') return indexerDemo(axes);
  if (['x', 'y', 'z'].every((n) => axes.some((a) => a.name.toLowerCase() === n))) return millDemo(axes);
  return genericDemo(axes);
}
