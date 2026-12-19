// Live updates for open chat windows, per session, within one Chat instance.
export type LiveEvent = { type: "mode"; mode: "ai" | "human" } | { type: "message"; id: number; content: string };

export type LiveEvents = ReturnType<typeof createLiveEvents>;

export function createLiveEvents() {
  const listeners = new Map<string, Set<(e: LiveEvent) => void>>();

  function subscribe(sessionId: string, fn: (e: LiveEvent) => void) {
    let set = listeners.get(sessionId);
    if (!set) listeners.set(sessionId, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (!set.size) listeners.delete(sessionId);
    };
  }

  function publish(sessionId: string, event: LiveEvent) {
    listeners.get(sessionId)?.forEach((fn) => fn(event));
  }

  return { subscribe, publish };
}
