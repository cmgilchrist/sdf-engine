// Coolant preset tests (plain node): node engine/fluid/test/coolant.test.mjs
import { KinematicChain } from '../../kinematics/index.js';
import { COOLANT_FLUIDS, nozzleExit, createCoolant } from '../coolant.js';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`PASS ${name}`);
  else { failed++; console.log(`FAIL ${name} ${detail}`); }
};
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));
const near3 = (a, b, eps = 1e-9) => near(a[0], b[0], eps) && near(a[1], b[1], eps) && near(a[2], b[2], eps);
const throws = (fn, re) => { try { fn(); } catch (e) { return re.test(e.message); } return false; };
const norm = (v) => { const l = Math.hypot(...v); return v.map((c) => c / l); };
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

// ---- nozzleExit ----
{
  const e = nozzleExit({ pressureBar: 1, flowLpm: 6, density: 1000, cd: 1 });
  check('nozzleExit: 1 bar water, cd 1 -> 14.14 m/s', near(e.speed, Math.sqrt(200)) && Math.abs(e.speed - 14.14) < 0.005, `${e.speed}`);
  check('nozzleExit: flow in m3/s', near(e.flow, 6e-3 / 60));
  check('nozzleExit: continuity A * v = Q', near(e.area * e.speed, e.flow, 1e-12));
  check('nozzleExit: diameter = 2 sqrt(A / pi)', near(e.diameter, 2 * Math.sqrt(e.area / Math.PI)) && near(Math.PI * (e.diameter / 2) ** 2, e.area, 1e-12));
  const d = nozzleExit({ pressureBar: 4, flowLpm: 6 });
  check('nozzleExit: defaults (cd 0.9, 1000 kg/m3), speed ~ sqrt(dp)', near(d.speed, 0.9 * Math.sqrt(800)));
  check('nozzleExit: rejects missing pressure', throws(() => nozzleExit({ flowLpm: 6 }), /pressureBar/));
}

// ---- a small machine: base -> x prismatic -> z prismatic -> spindle rotary (metres, degrees) ----
const makeChain = () => new KinematicChain([
  { name: 'base', parent: -1, joint: null },
  { name: 'x', parent: 0, joint: { name: 'X', type: 'prismatic', axis: [1, 0, 0], min: -1, max: 1 } },
  { name: 'z', parent: 1, joint: { name: 'Z', type: 'prismatic', axis: [0, 0, 1], min: -1, max: 1 } },
  { name: 'spindle', parent: 2, joint: { name: 'S', type: 'rotary', axis: [0, 0, 1], continuous: true, min: 0, max: 360 } },
]);
const PV = 1e-9; // m3 per particle
const make = (over = {}) => {
  const chain = makeChain();
  const coolant = createCoolant({
    chain,
    nozzles: [
      { id: 'a', link: 'z', pos: [0.08, 0, 0.1], aim: 'auto', pressureBar: 2, flowLpm: 12 },
      { id: 'b', link: 'spindle', pos: [0.05, 0, 0], aim: [2, 0, -2], pressureBar: 3, flowLpm: 6, spread: 0.1, cd: 0.8 },
      { id: 'c', link: 'z', pos: [-0.08, 0, 0.1], aim: 'auto', aimOffset: [0, 0, 0.01], pressureBar: 2, flowLpm: 12 },
    ],
    toolTip: { link: 'spindle', pos: [0, 0, -0.2], axis: [0, 0, -1] },
    tsc: { pressureBar: 20, flowLpm: 10 },
    fluid: 'emulsion',
    particleVolume: PV,
    ...over,
  });
  return { chain, coolant };
};
const byId = (list, id) => list.find((e) => e.id === id);

// ---- nozzles ride the link ----
{
  const { chain, coolant } = make();
  check('valves closed: no emitters', coolant.emitters().length === 0);
  coolant.setFlood(true); coolant.update(1);
  let em = coolant.emitters();
  check('flood on: three flood emitters, no TSC', em.length === 3 && em.every((e) => e.kind === 'flood'));
  check('home: nozzle a at its link-local position', near3(byId(em, 'a').pos, [0.08, 0, 0.1]));
  check('home: tool tip world', near3(coolant.toolTipWorld(), [0, 0, -0.2]));

  chain.set('X', 0.3); chain.set('Z', -0.25); chain.update();
  em = coolant.emitters();
  const tip = coolant.toolTipWorld();
  check('moved: tool tip follows the chain', near3(tip, [0.3, 0, -0.45]));
  check('moved: nozzle a rides the z link', near3(byId(em, 'a').pos, [0.38, 0, -0.15]));
  check('moved: nozzle b rides the spindle link', near3(byId(em, 'b').pos, [0.35, 0, -0.25]));
  check('auto-aim points at the tool tip', near3(byId(em, 'a').dir, norm(sub(tip, byId(em, 'a').pos))));
  check('auto-aim direction is unit length', near(Math.hypot(...byId(em, 'a').dir), 1));
  check('auto-aim honours aimOffset', near3(byId(em, 'c').dir, norm(sub([tip[0], tip[1], tip[2] + 0.01], byId(em, 'c').pos))));
  check('fixed aim normalised (spindle at 0 deg)', near3(byId(em, 'b').dir, norm([1, 0, -1])));

  chain.set('S', 90); chain.update();
  em = coolant.emitters();
  check('fixed aim follows link orientation (spindle at 90 deg)', near3(byId(em, 'b').dir, norm([0, 1, -1]), 1e-9));
  check('spindle-mounted nozzle orbits with the spindle', near3(byId(em, 'b').pos, [0.3, 0.05, -0.25], 1e-9));
  check('auto-aim still on the tip after rotation', near3(byId(em, 'a').dir, norm(sub(coolant.toolTipWorld(), byId(em, 'a').pos))));

  const vel = { z: [0.1, 0, -0.2], spindle: [0.1, 0, -0.2] };
  em = coolant.emitters({ linkVelocity: (name) => vel[name] });
  check('carrier velocity from linkVelocity(link)', near3(byId(em, 'a').carrier, [0.1, 0, -0.2]));
  check('carrier is zero without linkVelocity', near3(byId(coolant.emitters(), 'a').carrier, [0, 0, 0]));
}

// ---- M-codes ----
{
  const { chain, coolant } = make({ ramp: 0.25 });
  check('M08 handled', coolant.mcode('M08') === true && coolant.state.flood === true);
  check('unknown code ignored', coolant.mcode('M03') === false && coolant.mcode('G01') === false && coolant.mcode(null) === false);
  coolant.update(0);
  check('update(0) does not open the valve', coolant.state.floodLevel === 0 && coolant.emitters().length === 0);
  coolant.update(0.1);
  check('M08: flood emitters appear while ramping', coolant.emitters().length === 3 && near(coolant.state.floodLevel, 0.4));
  coolant.update(0.5);
  check('M08: valve fully open after the ramp', coolant.state.floodLevel === 1);
  coolant.mcode('M09'); coolant.update(0.1);
  check('M09: still draining mid-ramp', coolant.emitters().length === 3 && coolant.state.flood === false);
  coolant.update(0.2);
  check('M09: gone after the ramp', coolant.emitters().length === 0 && coolant.state.floodLevel === 0);

  check('M88 handled', coolant.mcode('M88') === true && coolant.state.tsc === true);
  coolant.update(1);
  chain.set('X', 0.2); chain.set('Z', 0.1); chain.set('S', 45); chain.update();
  const em = coolant.emitters();
  check('M88: only the TSC emitter', em.length === 1 && em[0].kind === 'tsc' && em[0].id === 'tsc');
  const tip = coolant.toolTipWorld();
  check('TSC points along the tool axis', near3(em[0].dir, [0, 0, -1]));
  check('TSC sits 1 mm beyond the tool tip', near3(em[0].pos, [tip[0], tip[1], tip[2] - 0.001]));
  coolant.mcode('M89'); coolant.update(1);
  check('M89: TSC gone after the ramp', coolant.emitters().length === 0 && coolant.state.tscLevel === 0);

  for (const code of ['M8', 'm08', 8, ' M008 ']) {
    coolant.setFlood(false);
    check(`spelling ${JSON.stringify(code)} switches flood on`, coolant.mcode(code) === true && coolant.state.flood === true);
  }
  check('spellings m9 / 9 / M88 / m089', coolant.mcode('m9') && !coolant.state.flood && coolant.mcode(88) && coolant.state.tsc
    && coolant.mcode('m089') && !coolant.state.tsc);
  coolant.mcode('M08'); coolant.mcode('M88'); coolant.mcode('M09');
  check('M09 closes flood and TSC', !coolant.state.flood && !coolant.state.tsc);

  coolant.setProgramState({ flood: true, tsc: true }); coolant.setProgramState({ flood: true, tsc: true });
  coolant.update(1);
  check('setProgramState is idempotent and drives both valves', coolant.emitters().length === 4);
  coolant.setProgramState({ tsc: false }); coolant.update(1);
  check('setProgramState leaves absent keys alone', coolant.state.flood && coolant.emitters().length === 3);

  const none = make({ tsc: null }).coolant;
  none.mcode('M88'); none.update(1);
  check('machine without TSC: M88 emits nothing', none.state.tsc === false && none.emitters().length === 0);
}

// ---- rate / speed mapping ----
{
  const { coolant } = make({ velocityScale: 0.5, flowScale: 2 });
  coolant.setFlood(true); coolant.update(1);
  const a = byId(coolant.emitters(), 'a'), b = byId(coolant.emitters(), 'b');
  check('rate = flow * flowScale / particleVolume at full level', near(a.rate, ((12e-3 / 60) * 2) / PV));
  check('speed = cd * sqrt(2 dp / rho) * velocityScale', near(a.speed, 0.9 * Math.sqrt(2 * 2e5 / 1000) * 0.5));
  check('per-nozzle cd and spread', near(b.speed, 0.8 * Math.sqrt(2 * 3e5 / 1000) * 0.5) && b.spread === 0.1 && a.spread === 0.03);
  const ex = nozzleExit({ pressureBar: 2, flowLpm: 12 });
  check('radius = physical nozzle exit radius', near(a.radius, ex.diameter / 2));
  const na = byId(coolant.nozzles, 'a');
  check('nozzles getter exposes the computed exit', near(na.speed, ex.speed) && near(na.diameter, ex.diameter) && na.aim === 'auto');

  const clamped = make({ velocityScale: 1, maxSpeed: 5 }).coolant;
  clamped.setFlood(true); clamped.setTsc(true); clamped.update(1);
  check('speed clamped by maxSpeed', clamped.emitters().every((e) => e.speed === 5));

  const r = make({ ramp: 0.5 }).coolant;
  r.setFlood(true);
  let mono = true, prevRate = 0, prevSpeed = 0, lawOk = true;
  const full = ((12e-3 / 60)) / PV, vFull = 0.9 * Math.sqrt(400);
  for (let i = 0; i < 12; i++) {
    r.update(0.05);
    const e = byId(r.emitters(), 'a');
    const lv = r.state.floodLevel;
    if (e.rate < prevRate || e.speed < prevSpeed || lv < 0 || lv > 1) mono = false;
    if (!near(e.rate, full * lv) || !near(e.speed, vFull * Math.sqrt(lv))) lawOk = false;
    prevRate = e.rate; prevSpeed = e.speed;
  }
  check('ramp up is monotonic and ends fully open', mono && r.state.floodLevel === 1 && near(prevRate, full));
  check('rate ~ level, speed ~ sqrt(level) during the ramp', lawOk);
  r.setFlood(false);
  let down = true, prev = 1;
  for (let i = 0; i < 12; i++) { r.update(0.05); if (r.state.floodLevel > prev) down = false; prev = r.state.floodLevel; }
  check('ramp down is monotonic and ends closed', down && r.state.floodLevel === 0);

  coolant.setNozzle('a', { pressureBar: 8, flowLpm: 24 });
  const a2 = byId(coolant.emitters(), 'a');
  check('setNozzle: live pressure / flow edit', near(a2.speed, 0.9 * Math.sqrt(1600) * 0.5) && near(a2.rate, ((24e-3 / 60) * 2) / PV));
  coolant.setNozzle('a', { aim: [0, 0, -3] });
  check('setNozzle: live aim edit', near3(byId(coolant.emitters(), 'a').dir, [0, 0, -1]));
  check('setNozzle: a bad edit throws and keeps the nozzle', throws(() => coolant.setNozzle('a', { aim: [0, 0, 0] }), /zero length/)
    && near3(byId(coolant.emitters(), 'a').dir, [0, 0, -1]));
}

// ---- fluids ----
{
  const { coolant } = make();
  check('default fluid is the emulsion entry', coolant.fluid === COOLANT_FLUIDS.emulsion && coolant.fluid.water.ior === 1.34);
  const vE = byId(coolant.nozzles, 'a').speed;
  coolant.setFluid('oil');
  check('setFluid switches fluid.water', coolant.fluid === COOLANT_FLUIDS.oil && coolant.fluid.water.ior === 1.47);
  check('emulsion scattering >> oil scattering', COOLANT_FLUIDS.emulsion.water.scattering > 50 * COOLANT_FLUIDS.oil.water.scattering);
  check('oil is more viscous, less dense, less mobile', COOLANT_FLUIDS.oil.viscosity > 10 * COOLANT_FLUIDS.emulsion.viscosity
    && COOLANT_FLUIDS.oil.density < COOLANT_FLUIDS.emulsion.density && COOLANT_FLUIDS.oil.film.mobility < COOLANT_FLUIDS.emulsion.film.mobility);
  check('exit speed follows the fluid density', near(byId(coolant.nozzles, 'a').speed, vE * Math.sqrt(1000 / 870)));
  const custom = { label: 'custom', density: 1200, viscosity: 0.002, water: { ior: 1.4, scattering: 10 } };
  coolant.setFluid(custom);
  check('custom fluid object', coolant.fluid === custom);
  check('unknown fluid name throws', throws(() => coolant.setFluid('mercury'), /unknown fluid/));
}

// ---- validation, world-space mode, unit scale ----
{
  const base = { particleVolume: PV, toolTip: { pos: [0, 0, 0], axis: [0, 0, -1] } };
  const chain = makeChain();
  check('unknown link name throws', throws(() => createCoolant({ ...base, chain, nozzles: [{ id: 'n', link: 'nope', pos: [0, 0, 0], pressureBar: 1, flowLpm: 1 }] }), /unknown link "nope"/));
  check('unknown tool tip link throws', throws(() => createCoolant({ particleVolume: PV, chain, toolTip: { link: 'nope', pos: [0, 0, 0], axis: [0, 0, 1] } }), /unknown link/));
  check('missing pressure throws', throws(() => createCoolant({ ...base, nozzles: [{ id: 'n', pos: [0, 0, 1], flowLpm: 1 }] }), /missing pressureBar/));
  check('missing flow throws', throws(() => createCoolant({ ...base, nozzles: [{ id: 'n', pos: [0, 0, 1], pressureBar: 1 }] }), /missing flowLpm/));
  check('zero-length aim throws', throws(() => createCoolant({ ...base, nozzles: [{ id: 'n', pos: [0, 0, 1], aim: [0, 0, 0], pressureBar: 1, flowLpm: 1 }] }), /zero length/));
  check('zero-length tool axis throws', throws(() => createCoolant({ particleVolume: PV, toolTip: { pos: [0, 0, 0], axis: [0, 0, 0] } }), /zero length/));
  check('missing particleVolume throws', throws(() => createCoolant({ nozzles: [] }), /particleVolume/));
  check('auto-aim without a tool tip throws', throws(() => createCoolant({ particleVolume: PV, nozzles: [{ id: 'n', pos: [0, 0, 1], pressureBar: 1, flowLpm: 1 }] }), /toolTip/));
  check('duplicate nozzle id throws', throws(() => createCoolant({ ...base, nozzles: [{ id: 'n', pos: [0, 0, 1], pressureBar: 1, flowLpm: 1 }, { id: 'n', pos: [0, 0, 1], pressureBar: 1, flowLpm: 1 }] }), /duplicate/));

  const w = createCoolant({ ...base, chain: null, nozzles: [{ id: 'n', link: 'ignored', pos: [0, 3, 4], pressureBar: 1, flowLpm: 1 }] });
  w.setFlood(true); w.update(1);
  const e = w.emitters()[0];
  check('no chain: positions are world coordinates', near3(e.pos, [0, 3, 4]) && near3(e.dir, [0, -0.6, -0.8]));

  // a chain in mm: worldScale converts emitter positions to metres
  const mm = new KinematicChain([
    { name: 'base', parent: -1, joint: null },
    { name: 'head', parent: 0, joint: { name: 'Z', type: 'linear', axis: [0, 0, 1], min: -500, max: 500 } },
  ]);
  const c = createCoolant({ chain: mm, worldScale: 0.001, particleVolume: PV, tsc: { pressureBar: 20, flowLpm: 10 },
    nozzles: [{ id: 'n', link: 'head', pos: [80, 0, 100], pressureBar: 1, flowLpm: 1 }],
    toolTip: { link: 'head', pos: [0, 0, -200], axis: [0, 0, -1] } });
  mm.set('Z', -100); mm.update();
  c.setFlood(true); c.setTsc(true); c.update(1);
  const em = c.emitters();
  check('worldScale: mm chain -> metre emitters', near3(byId(em, 'n').pos, [0.08, 0, 0]) && near3(c.toolTipWorld(), [0, 0, -0.3]));
  check('worldScale: TSC clearance stays 1 mm', near3(byId(em, 'tsc').pos, [0, 0, -0.301]));
}

if (failed) { console.log(`\n${failed} check(s) FAILED`); process.exit(1); }
console.log('\nall coolant checks passed');
