import { createHmac, randomUUID } from "node:crypto";
import type { OpenedDatabase } from "./db.js";
import type { ChatEvent, ChatLogger } from "./types.js";

const CONCURRENCY = 4;
const POLL_MS = 2_000;
const REQUEST_TIMEOUT_MS = 15_000;
const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 5 * 60_000;
const GIVE_UP_MS = 24 * 60 * 60_000;

type PendingEvent = { id: number; session_id: string; payload: string; attempts: number; created_at: number };

export type SiteEventsOptions = { url: string; secret: string };

// The signature header of a body sent at unix time t: "t=<t>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>".
export function signSiteEvent(secret: string, body: string, t = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

export type SiteEvents = ReturnType<typeof createSiteEvents>;

// Sends the site the events it can link its own records to: session_started, handoff_started, handoff_thread_changed and handoff_closed
// (closed by staff or handed back when idle). Each event is stored first (chat_site_events) and then POSTed as JSON,
// in order within each session, with the X-N2n-Signature header. A failure is retried from 2 s doubling
// to 5 min, and an event still failing after 24 h is given up.
export function createSiteEvents(db: OpenedDatabase, options: SiteEventsOptions, logger: ChatLogger) {
  const endpoint = new URL(options.url);
  const local = endpoint.hostname === "localhost" || endpoint.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(endpoint.hostname);
  if (endpoint.username || endpoint.password || (endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:"))) {
    throw new Error("Site events require https without credentials (http is allowed on loopback)");
  }
  let timer: NodeJS.Timeout | undefined;
  const sending = new Map<string, Promise<void>>();
  let stopping = true;

  function logError(err: unknown) {
    try {
      logger.error(err);
    } catch {
      // a throwing logger must not stop the events
    }
  }

  // The site event of a chat event, if the site gets one.
  function bodyOf(event: ChatEvent): { type: string; fields: Record<string, unknown>; sessionId: string; channel?: string } | undefined {
    switch (event.type) {
      case "session_created":
        return { type: "session_started", sessionId: event.sessionId, channel: event.channel, fields: { locale: event.locale } };
      case "handoff_started":
        return { type: "handoff_started", sessionId: event.sessionId, channel: event.channel, fields: { thread: event.thread, source: event.source } };
      case "handoff_thread_changed":
        return { type: event.type, sessionId: event.sessionId, channel: event.channel, fields: { thread: event.thread } };
      case "handoff_closed":
        return { type: "handoff_closed", sessionId: event.sessionId, fields: { reason: event.reason ?? "staff" } };
      case "handback_idle":
        return { type: "handoff_closed", sessionId: event.sessionId, fields: { reason: "idle", idleMinutes: event.idleMinutes } };
      default:
        return undefined;
    }
  }

  // Called inside the transaction that changes the session. A failed insert must abort it.
  function record(event: ChatEvent) {
    const site = bodyOf(event);
    if (!site) return;
    const channel = site.channel
      ?? db.get<{ channel: string }>("SELECT channel FROM chat_sessions WHERE id = ?", site.sessionId)?.channel
      ?? null;
    const payload = JSON.stringify({
      id: randomUUID(), type: site.type, sessionId: site.sessionId, channel, at: new Date().toISOString(), ...site.fields,
    });
    db.run("INSERT INTO chat_site_events (type, payload) VALUES (?, ?)", site.type, payload);
    db.afterCommit(kick);
  }

  async function send(row: PendingEvent) {
    const attempts = row.attempts + 1;
    db.run("UPDATE chat_site_events SET attempts = ? WHERE id = ?", attempts, row.id);
    let error: string | undefined;
    try {
      const res = await fetch(endpoint.href, {
        redirect: "error",
        method: "POST",
        headers: { "Content-Type": "application/json", "X-N2n-Signature": signSiteEvent(options.secret, row.payload) },
        body: row.payload,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => {});
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (err) {
      error = String((err as Error)?.message ?? err).slice(0, 200);
    }
    if (!error) {
      db.run("UPDATE chat_site_events SET status = 'sent', last_error = NULL WHERE id = ?", row.id);
      return;
    }
    if (Date.now() - row.created_at >= GIVE_UP_MS) {
      db.run("UPDATE chat_site_events SET status = 'failed', last_error = ? WHERE id = ?", error, row.id);
      logError(new Error(`The site event ${row.id} was given up after 24 hours: ${error}`));
      return;
    }
    const delay = Math.min(BASE_DELAY_MS * 2 ** (attempts - 1), MAX_DELAY_MS);
    db.run("UPDATE chat_site_events SET next_attempt_at = ?, last_error = ? WHERE id = ?", Date.now() + delay, error, row.id);
  }

  // Only the oldest pending event of each session is eligible, even when its retry is not due yet.
  function kick() {
    try {
      while (!stopping && sending.size < CONCURRENCY) {
        const row = db.get<PendingEvent>(
          `SELECT e.id, e.payload ->> 'sessionId' AS session_id, e.payload, e.attempts, e.created_at
           FROM chat_site_events e
           WHERE e.status = 'pending' AND e.next_attempt_at <= ?
             AND (e.payload ->> 'sessionId') COLLATE NOCASE NOT IN (SELECT value FROM json_each(?))
             AND NOT EXISTS (
               SELECT 1 FROM chat_site_events p
               WHERE p.status = 'pending' AND p.id < e.id
                 AND (p.payload ->> 'sessionId') COLLATE NOCASE = (e.payload ->> 'sessionId')
             )
           ORDER BY e.next_attempt_at, e.id LIMIT 1`,
          Date.now(), JSON.stringify([...sending.keys()]),
        );
        if (!row) return;
        const task = send(row).finally(() => sending.delete(row.session_id));
        sending.set(row.session_id, task);
        // On database errors leave the retry to the poll instead of spinning.
        void task.then(kick, logError);
      }
    } catch (error) {
      logError(error);
    }
  }

  function start() {
    stopping = false;
    timer = setInterval(kick, POLL_MS);
    timer.unref?.();
    kick();
  }

  async function stop() {
    stopping = true;
    if (timer) clearInterval(timer);
    timer = undefined;
    await Promise.allSettled(sending.values());
  }

  return { record, kick, start, stop };
}
