import type { ChatDb, ChatDbClient, ChatLogger } from "./types.js";

// Live updates for open chat windows, per session. A change is published to the subscribers of this process at once
// and to the other processes through NOTIFY n2n_chat ('<session_id>:<message_id>' for a staff message,
// '<session_id>:mode' for a mode change); each process LISTENs on one connection and reads the change from the database.
export type LiveEvent = { type: "mode"; mode: "ai" | "human" } | { type: "message"; id: number; content: string };

export type LiveEvents = ReturnType<typeof createLiveEvents>;

const CHANNEL = "n2n_chat";
const RECONNECT_MS = 1_000;

type ListenClient = ChatDbClient & { on?(event: string, fn: (...args: any[]) => void): void; removeAllListeners?(event?: string): void };

export function createLiveEvents(db?: ChatDb, logger: ChatLogger = console) {
  const listeners = new Map<string, Set<(e: LiveEvent) => void>>();
  // payloads this process notified and will hear back from its own LISTEN connection
  const ownEchoes = new Map<string, number>();
  let client: ListenClient | undefined;
  let listening = false;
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
    listeners.get(sessionId)?.forEach((fn) => fn(event));
  }

  function publish(sessionId: string, event: LiveEvent) {
    deliver(sessionId, event);
    if (!db || !listening) return;
    const payload = event.type === "message" ? `${sessionId}:${event.id}` : `${sessionId}:mode`;
    ownEchoes.set(payload, (ownEchoes.get(payload) ?? 0) + 1);
    void db.query("SELECT pg_notify($1, $2)", [CHANNEL, payload]).catch((err) => {
      forgetEcho(payload);
      logger.error(err);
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
    const sessionId = payload.slice(0, at);
    const what = payload.slice(at + 1);
    if (!listeners.has(sessionId) || !db) return;
    if (what === "mode") {
      const { rows } = await db.query<{ mode: "ai" | "human" }>("SELECT mode FROM chat_sessions WHERE id = $1", [sessionId]);
      if (rows[0]) deliver(sessionId, { type: "mode", mode: rows[0].mode });
    } else if (/^\d+$/.test(what)) {
      const { rows } = await db.query<{ id: string; content: string }>(
        "SELECT id::text, content FROM chat_messages WHERE id = $1 AND session_id = $2 AND role = 'agent'",
        [what, sessionId],
      );
      if (rows[0]) deliver(sessionId, { type: "message", id: Number(rows[0].id), content: rows[0].content });
    }
  }

  async function connect() {
    if (!db || !listening) return;
    try {
      const next = await db.connect() as ListenClient;
      if (!listening) {
        next.release();
        return;
      }
      next.on?.("notification", (msg: { channel: string; payload?: string }) => {
        if (msg.channel === CHANNEL && msg.payload) void heard(msg.payload).catch((err) => logger.error(err));
      });
      next.on?.("error", (err: unknown) => {
        logger.error(err);
        if (client === next) {
          client = undefined;
          try {
            next.release(true);
          } catch {
            // already gone
          }
          scheduleReconnect();
        }
      });
      await next.query(`LISTEN ${CHANNEL}`);
      client = next;
    } catch (err) {
      logger.error(err);
      scheduleReconnect();
    }
  }

  function scheduleReconnect() {
    if (!listening || reconnect) return;
    reconnect = setTimeout(() => {
      reconnect = undefined;
      void connect();
    }, RECONNECT_MS);
    reconnect.unref?.();
  }

  // Starts hearing the changes of other processes (chat.start()).
  async function listen() {
    if (!db || listening) return;
    listening = true;
    await connect();
  }

  async function unlisten() {
    listening = false;
    if (reconnect) clearTimeout(reconnect);
    reconnect = undefined;
    const current = client;
    client = undefined;
    ownEchoes.clear();
    if (!current) return;
    try {
      await current.query(`UNLISTEN ${CHANNEL}`);
      current.removeAllListeners?.("notification");
      current.release();
    } catch (err) {
      logger.error(err);
      current.release(true);
    }
  }

  return { subscribe, publish, listen, unlisten };
}
