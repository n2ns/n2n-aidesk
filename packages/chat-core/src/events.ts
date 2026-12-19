import { outsideSessionLock, removeClientListener, unwrapDb } from "./locks.js";
import type { ChatDb, ChatDbClient, ChatLogger } from "./types.js";

// Live updates for open chat windows, per session. A change is published to the subscribers of this process at once
// and to the other processes through NOTIFY n2n_chat ('<session_id>:<message_id>' for a staff message,
// '<session_id>:mode' for a mode change); each process LISTENs on one connection and reads the change from the database.
export type LiveEvent = { type: "mode"; mode: "ai" | "human" } | { type: "message"; id: number; content: string };

export type LiveEvents = ReturnType<typeof createLiveEvents>;

const CHANNEL = "n2n_chat";
const BASE_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;
const CATCHUP_PAGE_SIZE = 100;

type ListenClient = ChatDbClient & {
  on?(event: string, fn: (...args: any[]) => void): void;
  off?(event: string, fn: (...args: any[]) => void): void;
  removeListener?(event: string, fn: (...args: any[]) => void): void;
};

type ActiveConnection = {
  client: ListenClient;
  release(destroy?: boolean | Error): void;
};

type Subscription = {
  fn: (e: LiveEvent) => void;
  getLastMessageId?: () => number;
  lastSeen: number;
};

export function createLiveEvents(db?: ChatDb, logger: ChatLogger = console) {
  const listeners = new Map<string, Set<Subscription>>();
  // payloads this process notified while actively listening and will hear back from its own LISTEN connection
  const ownEchoes = new Map<string, number>();
  let active: ActiveConnection | undefined;
  let listening = false;
  let needsCatchUp = false;
  let generation = 0;
  let reconnectAttempt = 0;
  let reconnect: NodeJS.Timeout | undefined;

  function subscribe(sessionId: string, fn: (e: LiveEvent) => void, getLastMessageId?: () => number) {
    let set = listeners.get(sessionId);
    if (!set) listeners.set(sessionId, (set = new Set()));
    const sub: Subscription = { fn, getLastMessageId, lastSeen: getLastMessageId?.() ?? 0 };
    set.add(sub);
    return () => {
      set.delete(sub);
      if (!set.size) listeners.delete(sessionId);
    };
  }

  function deliverTo(sub: Subscription, event: LiveEvent) {
    if (event.type === "message") sub.lastSeen = Math.max(sub.lastSeen, event.id);
    sub.fn(event);
  }

  function deliver(sessionId: string, event: LiveEvent) {
    listeners.get(sessionId)?.forEach((sub) => deliverTo(sub, event));
  }

  function publish(sessionId: string, event: LiveEvent) {
    deliver(sessionId, event);
    if (!db || !listening) return;
    const payload = event.type === "message" ? `${sessionId}:${event.id}` : `${sessionId}:mode`;
    // Only record an expected echo when this process actually holds a live LISTEN connection; while disconnected
    // we will not hear the echo back, so recording it would swallow future notifications from other processes.
    const expectEcho = active !== undefined;
    if (expectEcho) ownEchoes.set(payload, (ownEchoes.get(payload) ?? 0) + 1);
    outsideSessionLock(() => {
      void db.query("SELECT pg_notify($1, $2)", [CHANNEL, payload]).catch((err) => {
        if (expectEcho) forgetEcho(payload);
        logger.error(err);
      });
    });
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
      const { rows } = await outsideSessionLock(() =>
        db.query<{ id: string; content: string }>(
          "SELECT id::text, content FROM chat_messages WHERE id = $1 AND session_id = $2 AND role = 'agent'",
          [what, sessionId],
        ),
      );
      if (rows[0]) deliver(sessionId, { type: "message", id: Number(rows[0].id), content: rows[0].content });
    }
  }

  // Replays messages and current mode missed while LISTEN was disconnected, per subscriber's last message id.
  async function catchUp() {
    if (!db || !listening || listeners.size === 0) return;
    for (const [sessionId, set] of [...listeners.entries()]) {
      if (!listening) return;
      const subs = [...set];
      if (!subs.length) continue;
      try {
        const afterBySub = new Map<Subscription, number>();
        let minAfter = Infinity;
        for (const sub of subs) {
          const last = Math.max(sub.lastSeen, sub.getLastMessageId?.() ?? 0);
          afterBySub.set(sub, last);
          if (last < minAfter) minAfter = last;
        }
        let cursor = Number.isFinite(minAfter) ? minAfter : 0;
        for (;;) {
          if (!listening) return;
          const { rows } = await outsideSessionLock(() =>
            db.query<{ id: string; content: string }>(
              "SELECT id::text, content FROM chat_messages WHERE session_id = $1 AND role = 'agent' AND id > $2 ORDER BY id LIMIT $3",
              [sessionId, cursor, CATCHUP_PAGE_SIZE],
            ),
          );
          for (const row of rows) {
            const id = Number(row.id);
            cursor = id;
            const liveSet = listeners.get(sessionId);
            if (!liveSet) break;
            for (const sub of [...liveSet]) {
              const after = Math.max(afterBySub.get(sub) ?? sub.lastSeen, sub.getLastMessageId?.() ?? 0);
              if (id > after) deliverTo(sub, { type: "message", id, content: row.content });
            }
          }
          if (rows.length < CATCHUP_PAGE_SIZE) break;
        }
        if (!listening || !listeners.has(sessionId)) continue;
        const { rows: sessionRows } = await outsideSessionLock(() =>
          db.query<{ mode: "ai" | "human" }>("SELECT mode FROM chat_sessions WHERE id = $1", [sessionId]),
        );
        if (sessionRows[0]) deliver(sessionId, { type: "mode", mode: sessionRows[0].mode });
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
    // Buffer incoming NOTIFY payloads during reconnect catchUp so a newer live message cannot advance lastSeen past
    // an older missed message that catchUp is still reading from PostgreSQL.
    let pendingPayloads: string[] | null = needsCatchUp ? [] : null;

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
      if (pendingPayloads !== null) {
        pendingPayloads.push(msg.payload);
        return;
      }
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
          void catchUp()
            .catch((err) => logger.error(err))
            .finally(() => {
              const buffered = pendingPayloads ?? [];
              pendingPayloads = null;
              if (!listening || myGen !== generation) return;
              for (const payload of buffered) {
                void heard(payload).catch((err) => logger.error(err));
              }
            });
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

  return { subscribe, publish, listen, unlisten };
}
