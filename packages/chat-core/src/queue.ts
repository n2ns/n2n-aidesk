// Single-process per-session serialization and mode-transition tracking.

const pending = new Map<string, Promise<void>>();
const epochs = new Map<string, number>();
const MAX_TRACKED_EPOCHS = 10_000;
let globalEpoch = 0;

function normalizeId(sessionId: string) {
  return sessionId.toLowerCase();
}

// Serializes async operations for the same session within this process.
// Callers must not nest runSerially for the same sessionId.
export async function runSerially<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizeId(sessionId);
  const previous = pending.get(key);
  const turn = Promise.withResolvers<void>();
  pending.set(key, turn.promise);
  try {
    if (previous) await previous;
    return await fn();
  } finally {
    turn.resolve();
    if (pending.get(key) === turn.promise) pending.delete(key);
  }
}

// Returns the current monotonic mode-transition epoch for a session (0 if never transitioned in this process).
export function sessionEpoch(sessionId: string): number {
  return epochs.get(normalizeId(sessionId)) ?? 0;
}

// Marks that a session changed mode (e.g. handoff, reopen, close, idle handback) so any in-flight AI turn aborts.
export function bumpSessionEpoch(sessionId: string): number {
  const key = normalizeId(sessionId);
  const next = ++globalEpoch;
  if (epochs.has(key)) epochs.delete(key);
  else if (epochs.size >= MAX_TRACKED_EPOCHS) {
    const oldest = epochs.keys().next().value;
    if (oldest !== undefined) epochs.delete(oldest);
  }
  epochs.set(key, next);
  return next;
}
