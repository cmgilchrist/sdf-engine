// GPU identification (slow / software GPU detection for the HUD and the adaptive-scale floor) and GPU timer queries
// (EXT_disjoint_timer_query_webgl2) with an async ring and optional per-pass timing (window.__labPassMs in the host).
// integrated / software renderers (the lab targets a discrete RTX PRO 4000 Blackwell GPU)
export const SLOW_GPU_RE = /Intel|UHD|Iris|Radeon\(TM\) Graphics|Radeon Graphics|Vega \d+ Graphics|Microsoft Basic|Basic Render|SwiftShader|llvmpipe|lavapipe|softpipe|Software|Mali|Adreno|PowerVR/i;

// "ANGLE (NVIDIA, NVIDIA RTX PRO 4000 Blackwell Laptop GPU (0x...) Direct3D11 vs_5_0 ps_5_0, D3D11)" -> "NVIDIA RTX PRO 4000 Blackwell Laptop GPU"
export function shortGpuName(name) {
  let s = String(name || "");
  const m = /^ANGLE \(([^,]*),\s*(.*)\)\s*$/.exec(s);
  if (m) s = m[2].replace(/,\s*[^,]*$/, "");
  s = s.replace(/\s*\(0x[0-9a-f]+\)/gi, "").replace(/\s+Direct3D.*$/i, "").replace(/\s+vs_\d.*$/i, "").trim();
  if (/SwiftShader/i.test(s)) return "SwiftShader (software)";
  return s || String(name || "unknown GPU");
}

export function detectGpuInfo(gl) {
  let rendererName = "", vendor = "";
  try {
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    rendererName = String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || "");
    vendor = String(gl.getParameter(dbg ? dbg.UNMASKED_VENDOR_WEBGL : gl.VENDOR) || "");
  } catch { /* context lost or blocked */ }
  const slow = SLOW_GPU_RE.test(rendererName);
  const short = shortGpuName(rendererName);
  const warning = slow
    ? `Running on ${short}: set Chrome to the NVIDIA GPU in Windows Graphics settings (Settings › System › Display › Graphics › Google Chrome › High performance), then restart Chrome.`
    : null;
  return Object.freeze({ renderer: rendererName, short, vendor, slow, warning });
}

// Async ring of TIME_ELAPSED queries. One query can be active at a time (GL rule), so passes are timed back to back.
// begin(meta) / end() around a pass; poll() delivers finished results to onResult(meta, ms) (disjoint results dropped).
// maxPending bounds the queries in flight (results arrive 1-3 frames late). Without the extension every call is a no-op.
export function createGpuTimers(gl, { onResult, maxPending = 6 } = {}) {
  const tq = gl.getExtension("EXT_disjoint_timer_query_webgl2");
  const free = [], pending = [];
  let active = null;
  return {
    supported: !!tq,
    get maxPending() { return maxPending; },
    set maxPending(v) { maxPending = Math.max(1, v | 0); },
    begin(meta) {
      if (!tq || active || pending.length > maxPending) return;
      const q = free.pop() || gl.createQuery();
      gl.beginQuery(tq.TIME_ELAPSED_EXT, q);
      active = { q, meta };
    },
    end() {
      if (!active) return;
      gl.endQuery(tq.TIME_ELAPSED_EXT);
      pending.push(active);
      active = null;
    },
    poll() {
      if (!tq) return;
      while (pending.length) {
        const p = pending[0];
        if (!gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) break;
        pending.shift();
        const disjoint = gl.getParameter(tq.GPU_DISJOINT_EXT);
        if (!disjoint) onResult?.(p.meta, gl.getQueryParameter(p.q, gl.QUERY_RESULT) / 1e6);
        free.push(p.q);
      }
    },
    dispose() { if (tq) for (const q of [...free, ...pending.map((p) => p.q)]) gl.deleteQuery(q); free.length = pending.length = 0; },
  };
}
