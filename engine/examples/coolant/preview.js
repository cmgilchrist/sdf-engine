// Coolant demo page: the benchtop mill runs its 20 s script (spindle on, M08 flood, two passes, M09, M88 through-spindle
// pecks, M89) while engine/fluid simulates the coolant in the renderer's GL context and engine/water shades it.
// URL (besides the raylab options ?view= ?quality= ?shot=..):
//   ?solver=mpm|pbf          particle solver (default mpm)
//   ?fluid=draft|high|ultra  simulation preset (default: the render quality)
//   ?coolant=emulsion|oil    liquid appearance + properties
//   ?bench=1                 benchmark mode: plays the script at a pinned internal scale of 1 and exposes
//                            window.__bench = { frames, gpuMsMean, gpuMsP95, fps, timer } (whole-frame GPU time: simulation +
//                            raymarch + TAA + display, one timer query per frame; `timer: 'interval'` without the extension)
// Offline frames (engine/fluid/render.mjs): window.__coolant.renderAt(t, { spp }) steps the simulation to t at 60 Hz.
import * as THREE from 'three';
import { createRayLab } from '../../host/index.js';
import model, { COLLIDER } from './model.js';
import { VIEWS } from './views.js';
import { createMachine } from './machine.js';
import { createFluid, attachFluid, createCoolant, fluidSupport, COOLANT_FLUIDS } from '../../fluid/index.js';

const Q = new URLSearchParams(location.search);
const bench = Q.get('bench') === '1';
const quality = (Q.get('quality') || 'high').toLowerCase();
const fluidQuality = (Q.get('fluid') || (quality === 'low' ? 'draft' : quality)).toLowerCase();
const solver = (Q.get('solver') || 'mpm').toLowerCase();
const coolantName = COOLANT_FLUIDS[Q.get('coolant')] ? Q.get('coolant') : 'emulsion';
const FRAME = 1 / 60;
// share of the coolant that the spinning cutter throws off as spray (a fan emitter at the tool: the 5 m/s cutter surface
// is beyond what the grid resolves, so the thrown spray is injected instead of simulated from contact)
const SPRAY = 0.2;

// bench: one TIME_ELAPSED query can be active per context, so the page owns the extension and the renderer runs without
let timerExt = null;
if (bench) {
  const orig = WebGL2RenderingContext.prototype.getExtension;
  WebGL2RenderingContext.prototype.getExtension = function (name) {
    if (name === 'EXT_disjoint_timer_query_webgl2') { timerExt = timerExt || orig.call(this, name); return null; }
    return orig.call(this, name);
  };
}

const machine = createMachine();
// ?from=<s>: the simulation starts dry at that script time (quick looks at late segments without replaying the script)
let fluid = null, link = null, coolant = null, simFrames = Math.max(0, Math.round((+Q.get('from') || 0) * 60)), headVel = [0, 0, 0];

let unsupported = null;
function init(sr, renderer) {
  const gl = renderer.getContext();
  const sup = fluidSupport(gl);
  if (!(solver === 'pbf' ? sup.pbf : sup.mpm)) {
    // reduced fallback: the dry machine (the scene program renders without liquid while uFlOn is 0)
    unsupported = `fluid off: this GPU/browser lacks ${sup.backend ? (solver === 'pbf' ? 'EXT_float_blend' : '5 draw buffers') : 'float render targets (EXT_color_buffer_float)'}`;
    console.warn(unsupported);
    const ban = document.createElement('div');
    ban.textContent = unsupported;
    ban.style.cssText = 'position:fixed;left:12px;bottom:112px;z-index:4;font:11px ui-monospace,monospace;color:#1a1204;background:#ffb547;padding:7px 11px';
    document.body.appendChild(ban);
    return;
  }
  fluid = createFluid(gl, { bounds: machine.bounds, solver, quality: fluidQuality, collider: COLLIDER });
  fluid.setDrains(machine.drains);
  fluid.setColliderUniforms(machine.apply(0).uniforms);
  coolant = createCoolant({
    chain: machine.chain,
    nozzles: machine.nozzles.map((n) => ({ id: n.id, link: n.link, pos: n.pos, kind: 'flood', aim: 'auto', aimOffset: [0, 0.012, 0], pressureBar: 0.6, flowLpm: 12, spread: 0.03 })),
    toolTip: machine.toolTipLocal,
    tsc: { pressureBar: 20, flowLpm: 9, spread: 0.04 },
    fluid: coolantName,
    // a 6 mm grid cannot resolve 10 m/s jets at 60 Hz: exit speeds are scaled down and clamped to the solver's CFL limit
    velocityScale: 0.22, maxSpeed: fluid.info.maxSpeed * 0.9,
    particleVolume: fluid.info.particleVolume,
    flowScale: 1 - SPRAY,
  });
  link = attachFluid(THREE, renderer, sr, fluid, { water: coolant.fluid.water, film: coolant.fluid.film });
  renderer.resetState();
}

function simFrame() {
  const t = (simFrames + 1) * FRAME;
  const s = machine.apply(t);
  headVel = s.headVel;
  coolant.setProgramState({ flood: s.flood, tsc: s.tsc });
  coolant.update(FRAME);
  fluid.setColliderUniforms(s.uniforms);
  const ems = coolant.emitters({ linkVelocity: () => headVel }).map((e) => ({ ...e, pos: [...e.pos], dir: [...e.dir] }));
  // through-tool outlet: the solver spawns a stream one particle spacing + one stream radius ahead of the exit point;
  // move the exit back by that much so the jet starts at the tool tip instead of hanging detached below it
  for (const e of ems) if (e.kind === 'tsc') {
    const back = fluid.info.radius * 1.5 + Math.sqrt(e.rate * fluid.info.particleVolume / (Math.PI * Math.max(e.speed, 1e-3))) - 0.002;
    for (let i = 0; i < 3; i++) e.pos[i] -= e.dir[i] * back;
  }
  // cutter spray: while the spindle turns, a share of what reaches the tool leaves as a radial fan of droplets
  const wet = ems.reduce((a, e) => a + e.rate, 0);
  if (wet > 0 && s.spindleRpm > 500) {
    const tip = s.toolTip;
    ems.push({ pos: [tip[0], tip[1] + 0.012, tip[2]], dir: [0, 1, 0], speed: fluid.info.maxSpeed * 0.9, radius: 0.016,
      rate: wet * SPRAY / (1 - SPRAY), fan: 0.95, carrier: headVel });
  }
  fluid.setEmitters(ems);
  fluid.step(FRAME);
  simFrames++;
}
// advance the simulation to script time t (60 Hz fixed steps). Live: at most `maxSteps` per call (a scrub skips ahead).
function advance(t, maxSteps = Infinity) {
  const target = Math.round(t / FRAME);
  if (target < simFrames) { fluid.reset(); coolant.setProgramState({ flood: false, tsc: false }); coolant.update(10); simFrames = 0; }
  if (target - simFrames > maxSteps) {
    if (target - simFrames > 30) simFrames = target - maxSteps;   // scrubbed far ahead: do not replay
    else simFrames = Math.max(simFrames, target - maxSteps);
  }
  let n = 0;
  while (simFrames < target) { simFrame(); n++; }
  return n;
}

// ---- bench: whole-frame GPU ms
const B = { frames: 0, gpuMsMean: null, gpuMsP95: null, fps: null, timer: 'interval', samples: [], intervals: [], last: 0, active: null, pending: [] };
function benchTick(gl) {
  const now = performance.now();
  if (B.last) { B.intervals.push(now - B.last); if (B.intervals.length > 600) B.intervals.shift(); }
  B.last = now;
  if (timerExt) {
    B.timer = 'query';
    if (B.active) { gl.endQuery(timerExt.TIME_ELAPSED_EXT); B.pending.push(B.active); B.active = null; }
    while (B.pending.length && gl.getQueryParameter(B.pending[0], gl.QUERY_RESULT_AVAILABLE)) {
      const q = B.pending.shift();
      if (!gl.getParameter(timerExt.GPU_DISJOINT_EXT)) B.samples.push(gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
      gl.deleteQuery(q);
    }
    if (B.pending.length < 8) { B.active = gl.createQuery(); gl.beginQuery(timerExt.TIME_ELAPSED_EXT, B.active); }
  } else if (B.intervals.length) B.samples.push(B.intervals[B.intervals.length - 1]);
  if (B.samples.length > 600) B.samples.splice(0, B.samples.length - 600);
  const s = [...B.samples].sort((a, b) => a - b);
  B.frames = s.length;
  if (s.length) { B.gpuMsMean = s.reduce((a, b) => a + b, 0) / s.length; B.gpuMsP95 = s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]; }
  if (B.intervals.length) B.fps = 1000 / (B.intervals.reduce((a, b) => a + b, 0) / B.intervals.length);
}
if (bench) {
  window.__bench = { get frames() { return B.frames; }, get gpuMsMean() { return B.gpuMsMean; }, get gpuMsP95() { return B.gpuMsP95; }, get fps() { return B.fps; },
    get timer() { return B.timer; }, reset() { B.samples.length = 0; B.intervals.length = 0; B.frames = 0; },
    info: () => ({ solver, fluid: fluidQuality, quality, coolant: coolantName, grid: fluid?.info.grid, particles: fluid?.info.particles, substeps: fluid?.info.substeps }) };
}

const lab = createRayLab({
  title: `COOLANT · ${solver.toUpperCase()} · ${coolantName}`,
  model,
  views: VIEWS,
  toggles: [],
  panel: [],
  demos: [],
  onFrame(ctx) {
    const renderer = window.__rayLab.renderer;
    if (!fluid && !unsupported) init(ctx.sr, renderer);
    if (bench) benchTick(renderer.getContext());
    const t = ((ctx.t % machine.duration) + machine.duration) % machine.duration;
    if (!fluid) {
      const d = machine.apply(t);
      ctx.setUniform('mcHead', d.uniforms.mcHead);
      ctx.setUniform('mcHeadVel', d.uniforms.mcHeadVel);
      return d;
    }
    // live: follow the timeline (catching up at most 2 simulation frames per drawn frame); shot: simulate up to t
    const stepped = advance(t, ctx.shot ? Infinity : 2);
    const s = machine.apply(simFrames * FRAME);
    ctx.setUniform('mcHead', s.uniforms.mcHead);
    ctx.setUniform('mcHeadVel', s.uniforms.mcHeadVel);
    if (stepped || ctx.shot) link.update();
    return s;
  },
});
if (!Q.get('shot')) {
  lab.play?.();
  // coolant type switch (live): appearance + film; the reload links switch solver
  const bar = document.createElement('div');
  bar.style.cssText = 'position:fixed;left:12px;top:44px;display:flex;gap:6px;z-index:2;font:10px ui-monospace,monospace;letter-spacing:.12em';
  const btn = (label, fn) => { const b = document.createElement('button'); b.textContent = label; b.onclick = fn;
    b.style.cssText = 'font:inherit;letter-spacing:inherit;background:rgba(10,15,26,.7);color:#e9eef5;border:1px solid #2a3444;padding:5px 9px;cursor:pointer'; bar.appendChild(b); };
  btn('EMULSION', () => window.__coolant.setCoolant('emulsion'));
  btn('STRAIGHT OIL', () => window.__coolant.setCoolant('oil'));
  for (const sv of ['mpm', 'pbf']) btn(`SOLVER ${sv.toUpperCase()}`, () => { const u = new URL(location.href); u.searchParams.set('solver', sv); location.href = u.href; });
  // program status: active M codes (M03 spindle, M08 flood, M88 through-spindle), spindle speed, live particles budget
  const status = document.createElement('span');
  status.style.cssText = 'padding:5px 9px;color:#8391a6;background:rgba(10,15,26,.7);border:1px solid #2a3444';
  bar.appendChild(status);
  setInterval(() => {
    const s = machine.stateAt(simFrames * FRAME);
    status.textContent = `${s.spindleRpm > 1 ? `M03 S${Math.round(s.spindleRpm)}` : 'M05'} · ${s.flood ? 'M08 FLOOD' : 'M09'} · ${s.tsc ? 'M88 TSC' : 'M89'}`;
  }, 200);
  document.body.appendChild(bar);
}
if (bench) lab.sr.pinScale = 1;

// offline frame sequence (engine/fluid/render.mjs): simulate to t, then a full-quality still of that state
window.__coolant = {
  lab, machine, get fluid() { return fluid; }, get coolant() { return coolant; }, get simFrames() { return simFrames; },
  setCoolant(name) { if (!coolant) return; coolant.setFluid(name); link.setWater(coolant.fluid.water); link.setFilm(coolant.fluid.film); },
  async renderAt(t, { spp = 4, seed = 0 } = {}) {
    const sr = lab.sr;
    if (!fluid) throw new Error(unsupported || 'fluid not initialised');
    advance(t);
    const s = machine.apply(simFrames * FRAME);
    sr.setUniform('mcHead', s.uniforms.mcHead);
    sr.setUniform('mcHeadVel', s.uniforms.mcHeadVel);
    link.update();
    sr.setCamera(lab.camera);
    const r = await sr.renderShot({ spp, seed });
    return { t, simFrames, ms: Math.round(r.ms), stats: undefined };
  },
};
