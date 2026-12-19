// Per-session serialization and mode-transition tracking for one Chat instance.

export type SessionQueue = ReturnType<typeof createSessionQueue>;

// lock: runs the work holding the session's cross-process lock (see locks.ts); without it the queue is per process only.
export function createSessionQueue(lock?: <T>(sessionId: string, fn: (signal: AbortSignal) => Promise<T>) => Promise<T>) {
  const pending = new Map<string, Promise<void>>();
  const pinnedEpochs = new Map<string, number>(); // epochs for sessions with active observers (never evicted while pinned)
  const recentEpochs = new Map<string, number>(); // bounded LRU cache for unpinned sessions
  const pins = new Map<string, number>();
  const MAX_TRACKED_EPOCHS = 10_000;
  let globalEpoch = 0;

  function normalizeId(sessionId: string) {
    return sessionId.toLowerCase();
  }

  function storeRecentEpoch(key: string, value: number) {
    if (recentEpochs.has(key)) recentEpochs.delete(key);
    else if (recentEpochs.size >= MAX_TRACKED_EPOCHS) {
      const oldest = recentEpochs.keys().next().value;
      if (oldest !== undefined) recentEpochs.delete(oldest);
    }
    recentEpochs.set(key, value);
  }

  // Prevents a session's epoch from being evicted while an in-flight turn or pending presence retry observes it.
  // Returns an idempotent release function that moves the entry back to the bounded unpinned cache on last release.
  function pinSessionEpoch(sessionId: string): () => void {
    const key = normalizeId(sessionId);
    const count = (pins.get(key) ?? 0) + 1;
    pins.set(key, count);
    if (count === 1) {
      const existing = recentEpochs.get(key);
      if (existing !== undefined) {
        recentEpochs.delete(key);
        pinnedEpochs.set(key, existing);
      }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (pins.get(key) ?? 1) - 1;
      if (next > 0) {
        pins.set(key, next);
        return;
      }
      pins.delete(key);
      const current = pinnedEpochs.get(key);
      if (current !== undefined) {
        pinnedEpochs.delete(key);
        storeRecentEpoch(key, current);
      }
    };
  }

  // Serializes async operations for the same session: in this process by a queue, across processes by the lock.
  // Callers must not nest runSerially for the same sessionId.
  async function runSerially<T>(sessionId: string, fn: (signal?: AbortSignal) => Promise<T>): Promise<T> {
    const key = normalizeId(sessionId);
    const releasePin = pinSessionEpoch(key);
    const previous = pending.get(key);
    const turn = Promise.withResolvers<void>();
    pending.set(key, turn.promise);
    try {
      if (previous) await previous;
      // queued here first, so requests of one session in this process do not hold connections waiting for the lock
      return await (lock ? lock(key, (signal) => fn(signal)) : fn());
    } finally {
      turn.resolve();
      if (pending.get(key) === turn.promise) pending.delete(key);
      releasePin();
    }
  }

  // Returns the current monotonic mode-transition epoch for a session (0 if never transitioned in this process).
  function sessionEpoch(sessionId: string): number {
    const key = normalizeId(sessionId);
    return pinnedEpochs.get(key) ?? recentEpochs.get(key) ?? 0;
  }

  // Marks that a session changed mode (e.g. handoff, reopen, close, idle handback) so any in-flight AI turn aborts.
  function bumpSessionEpoch(sessionId: string): number {
    const key = normalizeId(sessionId);
    const next = ++globalEpoch;
    if (pins.has(key)) {
      pinnedEpochs.set(key, next);
      recentEpochs.delete(key);
    } else {
      storeRecentEpoch(key, next);
    }
    return next;
  }

  return { pinSessionEpoch, runSerially, sessionEpoch, bumpSessionEpoch };
}
