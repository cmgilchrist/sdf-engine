// Deterministic content hash of plain data (sim snapshots, heightfields), identical in node, a page and a Web Worker.
// Numbers hash by their exact float64 bits (so 1e-17 differences show), object keys in sorted order, typed arrays by
// their element values. Two independent 32-bit FNV-1a lanes -> 16 hex chars. Not cryptographic; it is a fingerprint.
//
//   hashValue(sim.snapshot())  ->  'a1b2c3d4e5f60718'

const f64 = new Float64Array(1), u32 = new Uint32Array(f64.buffer);

export function createHasher() {
  let a = 0x811c9dc5 | 0, b = 0x01000193 ^ 0x5bd1e995;
  const word = (w) => {
    for (let s = 0; s < 32; s += 8) {
      const c = (w >>> s) & 0xff;
      a = Math.imul(a ^ c, 0x01000193);
      b = Math.imul(b ^ c ^ (a >>> 24), 0x01000193);
    }
  };
  const num = (x) => { f64[0] = x; word(u32[0]); word(u32[1]); };
  const str = (s) => { word(s.length); for (let i = 0; i < s.length; i++) word(s.charCodeAt(i)); };
  function value(v) {
    if (v === null) return word(1);
    switch (typeof v) {
      case 'undefined': return word(2);
      case 'boolean': return word(v ? 3 : 4);
      case 'number': word(5); return num(v);
      case 'string': word(6); return str(v);
      case 'bigint': word(7); return str(v.toString());
      case 'function': throw new Error('hashValue: functions are not plain data');
    }
    if (ArrayBuffer.isView(v)) {
      word(8); str(v.constructor.name); word(v.length);
      for (let i = 0; i < v.length; i++) num(Number(v[i]));
      return;
    }
    if (Array.isArray(v)) { word(9); word(v.length); for (const x of v) value(x); return; }
    if (v instanceof Map) { word(10); value([...v.entries()].sort((p, q) => (String(p[0]) < String(q[0]) ? -1 : 1))); return; }
    const keys = Object.keys(v).sort();
    word(11); word(keys.length);
    for (const k of keys) { str(k); value(v[k]); }
  }
  return {
    value(v) { value(v); return this; },
    digest() { return ((a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0')); },
  };
}

/** 16-hex fingerprint of any plain data. */
export function hashValue(...vals) {
  const h = createHasher();
  for (const v of vals) h.value(v);
  return h.digest();
}
