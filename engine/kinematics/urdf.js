// URDF loader (subset needed for kinematics): <link>, <joint> with <parent>, <child>, <origin xyz rpy>,
// <axis xyz>, <limit lower upper>. Dependency-free (no DOMParser) so it runs in node, workers and pages.
// Optional extension: <stepsdf:sdf instance=".."/> inside a link's <visual> lists the SDF instances
// carried by that link.
import * as M4 from './mat4.js';
import { KinematicChain } from './chain.js';

const num3 = (s, d = [0, 0, 0]) => (s ? s.trim().split(/\s+/).map(Number) : d);
const attrs = (s) => {
  const o = {};
  for (const m of s.matchAll(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) o[m[1]] = m[3] ?? m[4];
  return o;
};

/** parse URDF text -> {name, links:[{name, instances}], joints:[{name, type, parent, child, xyz, rpy, axis, lower, upper}]} (SI units) */
export function parseURDF(text) {
  const src = String(text).replace(/<!--[\s\S]*?-->/g, '');
  const robot = attrs((src.match(/<robot\b([^>]*)>/) || [, ''])[1]);
  const links = [];
  for (const m of src.matchAll(/<link\b([^>]*?)(\/>|>([\s\S]*?)<\/link>)/g)) {
    const a = attrs(m[1]);
    const body = m[3] || '';
    const instances = [...body.matchAll(/<stepsdf:sdf\b([^>]*)\/?>/g)].map((x) => +attrs(x[1]).instance).filter(Number.isFinite);
    links.push({ name: a.name, instances });
  }
  const joints = [];
  for (const m of src.matchAll(/<joint\b([^>]*)>([\s\S]*?)<\/joint>/g)) {
    const a = attrs(m[1]);
    const body = m[2];
    const tag = (t) => { const x = body.match(new RegExp(`<${t}\\b([^>]*)\\/?>`)); return x ? attrs(x[1]) : null; };
    const origin = tag('origin') || {};
    const limit = tag('limit') || {};
    joints.push({
      name: a.name, type: a.type, parent: tag('parent')?.link, child: tag('child')?.link,
      xyz: num3(origin.xyz), rpy: num3(origin.rpy), axis: num3(tag('axis')?.xyz, [1, 0, 0]),
      lower: limit.lower != null ? +limit.lower : null, upper: limit.upper != null ? +limit.upper : null,
    });
  }
  return { name: robot.name || '', links, joints };
}

/**
 * Chain from URDF (text or parseURDF result). Converted to mm / deg by default (lengthScale 1000)
 * so URDF and the JSON mirror drive the same API.
 */
export function chainFromURDF(urdf, { lengthScale = 1000, root } = {}) {
  const u = typeof urdf === 'string' ? parseURDF(urdf) : urdf;
  const links = u.links.map((l) => ({ name: l.name, parent: -1, joint: null, instances: l.instances }));
  const idx = new Map(links.map((l, i) => [l.name, i]));
  const R2D = 180 / Math.PI;
  for (const j of u.joints) {
    const ci = idx.get(j.child);
    if (ci == null) continue;
    if (idx.has(j.parent)) links[ci].parent = idx.get(j.parent);
    const t = String(j.type).toLowerCase();
    const rot = t === 'revolute' || t === 'continuous';
    const lin = t === 'prismatic';
    const k = rot ? R2D : lengthScale;
    let min = j.lower != null ? j.lower * k : null, max = j.upper != null ? j.upper * k : null;
    if (t === 'continuous' || (rot && (min == null || max == null))) { min = -180; max = 180; }
    links[ci].joint = {
      name: j.name, type: rot ? 'rotary' : lin ? 'linear' : 'fixed', axis: j.axis, pivot: [0, 0, 0],
      origin: M4.fromXyzRpy(j.xyz.map((v) => v * lengthScale), j.rpy),
      min, max, home: 0, label: j.name, continuous: t === 'continuous',
    };
  }
  return new KinematicChain(links, { root });
}
