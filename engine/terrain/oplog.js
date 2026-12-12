// Terrain op log (engine/terrain): a sim records terrain edits as plain-data ops in its state (deterministic, cheap to
// snapshot); this applies them to a createTerrain() and keeps it at any point of the log with heightfield checkpoints, so a
// scrub is O(checkpointEvery ops) instead of a rebuild from op 0, and another thread's terrain can be adopted outright.
//
//   const tlog = createTerrainLog(terrain, (terrain, op) => { ...stamp / add / decay... }, { checkpointEvery: 64 });
//   step:      push ops into state.ops; then tlog.sync(state.ops)          (applies the new ones)
//   restore:   tlog.seek(snapshot.state.ops.length, snapshot.state.ops)   (terrain := state after those ops)
//   transfer:  tlog.exportState() -> plain data (cursor + heightfield); tlog.importState(x) on the receiving side
//
// One log per history (seed + params): create it in the sim factory, next to terrain.reset(). Checkpoint i holds the
// terrain after ops [0, i * checkpointEvery); restoring one then applying the rest is bit-identical to applying them all.

export function createTerrainLog(terrain, apply, { checkpointEvery = 64, maxCheckpoints = 64 } = {}) {
  if (typeof apply !== 'function') throw new Error('createTerrainLog: apply(terrain, op) is required');
  const every = Math.max(1, checkpointEvery | 0);
  let cursor = 0;                  // terrain holds ops [0, cursor)
  let cps = [null];                // cps[i]: terrain.snapshot() after i * every ops (0: the reset terrain)
  const stats = { applied: 0, restored: 0 };

  function applyTo(target, ops) {
    while (cursor < target) {
      apply(terrain, ops[cursor++]);
      stats.applied++;
      if (cursor % every === 0) {
        const i = cursor / every;
        if (i < maxCheckpoints && !cps[i]) cps[i] = terrain.snapshot();
      }
    }
  }
  function restoreCheckpoint(i) {
    if (i === 0) terrain.reset();
    else terrain.restore(cps[i]);
    cursor = i * every;
    stats.restored++;
  }
  const log = {
    get cursor() { return cursor; },
    get checkpoints() { return cps.filter(Boolean).length + 1; },
    get stats() { return { ...stats }; },
    /** Start a new history: terrain.reset(), cursor 0, checkpoints dropped. */
    reset() { terrain.reset(); cursor = 0; cps = [null]; },
    /** Apply ops[cursor ..] (forward play). A shorter log than the cursor is a rewind: seek. */
    sync(ops) { if (ops.length < cursor) log.seek(ops.length, ops); else applyTo(ops.length, ops); },
    /** terrain := the state after ops[0, target). Uses the nearest checkpoint when that beats applying from here. */
    seek(target, ops) {
      target = Math.min(target, ops.length);
      if (target === cursor) return;
      let i = Math.min(Math.floor(target / every), cps.length - 1);
      while (i > 0 && !cps[i]) i--;
      if (target < cursor || i * every > cursor) restoreCheckpoint(i);
      applyTo(target, ops);
    },
    /** Plain data for another thread: the cursor + the heightfield (typed arrays; transferable). */
    exportState() { return { cursor, terrain: terrain.snapshot() }; },
    /** Adopt exportState() from the same history (same seed + params). Checkpoints stay valid. */
    importState(x) { terrain.restore(x.terrain); cursor = x.cursor; },
  };
  return log;
}
