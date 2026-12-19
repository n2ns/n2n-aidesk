import { outsideSessionLock, removeClientListener, unwrapDb } from "./locks.js";
import type { ChatDb, ChatDbClient, ChatLogger } from "./types.js";

// Live updates for open chat windows, per session. A change is published to the subscribers of this process at once
// and to the other processes through NOTIFY n2n_chat ('<session_id>:<message_id>' when a staff message is being
// delivered, '<session_id>:mode' for a mode change); each process LISTENs on one connection. A "message" event only
// says that staff messages up to that id may be there: subscribers read them from the database. "sync" asks them to
// read again after LISTEN was disconnected, when notifications may have been missed.
export type LiveEvent = { type: "mode"; mode: "ai" | "human" } | { type: "message"; id: number } | { type: "sync" };

export type LiveEvents = ReturnType<typeof createLiveEvents>;

const CHANNEL = "n2n_chat";
const BASE_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;

type ListenClient = ChatDbClient & {
  on?(event: string, fn: (...args: any[]) => void): void;
  off?(event: string, fn: (...args: any[]) => void): void;
  removeListener?(event: string, fn: (...args: any[]) => void): void;
};

type ActiveConnection = {
  client: ListenClient;
  release(destroy?: boolean | Error): void;
};

export function createLiveEvents(db?: ChatDb, logger: ChatLogger = console) {
  const listeners = new Map<string, Set<(e: LiveEvent) => void>>();
  // payloads this process notified while actively listening and will hear back from its own LISTEN connection
  const ownEchoes = new Map<string, number>();
  let active: ActiveConnection | undefined;
  let listening = false;
  let needsCatchUp = false;
  let generation = 0;
  let reconnectAttempt = 0;
  let reconnect: NodeJS.Timeout | undefined;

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

  // Tells this process's subscribers at once and the other processes through NOTIFY; resolves once the NOTIFY was
  // sent (rejects when it failed). Without a started chat (not listening) only this process is told.
  async function notify(sessionId: string, event: Exclude<LiveEvent, { type: "sync" }>): Promise<void> {
    deliver(sessionId, event);
    if (!db || !listening) return;
    const payload = event.type === "message" ? `${sessionId}:${event.id}` : `${sessionId}:mode`;
    // Only record an expected echo when this process actually holds a live LISTEN connection; while disconnected
    // we will not hear the echo back, so recording it would swallow future notifications from other processes.
    const expectEcho = active !== undefined;
    if (expectEcho) ownEchoes.set(payload, (ownEchoes.get(payload) ?? 0) + 1);
    try {
      await outsideSessionLock(() => db.query("SELECT pg_notify($1, $2)", [CHANNEL, payload]));
    } catch (err) {
      if (expectEcho) forgetEcho(payload);
      throw err;
    }
  }

  // notify() without waiting; a failed NOTIFY is logged.
  function publish(sessionId: string, event: Exclude<LiveEvent, { type: "sync" }>) {
    void notify(sessionId, event).catch((err) => logger.error(err));
  }

  function forgetEcho(payload: string) {
    const n = ownEchoes.get(payload) ?? 0;
    if (n <= 1) ownEchoes.delete(payload);
    else ownEchoes.set(payload, n - 1);
  }

  async function heard(payload: string) {
    if (ownEchoes.has(payload)) {
      forgetEcho(payload);
      return;
    }
    const at = payload.lastIndexOf(":");
    if (at <= 0) return;
    const sessionId = payload.slice(0, at);
    const what = payload.slice(at + 1);
    if (!listeners.has(sessionId) || !db) return;
    if (what === "mode") {
      const { rows } = await outsideSessionLock(() =>
        db.query<{ mode: "ai" | "human" }>("SELECT mode FROM chat_sessions WHERE id = $1", [sessionId]),
      );
      if (rows[0]) deliver(sessionId, { type: "mode", mode: rows[0].mode });
    } else if (/^\d+$/.test(what)) {
      const id = Number(what);
      if (Number.isSafeInteger(id)) deliver(sessionId, { type: "message", id });
    }
  }

  // After LISTEN was disconnected: every subscriber reads its messages again and gets the current mode.
  async function catchUp() {
    if (!db || !listening || listeners.size === 0) return;
    for (const sessionId of [...listeners.keys()]) {
      if (!listening) return;
      deliver(sessionId, { type: "sync" });
      try {
        const { rows } = await outsideSessionLock(() =>
          db.query<{ mode: "ai" | "human" }>("SELECT mode FROM chat_sessions WHERE id = $1", [sessionId]),
        );
        if (listening && rows[0]) deliver(sessionId, { type: "mode", mode: rows[0].mode });
      } catch (err) {
        logger.error(err);
      }
    }
  }

  async function connect() {
    if (!db || !listening) return;
    const myGen = generation;
    let next: ListenClient | undefined;
    let released = false;

    const releaseClient = (destroy?: boolean | Error) => {
      if (released || !next) return;
      released = true;
      removeClientListener(next, "notification", onNotification);
      removeClientListener(next, "error", onError);
      removeClientListener(next, "end", onEnd);
      try {
        next.release(destroy);
      } catch {
        // already gone
      }
    };

    const onNotification = (msg: { channel: string; payload?: string }) => {
      if (msg.channel !== CHANNEL || !msg.payload) return;
      outsideSessionLock(() => {
        void heard(msg.payload!).catch((err) => logger.error(err));
      });
    };

    const onDisconnect = (err?: unknown) => {
      if (err !== undefined) logger.error(err);
      const wasActive = active?.client === next;
      if (wasActive) {
        active = undefined;
        needsCatchUp = true;
        ownEchoes.clear();
      }
      releaseClient(err instanceof Error ? err : true);
      if (wasActive && listening && myGen === generation) scheduleReconnect();
    };

    const onError = (err: unknown) => onDisconnect(err);
    const onEnd = () => onDisconnect();

    try {
      next = await unwrapDb(db).connect() as ListenClient;
      if (!listening || myGen !== generation) {
        releaseClient();
        return;
      }
      next.on?.("notification", onNotification);
      next.on?.("error", onError);
      next.on?.("end", onEnd);
      await next.query(`LISTEN ${CHANNEL}`);
      if (!listening || myGen !== generation) {
        if (!released) {
          await next.query(`UNLISTEN ${CHANNEL}`).catch(() => {});
          releaseClient(true);
        }
        return;
      }
      if (released) {
        // Disconnected right as LISTEN resolved before active was assigned: resume reconnect loop.
        needsCatchUp = true;
        scheduleReconnect();
        return;
      }
      const doCatchUp = needsCatchUp;
      needsCatchUp = true;
      reconnectAttempt = 0;
      active = { client: next, release: releaseClient };
      if (doCatchUp) {
        outsideSessionLock(() => {
          void catchUp().catch((err) => logger.error(err));
        });
      }
    } catch (err) {
      logger.error(err);
      needsCatchUp = true;
      releaseClient(err instanceof Error ? err : true);
      if (listening && myGen === generation) scheduleReconnect();
    }
  }

  function scheduleReconnect() {
    if (!listening || reconnect) return;
    const delay = Math.min(BASE_RECONNECT_MS * 2 ** reconnectAttempt, MAX_RECONNECT_MS);
    reconnectAttempt++;
    reconnect = outsideSessionLock(() => setTimeout(() => {
      reconnect = undefined;
      void connect();
    }, delay));
    reconnect.unref?.();
  }

  // Starts hearing the changes of other processes (chat.start()).
  async function listen() {
    if (!db || listening) return;
    listening = true;
    needsCatchUp = false;
    generation++;
    reconnectAttempt = 0;
    await connect();
  }

  async function unlisten() {
    listening = false;
    needsCatchUp = false;
    generation++;
    reconnectAttempt = 0;
    if (reconnect) clearTimeout(reconnect);
    reconnect = undefined;
    const current = active;
    active = undefined;
    ownEchoes.clear();
    if (!current) return;
    try {
      await current.client.query(`UNLISTEN ${CHANNEL}`);
      current.release();
    } catch (err) {
      logger.error(err);
      current.release(err instanceof Error ? err : true);
    }
  }

  return { subscribe, notify, publish, listen, unlisten };
}
