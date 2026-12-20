import type { ChatLogger } from "./types.js";

// Live updates for open chat windows, per session. A "message" event only says that staff messages up to that id may
// be there: subscribers read them from the database. "sync" asks them to read again.
export type LiveEvent = { type: "mode"; mode: "ai" | "human" } | { type: "message"; id: number } | { type: "sync" };

export type LiveEvents = ReturnType<typeof createLiveEvents>;

export function createLiveEvents(logger: ChatLogger = console) {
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

  function deliver(sessionId: string, event: LiveEvent) {
    listeners.get(sessionId)?.forEach((fn) => {
      try {
        fn(event);
      } catch (err) {
        logger.error(err);
      }
    });
  }

  // Tells the subscribers of the session at once.
  async function notify(sessionId: string, event: Exclude<LiveEvent, { type: "sync" }>): Promise<void> {
    deliver(sessionId, event);
  }

  // notify() without waiting.
  function publish(sessionId: string, event: Exclude<LiveEvent, { type: "sync" }>) {
    deliver(sessionId, event);
  }

  return { subscribe, notify, publish };
}
