// Live events for open chat windows, per session. Kept in memory: the API runs as a single process.
export type ChatEvent = { type: "mode"; mode: "ai" | "human" } | { type: "message"; id: number; content: string };

const listeners = new Map<string, Set<(e: ChatEvent) => void>>();

export function subscribe(sessionId: string, fn: (e: ChatEvent) => void) {
  let set = listeners.get(sessionId);
  if (!set) listeners.set(sessionId, (set = new Set()));
  set.add(fn);
  return () => {
    set.delete(fn);
    if (!set.size) listeners.delete(sessionId);
  };
}

export function publish(sessionId: string, event: ChatEvent) {
  listeners.get(sessionId)?.forEach((fn) => fn(event));
}
