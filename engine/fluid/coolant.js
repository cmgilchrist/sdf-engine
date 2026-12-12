// Coolant preset: a generic machine-coolant layer on top of a generic particle fluid. It maps
// machine-tool coolant concepts onto fluid emitters and owns no simulation or rendering state.
//
//   nozzles      attachments to ANY link of a KinematicChain (they ride the spindle head) aimed at the
//                tool tip ('auto') or along a fixed link-local vector
//   flood        M08 on / M09 off (M09 closes every coolant valve, through-spindle included)
//   TSC          through-spindle coolant, M88 on / M89 off: exits at the tool tip along the tool axis
//   pressure     per-nozzle pressure (bar) + flow (L/min) -> exit speed + emission rate
//                (Bernoulli: v = cd * sqrt(2 dp / rho); continuity: A = Q / v)
//   fluid        'emulsion' (milky, water-like) | 'oil' (amber, viscous) | custom object: physical
//                properties plus the appearance blocks a fluid renderer consumes (`water`, `film`)
//
//   const coolant = createCoolant({ chain, nozzles, toolTip, tsc, fluid: 'emulsion', particleVolume });
//   coolant.mcode('M08');                  // or setFlood(true) / setProgramState({ flood: true })
//   chain.update(); coolant.update(dt);    // per frame: kinematics first, then the valve ramps
//   for (const e of coolant.emitters()) fluid.emit(e);
//
// Units: SI (m, m/s, m3/s, rad). The chain may be in other units (the JSON mirror is in mm): pass
// `worldScale` = metres per chain unit (0.001 for mm) and positions come out in metres. `pos` values
// (nozzles, tool tip) are in chain units; `aimOffset` is in output (scaled world) units.
//
// emitters() runs every frame and REUSES its returned array and emitter objects: copy what you keep.
// No renderer dependency (runs in pages, workers and node).

export const COOLANT_FLUIDS = {
  emulsion: {
    label: 'Emulsion (water-miscible)',
    density: 1000, // kg/m3
    viscosity: 0.0013, // Pa s
    surfaceTension: 0.035, // N/m (surfactants: about half of water)
    water: {
      ior: 1.34,
      absorption: [4, 2, 1.5], // 1/m
      scattering: 260, // 1/m, milky
      phase: 0.65, // mostly forward scattering: see-through extinction 260 * 0.35 = 91 1/m (translucent in mm, milky in cm)
      albedo: [0.86, 0.92, 0.97], // single-scatter albedo: slightly blue white
      roughness: 0.025,
      foamColor: [0.95, 0.97, 0.98],
      foam: 0.2,
    },
    film: { tint: [0.9, 0.95, 0.93], darken: 0.22, gloss: 0.8, milk: 0.3, mobility: 1.0 },
  },
  oil: {
    label: 'Straight oil',
    density: 870,
    viscosity: 0.03,
    surfaceTension: 0.03,
    water: {
      ior: 1.47,
      absorption: [8, 30, 110], // 1/m: warm tint at 5 mm, deep amber at 2-3 cm
      scattering: 0.5,
      phase: 0,
      albedo: [1.0, 0.9, 0.6],
      roughness: 0.02,
      foamColor: [0.95, 0.9, 0.75],
      foam: 0.15,
    },
    film: { tint: [0.85, 0.62, 0.25], darken: 0.3, gloss: 0.9, milk: 0.06, mobility: 0.35 },
  },
};

const BAR = 1e5; // Pa
const LPM = 1e-3 / 60; // m3/s per L/min
const TIP_CLEARANCE = 0.001; // m: the TSC emitter sits this far beyond the tool tip
const DEFAULT_SPREAD = 0.03; // rad

const posNum = (v, what) => {
  if (!(typeof v === 'number' && Number.isFinite(v) && v > 0)) throw new Error(`coolant: ${what} must be a positive number (got ${v})`);
  return v;
};

/**
 * Bernoulli nozzle: v = cd * sqrt(2 dp / rho); continuity A = Q / v; diameter = 2 sqrt(A / pi).
 * @returns {{speed:number, area:number, diameter:number, flow:number}}  m/s, m2, m, m3/s
 */
export function nozzleExit({ pressureBar, flowLpm, density = 1000, cd = 0.9 } = {}) {
  posNum(pressureBar, 'pressureBar');
  posNum(flowLpm, 'flowLpm');
  posNum(density, 'density');
  posNum(cd, 'cd');
  const speed = cd * Math.sqrt((2 * pressureBar * BAR) / density);
  const flow = flowLpm * LPM;
  const area = flow / speed;
  return { speed, area, diameter: 2 * Math.sqrt(area / Math.PI), flow };
}

const vec3 = (v, what, fallback) => {
  if (v == null && fallback) return fallback.slice();
  if (!v || v.length !== 3 || !(Number.isFinite(+v[0]) && Number.isFinite(+v[1]) && Number.isFinite(+v[2]))) {
    throw new Error(`coolant: ${what} must be [x, y, z] (got ${JSON.stringify(v)})`);
  }
  return [+v[0], +v[1], +v[2]];
};

const unit3 = (v, what) => {
  const a = vec3(v, what);
  const l = Math.hypot(a[0], a[1], a[2]);
  if (!(l > 1e-12)) throw new Error(`coolant: ${what} has zero length`);
  return [a[0] / l, a[1] / l, a[2] / l];
};

/**
 * @param {object} cfg  see the header; additionally `worldScale` (metres per chain unit, default 1)
 */
export function createCoolant({
  chain = null,
  nozzles = [],
  toolTip = null,
  tsc = null,
  fluid = 'emulsion',
  velocityScale = 1, // visual scale on the physical exit speed: lets a coarse sim grid resolve the jets
  maxSpeed = Infinity, // m/s clamp after scaling (the sim's CFL limit)
  particleVolume, // m3 of liquid one sim particle represents
  flowScale = 1,
  ramp = 0.25, // s for a valve to open / close
  worldScale = 1, // metres per chain unit
} = {}) {
  posNum(particleVolume, 'particleVolume');
  posNum(velocityScale, 'velocityScale');
  posNum(worldScale, 'worldScale');
  if (!(flowScale >= 0)) throw new Error(`coolant: flowScale must be >= 0 (got ${flowScale})`);
  if (!(maxSpeed > 0)) throw new Error(`coolant: maxSpeed must be > 0 (got ${maxSpeed})`);
  if (!(ramp >= 0)) throw new Error(`coolant: ramp must be >= 0 (got ${ramp})`);

  const linkIndex = (name, what) => {
    if (!chain || name == null) return -1; // world frame
    const i = typeof name === 'number' ? name : chain.byName.get(name);
    if (i == null || !chain.links[i]) throw new Error(`coolant: ${what}: unknown link "${name}"`);
    return i;
  };

  // ---- fluid ----
  let activeFluid = null;
  const resolveFluid = (f) => {
    if (typeof f === 'string') {
      if (!Object.prototype.hasOwnProperty.call(COOLANT_FLUIDS, f)) {
        throw new Error(`coolant: unknown fluid "${f}" (known: ${Object.keys(COOLANT_FLUIDS).join(', ')})`);
      }
      return COOLANT_FLUIDS[f];
    }
    if (!f || typeof f !== 'object') throw new Error('coolant: fluid must be a COOLANT_FLUIDS name or an object');
    posNum(f.density, 'fluid.density');
    return f;
  };

  // ---- tool tip ----
  let tip = null;
  if (toolTip) {
    tip = {
      link: toolTip.link ?? null,
      index: linkIndex(toolTip.link, 'toolTip'),
      pos: vec3(toolTip.pos, 'toolTip.pos', [0, 0, 0]),
      axis: unit3(toolTip.axis ?? [0, 0, -1], 'toolTip.axis'),
    };
  }

  // ---- nozzles (the TSC outlet is one more entry, id 'tsc', riding the tool tip) ----
  const list = []; // resolved entries
  const out = []; // reused emitters() result
  const tipW = [0, 0, 0];

  const resolveNozzle = (spec, entry = {}) => {
    const what = `nozzle "${spec.id}"`;
    const kind = spec.kind ?? 'flood';
    if (kind !== 'flood' && kind !== 'tsc') throw new Error(`coolant: ${what}: kind must be 'flood' or 'tsc' (got ${kind})`);
    if (spec.pressureBar == null) throw new Error(`coolant: ${what}: missing pressureBar`);
    if (spec.flowLpm == null) throw new Error(`coolant: ${what}: missing flowLpm`);
    posNum(spec.pressureBar, `${what} pressureBar`);
    posNum(spec.flowLpm, `${what} flowLpm`);
    const cd = spec.cd ?? 0.9;
    posNum(cd, `${what} cd`);
    const spread = spec.spread ?? DEFAULT_SPREAD;
    if (!(spread >= 0)) throw new Error(`coolant: ${what}: spread must be >= 0 (got ${spread})`);
    const aim = spec.aim ?? 'auto';
    const auto = aim === 'auto';
    if (auto && !tip) throw new Error(`coolant: ${what}: aim 'auto' needs a toolTip`);
    entry.id = spec.id;
    entry.kind = kind;
    entry.link = spec.link ?? null;
    entry.index = linkIndex(spec.link, what);
    entry.pos = vec3(spec.pos, `${what} pos`, [0, 0, 0]);
    entry.auto = auto;
    entry.aim = auto ? null : unit3(aim, `${what} aim`);
    entry.aimOffset = vec3(spec.aimOffset, `${what} aimOffset`, [0, 0, 0]);
    entry.pressureBar = spec.pressureBar;
    entry.flowLpm = spec.flowLpm;
    entry.spread = spread;
    entry.cd = cd;
    entry.clearance = spec.clearance ?? 0;
    entry.spec = spec;
    entry.exit = nozzleExit({ pressureBar: entry.pressureBar, flowLpm: entry.flowLpm, density: activeFluid.density, cd });
    entry.emitter = entry.emitter || { id: spec.id, kind, pos: [0, 0, 0], dir: [0, 0, 1], speed: 0, radius: 0, rate: 0, spread, carrier: [0, 0, 0] };
    entry.emitter.id = spec.id;
    entry.emitter.kind = kind;
    return entry;
  };

  activeFluid = resolveFluid(fluid);

  if (!Array.isArray(nozzles)) throw new Error('coolant: nozzles must be an array');
  const ids = new Set();
  for (const n of nozzles) {
    if (!n || n.id == null) throw new Error('coolant: every nozzle needs an id');
    if (ids.has(n.id)) throw new Error(`coolant: duplicate nozzle id "${n.id}"`);
    ids.add(n.id);
    list.push(resolveNozzle({ ...n }));
  }
  if (tsc) {
    if (!tip) throw new Error('coolant: tsc needs a toolTip');
    if (ids.has('tsc')) throw new Error('coolant: nozzle id "tsc" is reserved for the through-spindle outlet');
    list.push(resolveNozzle({ ...tsc, id: 'tsc', kind: 'tsc', link: tip.link, pos: tip.pos, aim: tip.axis, clearance: TIP_CLEARANCE }));
  }
  const hasTsc = list.some((n) => n.kind === 'tsc');

  // ---- valves ----
  const state = { flood: false, tsc: false, floodLevel: 0, tscLevel: 0 };
  const setFlood = (on) => { state.flood = !!on; };
  const setTsc = (on) => { state.tsc = !!on && hasTsc; };
  const step = (level, target, dt) => {
    if (ramp <= 0) return target;
    const d = dt / ramp;
    return target > level ? Math.min(target, level + d) : Math.max(target, level - d);
  };

  // ---- frames ----
  const point = (index, p, o) => {
    let x = p[0], y = p[1], z = p[2];
    if (index >= 0) {
      const w = chain.world(index);
      const px = x, py = y, pz = z;
      x = w[0] * px + w[4] * py + w[8] * pz + w[12];
      y = w[1] * px + w[5] * py + w[9] * pz + w[13];
      z = w[2] * px + w[6] * py + w[10] * pz + w[14];
    }
    o[0] = x * worldScale; o[1] = y * worldScale; o[2] = z * worldScale;
    return o;
  };
  const direction = (index, d, o) => {
    let x = d[0], y = d[1], z = d[2];
    if (index >= 0) {
      const w = chain.world(index);
      const dx = x, dy = y, dz = z;
      x = w[0] * dx + w[4] * dy + w[8] * dz;
      y = w[1] * dx + w[5] * dy + w[9] * dz;
      z = w[2] * dx + w[6] * dy + w[10] * dz;
    }
    const l = Math.hypot(x, y, z) || 1;
    o[0] = x / l; o[1] = y / l; o[2] = z / l;
    return o;
  };

  const toolTipWorld = (o = [0, 0, 0]) => {
    if (!tip) throw new Error('coolant: no toolTip configured');
    return point(tip.index, tip.pos, o);
  };

  return {
    /** 'M08' | 'M8' | 8 | 'M09' | 'M88' | 'M89' (case / zero-pad insensitive); true when handled */
    mcode(code) {
      let n = NaN;
      if (typeof code === 'number') n = code;
      else { const m = /^\s*M\s*0*(\d+)\s*$/i.exec(String(code ?? '')); if (m) n = +m[1]; }
      if (n === 8) setFlood(true);
      else if (n === 9) { setFlood(false); setTsc(false); }
      else if (n === 88) setTsc(true);
      else if (n === 89) setTsc(false);
      else return false;
      return true;
    },
    setFlood,
    setTsc,
    state,
    /** idempotent target valve states from a program; absent keys are left alone */
    setProgramState(s = {}) {
      if (s.flood !== undefined) setFlood(s.flood);
      if (s.tsc !== undefined) setTsc(s.tsc);
    },
    /** advance the valve ramps by dt seconds (dt may be 0) */
    update(dt = 0) {
      dt = dt > 0 ? dt : 0;
      state.floodLevel = step(state.floodLevel, state.flood ? 1 : 0, dt);
      state.tscLevel = step(state.tscLevel, state.tsc ? 1 : 0, dt);
      return state;
    },
    setFluid(f) {
      const next = resolveFluid(f);
      activeFluid = next;
      for (const n of list) n.exit = nozzleExit({ pressureBar: n.pressureBar, flowLpm: n.flowLpm, density: next.density, cd: n.cd });
      return next;
    },
    get fluid() { return activeFluid; },
    /** live edit of a nozzle (or of the through-spindle outlet, id 'tsc'): any spec field */
    setNozzle(id, patch = {}) {
      const n = list.find((e) => e.id === id);
      if (!n) throw new Error(`coolant: unknown nozzle "${id}"`);
      const spec = { ...n.spec, ...patch, id: n.id };
      if (n.id === 'tsc' && tsc) Object.assign(spec, { kind: 'tsc', link: tip.link, pos: tip.pos, aim: tip.axis, clearance: TIP_CLEARANCE });
      resolveNozzle(spec, { emitter: n.emitter }); // validate fully before touching the live entry
      resolveNozzle(spec, n);
    },
    /** resolved nozzles (copies), including the computed exit: speed (m/s, physical), diameter (m) */
    get nozzles() {
      return list.map((n) => ({
        id: n.id, kind: n.kind, link: n.link, pos: n.pos.slice(), aim: n.auto ? 'auto' : n.aim.slice(),
        aimOffset: n.aimOffset.slice(), pressureBar: n.pressureBar, flowLpm: n.flowLpm, spread: n.spread, cd: n.cd,
        speed: n.exit.speed, diameter: n.exit.diameter, area: n.exit.area, flow: n.exit.flow, exit: { ...n.exit },
      }));
    },
    /**
     * Emitters whose valve level > 0, from the chain's CURRENT world matrices.
     * {id, kind, pos, dir, speed, radius, rate, spread, carrier}; array and objects are reused.
     * @param {{linkVelocity?:(link:string)=>ArrayLike<number>}} opts  world velocity of a link (m/s)
     */
    emitters({ linkVelocity } = {}) {
      out.length = 0;
      let haveTip = false;
      for (let k = 0; k < list.length; k++) {
        const n = list[k];
        const level = n.kind === 'tsc' ? state.tscLevel : state.floodLevel;
        if (!(level > 0)) continue;
        const e = n.emitter;
        point(n.index, n.pos, e.pos);
        if (n.auto) {
          if (!haveTip) { toolTipWorld(tipW); haveTip = true; }
          const x = tipW[0] + n.aimOffset[0] - e.pos[0];
          const y = tipW[1] + n.aimOffset[1] - e.pos[1];
          const z = tipW[2] + n.aimOffset[2] - e.pos[2];
          const l = Math.hypot(x, y, z);
          if (l > 1e-12) { e.dir[0] = x / l; e.dir[1] = y / l; e.dir[2] = z / l; } else direction(tip.index, tip.axis, e.dir);
        } else {
          direction(n.index, n.aim, e.dir);
        }
        if (n.clearance) {
          e.pos[0] += e.dir[0] * n.clearance; e.pos[1] += e.dir[1] * n.clearance; e.pos[2] += e.dir[2] * n.clearance;
        }
        e.speed = Math.min(n.exit.speed * velocityScale, maxSpeed) * Math.sqrt(level);
        e.radius = n.exit.diameter * 0.5;
        e.rate = ((n.exit.flow * flowScale) / particleVolume) * level;
        e.spread = n.spread;
        const v = linkVelocity && n.link != null ? linkVelocity(n.link) : null;
        e.carrier[0] = v ? +v[0] || 0 : 0; e.carrier[1] = v ? +v[1] || 0 : 0; e.carrier[2] = v ? +v[2] || 0 : 0;
        out.push(e);
      }
      return out;
    },
    toolTipWorld,
  };
}
