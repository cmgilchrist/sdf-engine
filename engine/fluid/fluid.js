// GPU particle fluid (WebGL2 GPGPU in the raymarcher's own GL context: results are sampled by the scene program
// without a copy). See docs/FLUID.md for the solver choice, parameters and limits.
//
// createFluid(gl, opts) -> fluid
//   opts.bounds            [[minx, miny, minz], [maxx, maxy, maxz]] simulation box (m)
//   opts.solver            'mpm' (MLS-MPM / APIC, default) | 'pbf' (position based fluids: the SPH baseline)
//   opts.quality           'draft' | 'high' | 'ultra' (FLUID_PRESETS: cell, particles, substeps, heightfield cell) or
//                          opts.cell / opts.particles ([w, h]) / opts.substeps / opts.ppc overrides
//   opts.collider          { glsl, uniforms: { name: { type } }, sdf: 'fn', sdfStatic: 'fn', velocity: 'fn' }: the scene's
//                          signed distance field as self-contained GLSL (the SAME text the renderer marches); sdf(p) is
//                          the full field, sdfStatic(p) the non-moving part (heightfield terrain), velocity(p) the
//                          velocity of the nearest solid (moving links push the liquid)
//   opts.volumeScale       render volume resolution per axis relative to the grid (preset volScale, default 2)
//   opts.iso               iso level of the liquid surface in the density volume (0.2)
//   opts.sheet             height (m) of the liquid sheet drawn over surfaces where the film is at its cap (default
//                          0.45 cell) or particle liquid runs along them (MLS-MPM); 0 = the film is a wet look only. Needs opts.film.
//   opts.dropBoost, opts.stretch   render splat: weight boost of isolated particles; streak length at maxSpeed (render cells)
//   opts.heightfield       false | { cell (m), iterations, drainRate (m/s), evaporation (m/s), minDepth (m) }
//   opts.film              false | { mobility, max (m), runoff (1/s), dry (1/s) }
//                          + { spread (m^2/s surface diffusion), wetRef (m of deposit that wets to 1 - 1/e), rivulet (m spacing),
//                              cover (s): how long a surface under running particle liquid stays covered by the sheet }
//   opts.gravity [0,-9.81,0], restitution 0.15, friction 0.25, viscosity (m^2/s), maxAge (s), settleSpeed, settleRate, absorb, wallAbsorb,
//   drag (1/s, default 0: tangential entrainment by moving solids), spray (break-up of entrained liquid, 0..1),
//   splashSpeed, splashChance, splashSlots
// fluid.setEmitters([{ pos, dir, speed, radius, rate (particles/s), spread (rad), carrier, fan }])   (<= 8)
//   fan (rad, optional): instead of a jet along dir, a ring of `radius` around the axis dir throws droplets outward,
//   up to `fan` above the ring's plane (spray thrown by a spinning tool)
// fluid.setDrains([{ pos, radius, rate (m/s, optional) }])                                       (<= 4)
// fluid.setColliderUniforms({ name: value })      current values of the collider's uniforms (moving links)
// fluid.step(dt)                                  advance by dt (s): opts.substeps solver steps + heightfield + film +
//                                                 render volume
// fluid.reset(), fluid.rebakeTerrain(), fluid.dispose()
// fluid.textures -> { volume, coarse, dist, height, film } (WebGLTexture), fluid.info (grid, counts, limits: maxSpeed, particleVolume)
// fluid.readStats() -> Promise-free debug readback { alive, pool (m^3), film (m^3) } (slow: tests only)
import { createGlUtil } from './glutil.js';
import * as S from './sim.glsl.js';

export const FLUID_PRESETS = Object.freeze({
  // volScale: the render volume (density iso-surface) has volScale x the simulation grid's resolution per axis
  draft: Object.freeze({ cell: 0.010, ppc: 8, particles: [128, 128], substeps: 4, volScale: 2, hfCell: 0.004, hfIterations: 4, pbfIterations: 2 }),
  high: Object.freeze({ cell: 0.0064, ppc: 16, particles: [512, 256], substeps: 6, volScale: 2, hfCell: 0.0025, hfIterations: 6, pbfIterations: 2 }),
  ultra: Object.freeze({ cell: 0.005, ppc: 16, particles: [512, 512], substeps: 8, volScale: 2, hfCell: 0.002, hfIterations: 8, pbfIterations: 3 }),
});

const MAX_EMIT = 8, MAX_DRAIN = 4;

export function createFluid(gl, opts = {}) {
  const U = createGlUtil(gl);
  if (!U.ext.colorFloat) throw new Error('fluid: EXT_color_buffer_float is required');
  const preset = FLUID_PRESETS[opts.quality] || FLUID_PRESETS.high;
  const solver = opts.solver === 'pbf' || opts.solver === 'sph' ? 'pbf' : 'mpm';
  if (solver === 'mpm' && U.ext.maxDrawBuffers < 5) throw new Error('fluid: MLS-MPM needs 5 draw buffers');
  const bmin = opts.bounds[0].map(Number), bmaxIn = opts.bounds[1].map(Number);
  const dx = +(opts.cell ?? preset.cell);
  const N = [0, 1, 2].map((i) => Math.max(8, Math.round((bmaxIn[i] - bmin[i]) / dx) + 1));
  const bmax = bmin.map((b, i) => b + (N[i] - 1) * dx);
  const tilesX = Math.ceil(Math.sqrt(N[2] * N[1] / N[0])), tilesY = Math.ceil(N[2] / tilesX);
  const atlasW = N[0] * tilesX, atlasH = N[1] * tilesY;
  // render volume: the same box at VS x the resolution (its own atlas layout); the particles are splatted into it with
  // the B-spline of ITS cell, so the surface kernel is VS x narrower than the simulation's
  const VS = Math.max(1, Math.round(opts.volumeScale ?? preset.volScale ?? 2));
  const VN = N.map((n) => (n - 1) * VS + 1), vdx = dx / VS;
  const vTilesX = Math.ceil(Math.sqrt(VN[2] * VN[1] / VN[0])), vTilesY = Math.ceil(VN[2] / vTilesX);
  const vAtlasW = VN[0] * vTilesX, vAtlasH = VN[1] * vTilesY;
  const [PW, PH] = opts.particles ?? preset.particles;
  const total = PW * PH;
  const substeps = Math.max(1, Math.round(opts.substeps ?? preset.substeps));
  const ppc = +(opts.ppc ?? preset.ppc ?? 4);
  const frameDt = +(opts.frameDt ?? 1 / 60);
  const dt = frameDt / substeps;
  // explicit time stepping: the liquid's signal speed c and the particle speed share the CFL budget dx / dt
  const cfl = dx / dt;
  const sound = +(opts.sound ?? 0.45 * cfl);
  const maxSpeed = +(opts.maxSpeed ?? 0.95 * cfl);
  const particleVolume = dx * dx * dx / ppc;
  const radius = +(opts.radius ?? 0.5 * dx);
  const gravity = (opts.gravity ?? [0, -9.81, 0]).map(Number);
  const P = {
    restitution: opts.restitution ?? 0.15, friction: opts.friction ?? 0.25, viscosity: opts.viscosity ?? 2e-5,
    maxAge: opts.maxAge ?? 6, settleSpeed: opts.settleSpeed ?? 0.15, settleRate: opts.settleRate ?? 6, absorb: opts.absorb ?? 0.8, wallAbsorb: opts.wallAbsorb ?? 30, drag: opts.drag ?? 0, spray: opts.spray ?? 0.5,
    splashSpeed: opts.splashSpeed ?? 0.5, splashChance: opts.splashChance ?? 0.5, splashSlots: opts.splashSlots ?? 6,
    aerSpeed: opts.aerationSpeed ?? maxSpeed * 0.8,
  };
  const hfOpt = opts.heightfield === false ? null : { cell: preset.hfCell, iterations: preset.hfIterations, drainRate: 0.35, evaporation: 0, minDepth: 4e-4, ...(opts.heightfield || {}) };
  const filmOpt = opts.film === false ? null : { mobility: 2.5e5, max: 1.2e-3, runoff: 6, dry: 0.02, spread: 4e-5, wetRef: 4e-4, rivulet: 0.022, cover: 0.3, ...(opts.film || {}) };
  const blendFmt = U.ext.floatBlend ? 'rgba32f' : 'rgba16f';
  if (solver === 'pbf' && !U.ext.floatBlend) throw new Error('fluid: the PBF neighbour grid needs EXT_float_blend');

  // ---- collider + programs
  const collider = S.colliderGlsl(opts.collider);
  const colliderU = {};
  const prog = {
    p2g: U.program('p2g', S.P2G_FS, S.P2G_VS),
    smooth: U.program('smooth', S.SMOOTH_FS), coarse: U.program('coarse', S.COARSE_FS), dist: U.program('dist', S.DIST_FS),
    deposit: U.program('deposit', S.DEPOSIT_FS, S.DEPOSIT_VS),
    clear: U.program('clear', S.makeClearParticles(solver === 'mpm' ? 5 : 2)),
  };
  if (solver === 'mpm') { prog.grid = U.program('grid', S.GRID_FS); prog.g2p = U.program('g2p', S.makeG2P(collider)); }
  else {
    prog.cells = U.program('pbf-cells', S.PBF_GRID_FS, S.PBF_GRID_VS);
    prog.predict = U.program('pbf-predict', S.makePbfPredict(collider));
    prog.lambda = U.program('pbf-lambda', S.PBF_LAMBDA_FS);
    prog.delta = U.program('pbf-delta', S.makePbfDelta(collider));
  }
  if (hfOpt) { prog.terrain = U.program('terrain', S.makeTerrain(collider)); prog.flux = U.program('hf-flux', S.HF_FLUX_FS); prog.depth = U.program('hf-depth', S.HF_DEPTH_FS); }
  if (filmOpt) prog.film = U.program('film', S.makeFilm(collider));

  // ---- targets
  const pFormats = solver === 'mpm' ? ['rgba32f', 'rgba32f', 'rgba32f', 'rgba32f', 'rgba32f'] : ['rgba32f', 'rgba32f'];
  const part = U.pair(PW, PH, pFormats);
  const raw = solver === 'mpm' ? U.target(atlasW, atlasH, [blendFmt]) : null;
  const grid = solver === 'mpm' ? U.target(atlasW, atlasH, ['rgba32f']) : null;
  const splat = U.target(vAtlasW, vAtlasH, ['rgba16f'], { linear: true });
  const vol = U.target(vAtlasW, vAtlasH, ['rgba16f'], { linear: true });
  const CN = N.map((n) => Math.ceil(n / 4));
  const cTilesX = Math.ceil(Math.sqrt(CN[2] * CN[1] / CN[0])), cTilesY = Math.ceil(CN[2] / cTilesX);
  const coarse = U.target(CN[0] * cTilesX, CN[1] * cTilesY, ['r16f']);
  const coarseMid = U.target(CN[0] * cTilesX, CN[1] * cTilesY, ['r16f']);
  // distance to the particle liquid (shadow rays): nodes 2 dx apart, DIST_RADIUS cells far, filtered by the renderer
  const DIST_RADIUS = 8;
  const DN = N.map((n) => Math.ceil((n - 1) / 2) + 1);
  const dTilesX = Math.ceil(Math.sqrt(DN[2] * DN[1] / DN[0])), dTilesY = Math.ceil(DN[2] / dTilesX);
  const dist = U.target(DN[0] * dTilesX, DN[1] * dTilesY, ['r16f'], { linear: true });
  const distMid = U.target(DN[0] * dTilesX, DN[1] * dTilesY, ['r16f']);
  const iso = +(opts.iso ?? 0.2);
  // PBF: kernel radius 1.3 dx (about 2.1 rest spacings), neighbour cell h / 2
  let pbf = null;
  if (solver === 'pbf') {
    const h = +(opts.kernel ?? 1.3 * dx), cell = h / 2;
    const cn = [0, 1, 2].map((i) => Math.ceil((bmax[i] - bmin[i]) / cell) + 1);
    const tx = Math.ceil(Math.sqrt(cn[2] * cn[1] / cn[0])), ty = Math.ceil(cn[2] / tx);
    pbf = { h, cell, cn, tx, cells: U.target(cn[0] * tx, cn[1] * ty, ['rgba32f']), work: U.pair(PW, PH, ['rgba32f', 'rgba32f']),
      lambda: U.target(PW, PH, ['rgba32f']), iterations: Math.max(1, opts.iterations ?? preset.pbfIterations) };
  }
  let hf = null;
  if (hfOpt) {
    const hw = Math.max(8, Math.round((bmax[0] - bmin[0]) / hfOpt.cell)), hh = Math.max(8, Math.round((bmax[2] - bmin[2]) / hfOpt.cell));
    hf = { w: hw, h: hh, rect: [bmin[0], bmin[2], bmax[0] - bmin[0], bmax[2] - bmin[2]], cell: (bmax[0] - bmin[0]) / hw,
      state: U.pair(hw, hh, ['rgba32f'], { linear: true }), flux: U.pair(hw, hh, ['rgba32f']),
      terrain: U.target(hw, hh, ['rgba32f']), src: U.target(hw, hh, [blendFmt]) };
  }
  const sheet = +(opts.sheet ?? 0.45 * dx);
  let film = null;
  if (filmOpt) film = { state: U.pair(atlasW, atlasH, ['rgba16f'], { linear: true }), src: U.target(atlasW, atlasH, ['rgba16f']) };

  // ---- emitters / drains
  const em = { count: 0, pos: new Float32Array(MAX_EMIT * 4), dir: new Float32Array(MAX_EMIT * 4), range: new Float32Array(MAX_EMIT * 4),
    carrier: new Float32Array(MAX_EMIT * 4), rate: new Float32Array(MAX_EMIT), acc: new Float32Array(MAX_EMIT) };
  const dr = { count: 0, pos: new Float32Array(MAX_DRAIN * 4), rate: new Float32Array(MAX_DRAIN) };
  let cursor = 0, frame = 0, emitted = 0;

  function setEmitters(list = []) {
    em.count = Math.min(MAX_EMIT, list.length);
    for (let i = 0; i < em.count; i++) {
      const e = list[i], d = e.dir, l = Math.hypot(d[0], d[1], d[2]) || 1;
      const speed = Math.min(e.speed ?? 1, maxSpeed * 0.92), rate = Math.max(0, e.rate ?? 0);
      // the stream leaves at rest density: its cross-section follows from the flow and the (possibly clamped) speed
      const rFlow = Math.sqrt(rate * particleVolume / (Math.PI * Math.max(speed, 1e-3)));
      em.pos.set([e.pos[0], e.pos[1], e.pos[2], e.fan ? (e.radius ?? dx) : Math.max(e.radius ?? 0, rFlow, 0.35 * dx)], i * 4);
      em.dir.set([d[0] / l, d[1] / l, d[2] / l, speed], i * 4);
      em.range[i * 4 + 2] = e.spread ?? 0.03;
      em.carrier.set(e.carrier ? [e.carrier[0], e.carrier[1], e.carrier[2], e.fan ?? 0] : [0, 0, 0, e.fan ?? 0], i * 4);
      em.rate[i] = Math.max(0, e.rate ?? 0);
    }
  }
  function setDrains(list = []) {
    dr.count = Math.min(MAX_DRAIN, list.length);
    for (let i = 0; i < dr.count; i++) {
      dr.pos.set([list[i].pos[0], list[i].pos[1], list[i].pos[2], list[i].radius ?? 0.03], i * 4);
      dr.rate[i] = list[i].rate ?? hfOpt?.drainRate ?? 0.35;
    }
  }
  function setColliderUniforms(values = {}) { Object.assign(colliderU, values); }

  const common = () => ({ uBMin: bmin, uDx: dx, uN: N, uTilesX: tilesX, uPSize: [PW, PH], uDt: dt, uPpc: ppc, uFrame: frame });
  const particleU = (first) => ({
    ...common(), ...colliderU,
    uEmitCount: em.count, uEmPos: em.pos, uEmDir: em.dir, uEmRange: em.range, uEmCarrier: em.carrier,
    uSplashRange: splashRange, uRadius: radius, uRestitution: P.restitution, uFriction: P.friction, uMaxSpeed: maxSpeed, uMaxAge: P.maxAge,
    uBMax: bmax, uClear: first ? 1 : 0, uSettleSpeed: P.settleSpeed, uSettleRate: P.settleRate, uAbsorb: P.absorb, uWallAbsorb: P.wallAbsorb, uDrag: P.drag, uSpray: P.spray, uSplashSpeed: P.splashSpeed, uSplashChance: P.splashChance,
    uHf: hf ? hf.state.read.tex[0] : null, uHfRect: hf ? hf.rect : [0, 0, 1, 1], uHfOn: hf ? 1 : 0, uFilmOn: film ? 1 : 0,
    uHfMin: hfOpt?.minDepth ?? 1, uPVol: particleVolume, uHfCell: hf?.cell ?? 1,
  });
  const splashRange = new Float32Array(2);

  function allocate() {
    // ring-buffer ranges for this substep
    for (let i = 0; i < em.count; i++) {
      em.acc[i] += em.rate[i] * dt;
      const n = Math.min(Math.floor(em.acc[i]), total >> 3);
      em.acc[i] -= Math.floor(em.acc[i]);
      em.range[i * 4] = cursor; em.range[i * 4 + 1] = n;
      cursor = (cursor + n) % total; emitted += n;
    }
    splashRange[0] = cursor; splashRange[1] = hf ? P.splashSlots : 0;
    cursor = (cursor + splashRange[1]) % total;
  }

  function stepMpm(first) {
    // particle -> grid
    U.bind(raw, { clear: true, blend: 'add' });
    prog.p2g.use({ ...common(), uP: part.read.tex[0], uV: part.read.tex[1], uC0: part.read.tex[2], uC1: part.read.tex[3], uC2: part.read.tex[4],
      uStiff: sound * sound, uVisc: P.viscosity, uMode: 0, uAerSpeed: P.aerSpeed });
    U.points(total, 3);
    // grid update
    U.bind(grid);
    prog.grid.use({ ...common(), uRaw: raw.tex[0], uGravity: gravity });
    U.quad();
    // grid -> particle, advect, collide, emit, convert
    U.bind(part.write);
    prog.g2p.use({ ...particleU(first), uP: part.read.tex[0], uV: part.read.tex[1], uGrid: grid.tex[0] });
    U.quad();
    part.swap();
  }

  function stepPbf(first) {
    const cu = { uCell: pbf.cell, uCN: pbf.cn, uCTilesX: pbf.tx, uH: pbf.h, uRho0: ppc / (dx * dx * dx) };
    U.bind(pbf.work.write);
    prog.predict.use({ ...particleU(first), uP: part.read.tex[0], uV: part.read.tex[1], uGravity: gravity });
    U.quad();
    pbf.work.swap();
    U.bind(pbf.cells, { clear: true });
    gl.enable(gl.BLEND); gl.blendEquation(gl.MAX); gl.blendFunc(gl.ONE, gl.ONE);
    prog.cells.use({ ...common(), ...cu, uP: pbf.work.read.tex[0] });
    U.points(total);
    for (let it = 0; it < pbf.iterations; it++) {
      const last = it === pbf.iterations - 1;
      U.bind(pbf.lambda);
      prog.lambda.use({ ...common(), ...cu, uP: pbf.work.read.tex[0], uCells: pbf.cells.tex[0], uRelaxEps: 6 / (pbf.h * pbf.h) });
      U.quad();
      U.bind(last ? part.write : pbf.work.write);
      prog.delta.use({ ...particleU(first), ...cu, uP: pbf.work.read.tex[0], uV: pbf.work.read.tex[1], uL: pbf.lambda.tex[0], uP0: part.read.tex[0],
        uCells: pbf.cells.tex[0], uLast: last ? 1 : 0, uXsph: opts.xsph ?? 0.05, uScorr: opts.scorr ?? 0 });
      U.quad();
      if (!last) pbf.work.swap();
    }
    part.swap();
  }

  function deposits() {
    if (hf) {
      U.bind(hf.src, { clear: true, blend: 'add' });
      prog.deposit.use({ ...common(), uP: part.read.tex[0], uV: part.read.tex[1], uTarget: 0, uHfRect: hf.rect, uPVol: particleVolume, uHfCell: hf.cell });
      U.points(total);
    }
    if (film) {
      U.bind(film.src, { clear: true, blend: 'add-max' });
      prog.deposit.use({ ...common(), uP: part.read.tex[0], uV: part.read.tex[1], uTarget: 1, uHfRect: hf ? hf.rect : [0, 0, 1, 1], uPVol: particleVolume, uHfCell: hf?.cell ?? 1 });
      U.points(total);
    }
  }

  function stepHeightfield(fdt) {
    const it = hfOpt.iterations, hdt = fdt / it;
    for (let i = 0; i < it; i++) {
      U.bind(hf.flux.write);
      prog.flux.use({ uHf: hf.state.read.tex[0], uFlux: hf.flux.read.tex[0], uTerrain: hf.terrain.tex[0], uDt: hdt, uCell: hf.cell, uG: Math.hypot(...gravity), uDamp: 0.999, uFric: 3 * (hfOpt.viscosity ?? 1e-6), uMaxDepth: hfOpt.maxPipeDepth ?? Math.min(0.03, (0.45 * hf.cell / hdt) ** 2 / Math.hypot(...gravity)) });
      U.quad();
      hf.flux.swap();
      U.bind(hf.state.write);
      prog.depth.use({ uHf: hf.state.read.tex[0], uFlux: hf.flux.read.tex[0], uTerrain: hf.terrain.tex[0], uSrc: hf.src.tex[0], uFilm: film ? film.state.read.tex[0] : null,
        uDt: hdt, uCell: hf.cell, uSrcOn: i === 0 ? 1 : 0, uFilmRun: film ? filmOpt.runoff : 0, uEvap: hfOpt.evaporation, uHfRect: hf.rect,
        uDrainCount: dr.count, uDrain: dr.pos, uDrainRate: dr.rate, uBMin: bmin, uDx: dx, uN: N, uTilesX: tilesX });
      U.quad();
      hf.state.swap();
    }
  }

  function stepFilm(fdt) {
    U.bind(film.state.write);
    prog.film.use({ ...common(), ...colliderU, uFilm: film.state.read.tex[0], uSrc: film.src.tex[0], uHf: hf ? hf.state.read.tex[0] : null,
      uHfRect: hf ? hf.rect : [0, 0, 1, 1], uHfOn: hf ? 1 : 0, uFrameDt: fdt, uMobility: filmOpt.mobility, uFilmMax: filmOpt.max, uFilmRun: filmOpt.runoff,
      uMass: raw ? raw.tex[0] : null, uMassOn: raw ? 1 : 0, uCoverTime: filmOpt.cover,
      uDry: filmOpt.dry, uSpread: filmOpt.spread, uWetRef: filmOpt.wetRef, uRivulet: filmOpt.rivulet, uGravity: gravity });
    U.quad();
    film.state.swap();
  }

  // the render passes run on the render volume's grid: same shaders, the fine grid's layout in the common uniforms
  // (uPpc = particles per RENDER cell at rest density)
  const vppc = ppc / (VS * VS * VS);
  const commonVol = () => ({ ...common(), uDx: vdx, uN: VN, uTilesX: vTilesX, uPpc: vppc });
  function renderVolume() {
    U.bind(splat, { clear: true, blend: 'add' });
    // 6 instances: 3 z slices x 2 half-weight copies of each particle, displaced along +-velocity (streaks, not beads)
    prog.p2g.use({ ...commonVol(), uP: part.read.tex[0], uV: part.read.tex[1], uMode: 1, uAerSpeed: P.aerSpeed, uStiff: 0, uVisc: 0,
      uSimPpc: ppc, uDropBoost: opts.dropBoost ?? Math.max(1, 2.5 * vppc), uStretch: (opts.stretch ?? 0.6) * vdx / maxSpeed });
    U.points(total, 6);
    U.bind(vol);
    prog.smooth.use({ ...commonVol(), uSplat: splat.tex[0], uFilm: film ? film.state.read.tex[0] : null, uSheet: film ? sheet : 0,
      uFilmMax: filmOpt?.max ?? 1, uIso: iso, uFDx: dx, uFN: N, uFTilesX: tilesX });
    U.quad();
    // distance field of the particle liquid: seed, then one pass per axis
    const du = { ...commonVol(), uDN: DN, uDTilesX: dTilesX, uVS: VS, uRadius: DIST_RADIUS, uCell: 2 * dx };
    for (let pass = 0; pass < 4; pass++) {
      U.bind(pass % 2 ? dist : distMid);
      prog.dist.use({ ...du, uSrc: pass === 0 ? vol.tex[0] : (pass % 2 ? distMid : dist).tex[0], uPass: pass });
      U.quad();
    }
    // coarse occupancy: block maximum, then dilation by one block
    const cu = { ...commonVol(), uCoarseN: CN, uCoarseTilesX: cTilesX, uBlock: 4 * VS };
    U.bind(coarseMid);
    prog.coarse.use({ ...cu, uVol: vol.tex[0], uPass: 0 });
    U.quad();
    U.bind(coarse);
    prog.coarse.use({ ...cu, uVol: coarseMid.tex[0], uPass: 1 });
    U.quad();
  }

  function rebakeTerrain() {
    if (!hf) return;
    U.bind(hf.terrain);
    prog.terrain.use({ ...common(), ...colliderU, uHfRect: hf.rect, uHfSize: [hf.w, hf.h], uTop: bmax[1] - dx, uBottom: bmin[1] });
    U.quad();
    terrainBaked = true;
  }
  let terrainBaked = false;

  function reset() {
    for (const t of [part.read, part.write]) { U.bind(t); prog.clear.use({}); U.quad(); }
    const zero = [splat, vol, coarse, coarseMid, dist, distMid, ...(hf ? [hf.state.read, hf.state.write, hf.flux.read, hf.flux.write, hf.src] : []), ...(film ? [film.state.read, film.state.write, film.src] : [])];
    for (const t of zero) U.bind(t, { clear: true });
    cursor = 0; frame = 0; emitted = 0; em.acc.fill(0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  // advance by fdt seconds (the solver always takes `substeps` steps of frameDt / substeps: call once per 1/60 s frame)
  function step(fdt = frameDt) {
    if (hf && !terrainBaked) rebakeTerrain();
    for (let s = 0; s < substeps; s++) {
      frame++;
      allocate();
      if (solver === 'mpm') stepMpm(s === 0); else stepPbf(s === 0);
    }
    deposits();
    if (hf) stepHeightfield(fdt);
    if (film) stepFilm(fdt);
    renderVolume();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
  }

  // debug / tests: synchronous readback (slow)
  function readStats() {
    const out = { alive: 0, pending: 0, pool: 0, film: 0, maxSpeed: 0, minY: Infinity, nan: 0 };
    const buf = new Float32Array(total * 4), vb = new Float32Array(total * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, part.read.fbo);
    gl.readBuffer(gl.COLOR_ATTACHMENT0); gl.readPixels(0, 0, PW, PH, gl.RGBA, gl.FLOAT, buf);
    gl.readBuffer(gl.COLOR_ATTACHMENT1); gl.readPixels(0, 0, PW, PH, gl.RGBA, gl.FLOAT, vb);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    let sx = 0, sy = 0, sz = 0;
    for (let i = 0; i < total; i++) {
      const w = buf[i * 4 + 3];
      if (!(w === w) || !(buf[i * 4] === buf[i * 4])) out.nan++;
      if (w >= 0) { out.alive++; sx += buf[i * 4]; sy += buf[i * 4 + 1]; sz += buf[i * 4 + 2]; out.minY = Math.min(out.minY, buf[i * 4 + 1]);
        out.maxSpeed = Math.max(out.maxSpeed, Math.hypot(vb[i * 4], vb[i * 4 + 1], vb[i * 4 + 2])); }
      else if (w < -1.5) out.pending++;
    }
    out.centroid = out.alive ? [sx / out.alive, sy / out.alive, sz / out.alive] : null;
    if (hf) {
      const hb = new Float32Array(hf.w * hf.h * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, hf.state.read.fbo); gl.readPixels(0, 0, hf.w, hf.h, gl.RGBA, gl.FLOAT, hb);
      let s = 0, mx = 0; for (let i = 0; i < hf.w * hf.h; i++) { s += hb[i * 4]; mx = Math.max(mx, hb[i * 4]); }
      out.pool = s * hf.cell * hf.cell; out.poolMax = mx;
    }
    if (film) {
      const fb = new Float32Array(atlasW * atlasH * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, film.state.read.fbo); gl.readPixels(0, 0, atlasW, atlasH, gl.RGBA, gl.FLOAT, fb);
      let s = 0, wet = 0; for (let i = 0; i < atlasW * atlasH; i++) { s += fb[i * 4]; if (fb[i * 4 + 3] > 0.5) wet++; }
      out.filmSum = s; out.wetNodes = wet;
    }
    out.emitted = emitted;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return out;
  }

  function dispose() {
    for (const t of [part, raw, grid, splat, vol, coarse, coarseMid, dist, distMid, pbf?.cells, pbf?.work, pbf?.lambda, hf?.state, hf?.flux, hf?.terrain, hf?.src, film?.state, film?.src]) t?.dispose?.();
    for (const p of Object.values(prog)) p.dispose();
  }

  reset();
  return {
    solver, step, reset, rebakeTerrain, dispose, setEmitters, setDrains, setColliderUniforms, readStats,
    get textures() { return { volume: vol.tex[0], coarse: coarse.tex[0], dist: dist.tex[0], height: hf ? hf.state.read.tex[0] : null, film: film ? film.state.read.tex[0] : null }; },
    info: Object.freeze({ solver, bounds: [bmin, bmax], cell: dx, grid: N, tilesX, atlas: [atlasW, atlasH], coarseGrid: CN, coarseTilesX: cTilesX,
      volume: Object.freeze({ scale: VS, cell: vdx, grid: VN, tilesX: vTilesX, atlas: [vAtlasW, vAtlasH] }), iso,
      // margin: how far the liquid can reach beyond a seeded node (half a cell diagonal + filtering slack)
      dist: Object.freeze({ cell: 2 * dx, grid: DN, tilesX: dTilesX, margin: 2 * dx, far: (DIST_RADIUS + 1) * 2 * dx }),
      particles: total, particleSize: [PW, PH], substeps, dt, frameDt, ppc, sound, maxSpeed, particleVolume, radius,
      heightfield: hf ? { size: [hf.w, hf.h], rect: hf.rect, cell: hf.cell, minDepth: hfOpt.minDepth } : null, film: film ? { max: filmOpt.max } : null,
      formats: { scatter: blendFmt }, ext: U.ext }),
    get frame() { return frame; },
  };
}
