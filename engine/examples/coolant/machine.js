// Generic benchtop mill: kinematic chain (engine/kinematics), a 20 s machining script and the pose -> shader uniforms
// (mcHead / mcHeadVel of ./machine.glsl.js). No renderer dependency (runs in node).
//   chain: base -> xAxis (prismatic, world +x) -> zAxis (prismatic, world +y = the machine's Z) -> spindle (continuous, about +y)
//   machine Z value 0 = tool tip on the workpiece top; link `zAxis` origin = spindle nose face centre.
import { KinematicChain, mat4 } from '../../kinematics/index.js';

export const TABLE_TOP_Y = 0.10;
export const WORK_TOP_Y = 0.19;
export const WORKPIECE = [[-0.06, 0.125, -0.035], [0.06, 0.19, 0.035]];
export const TOOL_LENGTH = 0.08;           // nose face -> tool tip (35 mm holder + 45 mm stick-out)
export const TOOL_RADIUS = 0.008;
export const HEAD_Y0 = WORK_TOP_Y + TOOL_LENGTH;   // head (zAxis link) world y at Z = 0
export const X_RANGE = [-0.10, 0.10];
export const Z_RANGE = [-0.002, 0.12];
export const DRAIN = [0.26, 0.016, 0.17];
export const BOUNDS = [[-0.32, 0, -0.24], [0.32, 0.48, 0.24]];
/** trough floor height at (x, z) (same plane as mcFloorY in the GLSL) */
export const troughFloorY = (x, z) => 0.031 - 0.04 * x - 0.03 * z;

const DURATION = 20;
const RPM = 6000;
const HOME = { x: 0, z: 0.12 };
const SPIN_UP = [0, 1.0], SPIN_DOWN = [17.5, 19.5];

// timed blocks. Moves ease (smoothstep) from the previous pose to (x, z) over [t0, t1]; M codes are instantaneous.
const mv = (t0, t1, g, x, z, f) => ({ t0, t1, kind: 'move', x, z,
  code: `${g} X${(x * 1000).toFixed(1)} Z${(z * 1000).toFixed(1)}${f ? ` F${f}` : ''}` });
const mc = (t, code) => ({ t0: t, t1: t, kind: 'mcode', code });
const PROGRAM = [
  mc(0, 'M03 S6000'),
  mv(0, 1.5, 'G0', -0.085, 0.010),
  mc(1.5, 'M08'),
  mv(1.5, 2.0, 'G1', -0.085, -0.001, 600),
  mv(2.0, 5.0, 'G1', 0.085, -0.001, 3400),        // pass 1
  mv(5.0, 5.4, 'G0', 0.085, 0.020),
  mv(5.4, 6.4, 'G0', -0.085, 0.020),
  mv(6.4, 6.8, 'G1', -0.085, -0.002, 600),
  mv(6.8, 9.8, 'G1', 0.085, -0.002, 3400),        // pass 2
  mv(9.8, 10.2, 'G0', 0.085, 0.020),
  mv(10.2, 11.0, 'G0', -0.030, 0.030),
  mc(11, 'M09'),
  mv(11.0, 12.0, 'G0', -0.030, 0.012),
  mc(12, 'M88'),
  mv(12.0, 12.6, 'G1', -0.030, -0.002, 300),      // peck 1a
  mv(12.6, 13.0, 'G0', -0.030, 0.008),
  mv(13.0, 13.6, 'G1', -0.030, -0.002, 300),      // peck 1b
  mv(13.6, 13.9, 'G0', -0.030, 0.040),         // retract and dwell: the through-tool jet stands free above the part
  mv(14.2, 14.8, 'G0', 0.030, 0.040),
  mv(14.8, 15.4, 'G1', 0.030, -0.002, 300),       // peck 2a
  mv(15.4, 15.8, 'G0', 0.030, 0.008),
  mv(15.8, 16.4, 'G1', 0.030, -0.002, 300),       // peck 2b
  mv(16.4, 17.0, 'G0', 0.030, 0.020),
  mc(17, 'M89'),
  mc(17.5, 'M05'),
  mv(17.5, 19.0, 'G0', HOME.x, HOME.z),
  mc(20, 'M30'),
];
const MOVES = PROGRAM.filter((b) => b.kind === 'move');
const MCODES = PROGRAM.filter((b) => b.kind === 'mcode');

// pose (x, z) and its time derivative
function pose(t) {
  let x = HOME.x, z = HOME.z, vx = 0, vz = 0;
  for (const m of MOVES) {
    if (t <= m.t0) break;
    const T = m.t1 - m.t0;
    if (t >= m.t1) { x = m.x; z = m.z; continue; }
    const u = (t - m.t0) / T, s = u * u * (3 - 2 * u), ds = 6 * u * (1 - u) / T;
    vx = (m.x - x) * ds; vz = (m.z - z) * ds;
    x += (m.x - x) * s; z += (m.z - z) * s;
    break;
  }
  return { x, z, vx, vz };
}

// spindle speed fraction (0..1) and its integral (s)
function spin(t) {
  const [a0, a1] = SPIN_UP, [b0, b1] = SPIN_DOWN;
  const ramp = (u) => u * u * (3 - 2 * u), iramp = (u) => u * u * u - 0.5 * u * u * u * u;   // integral of ramp, 0..u
  const cl = (u) => Math.min(1, Math.max(0, u));
  const Ta = a1 - a0, Tb = b1 - b0;
  const ua = cl((t - a0) / Ta), ub = cl((t - b0) / Tb);
  const frac = t < a1 ? ramp(ua) : 1 - ramp(ub);
  let turns = Ta * iramp(ua) + Math.max(0, Math.min(t, b0) - a1);
  if (t > b0) turns += Tb * (ub - iramp(ub));
  return { frac, integral: turns };
}

function stateAt(tIn) {
  const t = Math.min(DURATION, Math.max(0, +tIn || 0));
  const p = pose(t), s = spin(t);
  const w0 = -RPM * 2 * Math.PI / 60;            // M03: clockwise seen from above = negative about +y
  const spindleAngle = w0 * s.integral, spindleOmega = w0 * s.frac;
  const active = MCODES.filter((b) => b.t0 <= t).map((b) => b.code);
  const on = (a, b) => { let v = false; for (const c of active) { if (c === a) v = true; else if (c === b) v = false; } return v; };
  return {
    t, x: p.x, z: p.z, spindleAngle, spindleRpm: RPM * s.frac,
    joints: { xAxis: p.x, zAxis: p.z, spindle: spindleAngle },
    flood: on('M08', 'M09'), tsc: on('M88', 'M89'), mcodes: active,
    head: [p.x, HEAD_Y0 + p.z, 0], headVel: [p.vx, p.vz, 0], spindleOmega,
    toolTip: [p.x, WORK_TOP_Y + p.z, 0], toolAxis: [0, -1, 0],
  };
}

export function createMachine() {
  const chain = new KinematicChain([
    { name: 'base', parent: -1, joint: null },
    { name: 'xAxis', parent: 0, joint: { name: 'xAxis', type: 'linear', axis: [1, 0, 0], min: X_RANGE[0], max: X_RANGE[1], home: HOME.x, unit: 'm', label: 'X' } },
    { name: 'zAxis', parent: 1, joint: { name: 'zAxis', type: 'linear', axis: [0, 1, 0], origin: mat4.translation(0, HEAD_Y0, 0), min: Z_RANGE[0], max: Z_RANGE[1], home: HOME.z, unit: 'm', label: 'Z' } },
    { name: 'spindle', parent: 2, joint: { name: 'spindle', type: 'rotary', axis: [0, 1, 0], pivot: [0, 0, 0], min: -Math.PI, max: Math.PI, home: 0, continuous: true, unit: 'rad', label: 'S' } },
  ], { angleUnit: 'rad' });

  function apply(t) {
    const s = stateAt(t);
    chain.set('xAxis', s.joints.xAxis);
    chain.set('zAxis', s.joints.zAxis);
    chain.set('spindle', s.joints.spindle);
    chain.update();
    const h = chain.world('zAxis'), sp = chain.world('spindle');
    const angle = Math.atan2(sp[8], sp[0]);       // rotation about +y (column-major)
    s.uniforms = {
      mcHead: [h[12], h[13], h[14], angle],
      mcHeadVel: [s.headVel[0], s.headVel[1], s.headVel[2], s.spindleOmega],
    };
    return s;
  }

  return {
    chain, program: PROGRAM, duration: DURATION, stateAt, apply,
    // coolant nozzle exits in `zAxis` link-local coordinates (dir: unit aim direction toward the tool tip; extra to the contract)
    nozzles: [
      { id: 'flood-left', link: 'zAxis', pos: [-0.034, -0.015, 0.025], dir: [0.4386, -0.8386, -0.3225], kind: 'flood' },
      { id: 'flood-right', link: 'zAxis', pos: [0.034, -0.015, 0.025], dir: [-0.4386, -0.8386, -0.3225], kind: 'flood' },
    ],
    toolTipLocal: { link: 'zAxis', pos: [0, -TOOL_LENGTH, 0], axis: [0, -1, 0] },
    toolRadius: TOOL_RADIUS,
    bounds: BOUNDS,
    drains: [{ pos: DRAIN, radius: 0.03 }],
    tableTopY: TABLE_TOP_Y, workTopY: WORK_TOP_Y, workpiece: WORKPIECE, troughFloorY,
    limits: { xAxis: X_RANGE, zAxis: Z_RANGE },
  };
}
