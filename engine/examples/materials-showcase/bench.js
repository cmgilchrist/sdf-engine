// Live benchmark for the showcase page (?bench=1). Every frame is a moving frame: the main animation advances and the
// camera orbits slowly, the internal scale is pinned to 1 (native resolution, no adaptive scaling), TAA stays on.
// GPU time per frame = one EXT_disjoint_timer_query_webgl2 TIME_ELAPSED query around the whole sr.render() call
// (accumulation + TAA resolve + display). The renderer's own queries are disabled for the run (GL allows one active
// TIME_ELAPSED query), by hiding the extension from it. Without the extension (software GL) the fallback is
// submit-to-done timing: render, then sr.sync() (a 1-pixel read-back that waits for the GPU).
// Result: window.__bench = { done, frames, gpuMsMean, gpuMsP95, gpuMsMin, fps, submitFps, method, quality, w, h, scale, gpu, demo, before }.
//   ?frames=300 (measured frames)  ?warm=60 (frames skipped first)  ?orbit=6 (deg / s)
export function installBench() {
  const Q = new URLSearchParams(location.search);
  const FRAMES = Math.max(10, +(Q.get('frames') || 300)), WARM = Math.max(0, +(Q.get('warm') || 60)), ORBIT = +(Q.get('orbit') ?? 6);
  const proto = WebGL2RenderingContext.prototype, realGetExtension = proto.getExtension;
  proto.getExtension = function (name) { return name === 'EXT_disjoint_timer_query_webgl2' ? null : realGetExtension.call(this, name); };
  window.__bench = { done: false, frames: 0 };
  let lab = null, last = 0;
  return {
    // called by the page's onFrame, before the model's: keep the scene moving
    onFrame(ctx) {
      if (!lab) return;
      const now = performance.now(), dt = last ? Math.min(0.1, (now - last) / 1000) : 0; last = now;
      const cam = lab.camera, tg = lab.controls?.target;
      if (tg && ORBIT) {
        const a = (ORBIT * Math.PI / 180) * dt, c = Math.cos(a), s = Math.sin(a), dx = cam.position.x - tg.x, dz = cam.position.z - tg.z;
        cam.position.x = tg.x + dx * c + dz * s; cam.position.z = tg.z - dx * s + dz * c; cam.lookAt(tg);
      }
    },
    start(l, info) {
      lab = l;
      const sr = lab.sr, gl = lab.renderer.getContext();
      const ext = realGetExtension.call(gl, 'EXT_disjoint_timer_query_webgl2');
      sr.pinScale = 1;
      if (lab.state && 'playing' in lab.state) lab.state.playing = true;
      const render = sr.render.bind(sr), pending = [], samples = [];
      let seen = 0, t0 = 0, t1 = 0, drawnFrames = 0;
      const finish = () => {
        const s = samples.slice().sort((a, b) => a - b), mean = s.reduce((a, b) => a + b, 0) / s.length;
        const size = sr.internalSize;
        // fps: frames drawn per second of wall time, capped by the GPU rate (a page can submit frames faster than a slow GPU
        // finishes them, so the submit rate alone would overstate it)
        const submitFps = (drawnFrames - 1) * 1000 / Math.max(t1 - t0, 1e-3);
        window.__bench = { done: true, frames: s.length, gpuMsMean: +mean.toFixed(3), gpuMsP95: +s[Math.min(s.length - 1, Math.floor(s.length * 0.95))].toFixed(3),
          gpuMsMin: +s[0].toFixed(3), fps: +Math.min(submitFps, 1000 / mean).toFixed(2), submitFps: +submitFps.toFixed(2), method: ext ? 'timer-query' : 'sync',
          quality: sr.quality, w: size?.w, h: size?.h, scale: sr.scale, gpu: sr.gpuInfo?.short, ...info };
      };
      sr.render = () => {
        if (window.__bench.done || !sr.programReady) return render();
        const measure = seen >= WARM;
        let q = null, c0 = 0;
        if (measure && ext && pending.length < 24) { q = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, q); }
        else if (measure && !ext) c0 = performance.now();
        const drew = render();
        if (q) { gl.endQuery(ext.TIME_ELAPSED_EXT); pending.push(q); }
        else if (measure && !ext && drew) { sr.sync(); samples.push(performance.now() - c0); }
        if (drew) {
          seen++;
          if (measure) { const now = performance.now(); if (!drawnFrames) t0 = now; t1 = now; drawnFrames++; }
        }
        while (pending.length && gl.getQueryParameter(pending[0], gl.QUERY_RESULT_AVAILABLE)) {
          const p = pending.shift();
          if (!gl.getParameter(ext.GPU_DISJOINT_EXT)) samples.push(gl.getQueryParameter(p, gl.QUERY_RESULT) / 1e6);
          gl.deleteQuery(p);
        }
        window.__bench.frames = samples.length;
        if (samples.length >= FRAMES) finish();
        return drew;
      };
    },
  };
}
