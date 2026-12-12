// node engine/examples/coolant/machine.test.mjs — machining script / kinematics checks (no dependencies).
import { createMachine, WORK_TOP_Y, X_RANGE, Z_RANGE, TOOL_LENGTH } from './machine.js';

let failed = 0;
const check = (name, ok, info = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? ` (${info})` : ''}`); if (!ok) failed++; };
const m = createMachine();
const N = m.duration * 600;

check('duration is 20 s', m.duration === 20);
check('chain links', ['base', 'xAxis', 'zAxis', 'spindle'].every((n) => m.chain.byName.has(n)));
check('program blocks ordered and inside [0, duration]', m.program.every((b, i) => b.t0 <= b.t1 && b.t0 >= 0 && b.t1 <= m.duration && (i === 0 || b.t0 >= m.program[i - 1].t0)));

// determinism
let det = true;
for (const t of [0, 0.37, 1.5, 4.2, 11, 12.345, 17.5, 19.99, 20]) det &&= JSON.stringify(m.stateAt(t)) === JSON.stringify(createMachine().stateAt(t));
check('stateAt deterministic', det);

// continuity, limits, tip depth, velocity consistency
let maxStep = 0, minTip = 1e9, maxTip = -1e9, lim = true, maxVelErr = 0, maxAngStep = 0;
let prev = m.stateAt(0);
for (let i = 1; i <= N; i++) {
  const t = i / 600, s = m.stateAt(t);
  maxStep = Math.max(maxStep, Math.hypot(s.head[0] - prev.head[0], s.head[1] - prev.head[1], s.head[2] - prev.head[2]));
  maxAngStep = Math.max(maxAngStep, Math.abs(s.spindleAngle - prev.spindleAngle));
  minTip = Math.min(minTip, s.toolTip[1]); maxTip = Math.max(maxTip, s.toolTip[1]);
  lim &&= s.joints.xAxis >= X_RANGE[0] && s.joints.xAxis <= X_RANGE[1] && s.joints.zAxis >= Z_RANGE[0] && s.joints.zAxis <= Z_RANGE[1];
  if (i < N) {
    const h = 1e-4, a = m.stateAt(t - h), b = m.stateAt(t + h);
    for (let k = 0; k < 3; k++) maxVelErr = Math.max(maxVelErr, Math.abs((b.head[k] - a.head[k]) / (2 * h) - s.headVel[k]));
    maxVelErr = Math.max(maxVelErr, Math.abs((b.spindleAngle - a.spindleAngle) / (2 * h) - s.spindleOmega) * 1e-3);
  }
  prev = s;
}
check('head continuity (step < 2 mm per 1/600 s)', maxStep < 0.002, `max ${(maxStep * 1000).toFixed(3)} mm`);
check('spindle angle continuity', maxAngStep < 2 * Math.PI * 100 / 600 * 1.01, `max ${maxAngStep.toFixed(3)} rad`);
check('tool tip never more than 2 mm below the workpiece top', minTip >= WORK_TOP_Y - 0.002 - 1e-9, `min ${(1000 * (minTip - WORK_TOP_Y)).toFixed(2)} mm`);
check('tool tip retracts ~0.12 m', Math.abs(maxTip - WORK_TOP_Y - 0.12) < 1e-9);
check('joints within limits', lim);
check('headVel / spindleOmega match finite differences', maxVelErr < 2e-3, `max err ${maxVelErr.toExponential(2)}`);

// M codes
const end = m.stateAt(m.duration).mcodes;
const at = (c) => end.findIndex((x) => x.startsWith(c));
check('M-code order M03 < M08 < M09 < M88 < M89 < M05', at('M03') === 0 && at('M03') < at('M08') && at('M08') < at('M09') && at('M09') < at('M88') && at('M88') < at('M89') && at('M89') < at('M05'), end.join(' '));
check('flood window', !m.stateAt(1.4).flood && m.stateAt(1.5).flood && m.stateAt(10.9).flood && !m.stateAt(11).flood);
check('through-spindle window', !m.stateAt(11.9).tsc && m.stateAt(12).tsc && m.stateAt(16.9).tsc && !m.stateAt(17).tsc);
check('spindle at speed while cutting, stopped at the end', m.stateAt(5).spindleRpm === 6000 && m.stateAt(0).spindleRpm === 0 && m.stateAt(20).spindleRpm === 0);
check('starts and ends at home', m.stateAt(0).z === 0.12 && m.stateAt(20).z === 0.12 && m.stateAt(20).x === 0);

// chain FK == stateAt
let fkErr = 0, angErr = 0, tipErr = 0;
for (let i = 0; i <= 400; i++) {
  const t = i / 20, a = m.apply(t), s = m.stateAt(t), w = m.chain.world('zAxis');
  for (let k = 0; k < 3; k++) {
    fkErr = Math.max(fkErr, Math.abs(w[12 + k] - s.head[k]), Math.abs(a.uniforms.mcHead[k] - s.head[k]));
    tipErr = Math.max(tipErr, Math.abs(w[12 + k] + m.toolTipLocal.pos[k] - s.toolTip[k]));
  }
  const d = a.uniforms.mcHead[3] - s.spindleAngle;
  angErr = Math.max(angErr, Math.abs(Math.atan2(Math.sin(d), Math.cos(d))));
  if (Math.abs(a.uniforms.mcHead[3]) > Math.PI + 1e-9) angErr = 1;
}
check('chain FK head == stateAt().head', fkErr < 1e-12, `err ${fkErr.toExponential(1)}`);
check('tool tip == head + toolTipLocal', tipErr < 1e-12 && m.toolTipLocal.pos[1] === -TOOL_LENGTH);
check('mcHead.w == wrapped spindle angle', angErr < 1e-6, `err ${angErr.toExponential(1)}`);

// static data
check('nozzles', m.nozzles.length === 2 && m.nozzles.every((n) => n.link === 'zAxis' && n.kind === 'flood' && n.pos.length === 3) && m.nozzles[0].id === 'flood-left' && m.nozzles[1].id === 'flood-right');
check('bounds / drain / table', m.bounds[1][1] === 0.48 && m.drains[0].radius === 0.03 && m.tableTopY === 0.10 && m.drains[0].pos[0] > 0.2 && m.drains[0].pos[2] > 0.1);
let inBox = true;
for (let i = 0; i <= 200; i++) { const s = m.stateAt(i / 10); inBox &&= s.head[1] + 0.09 <= 0.48 + 1e-9 && Math.abs(s.head[0]) + 0.06 < 0.30; }
check('head stays inside the enclosure box', inBox);

if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log('all machine checks passed');
