"""Fork-based parallel map with per-task timeout (OCC booleans can hang; we kill and move on).

run_parallel(fn, items, nproc=8, timeout=600, log=print) -> dict item -> result | Exception
`fn(item)` runs in a forked child (inherits all module globals, e.g. OCC shapes read in the parent);
results must be picklable. A task exceeding `timeout` seconds is killed and yields TimeoutError.
"""
from __future__ import annotations

import multiprocessing as mp
import time
import traceback


def _child(fn, item, conn):
    try:
        conn.send(("ok", fn(item)))
    except BaseException as e:          # report everything back to the parent
        conn.send(("err", f"{type(e).__name__}: {e}\n{traceback.format_exc()}"))
    finally:
        conn.close()


def run_parallel(fn, items, nproc=8, timeout=600.0, log=print, label="task"):
    ctx = mp.get_context("fork")
    pending = list(items)
    running = {}          # item -> (proc, conn, t0)
    out = {}
    while pending or running:
        while pending and len(running) < nproc:
            it = pending.pop(0)
            a, b = ctx.Pipe(duplex=False)
            p = ctx.Process(target=_child, args=(fn, it, b), daemon=False)   # may fork again
            p.start()
            b.close()
            running[it] = (p, a, time.time())
        time.sleep(0.02)
        for it, (p, conn, t0) in list(running.items()):
            if conn.poll():
                try:
                    st, val = conn.recv()
                except EOFError:
                    st, val = "err", "child died without result"
                out[it] = val if st == "ok" else RuntimeError(val)
                if st != "ok":
                    log(f"{label} {it}: error: {val.splitlines()[0]}")
                p.join(5)
                del running[it]
            elif not p.is_alive():
                out[it] = RuntimeError(f"child exited with code {p.exitcode}")
                log(f"{label} {it}: child exited with code {p.exitcode}")
                del running[it]
            elif time.time() - t0 > timeout:
                p.kill()
                p.join(5)
                out[it] = TimeoutError(f"{label} {it} exceeded {timeout:.0f}s")
                log(f"{label} {it}: timeout after {timeout:.0f}s")
                del running[it]
    return out
