import { createHmac, randomUUID } from "node:crypto";
import type { ChatDatabase } from "./db.js";
import type { ChatEvent, ChatLogger } from "./types.js";

const POLL_MS = 2_000;
const REQUEST_TIMEOUT_MS = 15_000;
const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 5 * 60_000;
const GIVE_UP_MS = 24 * 60 * 60_000;

export type SiteEventsOptions = { url: string; secret: string };

// The signature header of a body sent at unix time t: "t=<t>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>".
export function signSiteEvent(secret: string, body: string, t = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

export type SiteEvents = ReturnType<typeof createSiteEvents>;

// Sends the site the events it can link its own records to: session_started, handoff_started and handoff_closed
// (closed by staff or handed back when idle). Each event is stored first (chat_site_events) and then POSTed as JSON,
// one after another in the order they happened, with the X-N2n-Signature header; a failure is retried from 2 s doubling
// to 5 min, and an event still failing after 24 h is given up.
export function createSiteEvents(db: ChatDatabase, options: SiteEventsOptions, logger: ChatLogger) {
  const endpoint = new URL(options.url);
  const local = endpoint.hostname === "localhost" || endpoint.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(endpoint.hostname);
  if (endpoint.username || endpoint.password || (endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:"))) {
    throw new Error("Site events require https without credentials (http is allowed on loopback)");
  }
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let again = false;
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
      case "handoff_closed":
        return { type: "handoff_closed", sessionId: event.sessionId, fields: { reason: "staff" } };
      case "handback_idle":
        return { type: "handoff_closed", sessionId: event.sessionId, fields: { reason: "idle", idleMinutes: event.idleMinutes } };
      default:
        return undefined;
    }
  }

  // Stores the site event of a chat event (after the change it reports was committed) and starts sending it.
  function record(event: ChatEvent) {
    const site = bodyOf(event);
    if (!site) return;
    try {
      const channel = site.channel
        ?? db.get<{ channel: string }>("SELECT channel FROM chat_sessions WHERE id = ?", site.sessionId)?.channel
        ?? null;
      const payload = JSON.stringify({
        id: randomUUID(), type: site.type, sessionId: site.sessionId, channel, at: new Date().toISOString(), ...site.fields,
      });
      db.run("INSERT INTO chat_site_events (type, payload) VALUES (?, ?)", site.type, payload);
      kick();
    } catch (err) {
      logError(err);
    }
  }

  async function sendDue() {
    for (;;) {
      if (stopping) return;
      const now = Date.now();
      const row = db.get<{ id: number; payload: string; attempts: number; created_at: number }>(
        `SELECT id, payload, attempts, created_at FROM chat_site_events
         WHERE status = 'pending' AND id = (SELECT min(id) FROM chat_site_events WHERE status = 'pending') AND next_attempt_at <= ?`,
        now,
      );
      if (!row) return;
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
        continue;
      }
      if (Date.now() - row.created_at >= GIVE_UP_MS) {
        db.run("UPDATE chat_site_events SET status = 'failed', last_error = ? WHERE id = ?", error, row.id);
        logError(new Error(`The site event ${row.id} was given up after 24 hours: ${error}`));
        continue;
      }
      const delay = Math.min(BASE_DELAY_MS * 2 ** (attempts - 1), MAX_DELAY_MS);
      db.run("UPDATE chat_site_events SET next_attempt_at = ?, last_error = ? WHERE id = ?", Date.now() + delay, error, row.id);
      // the next events wait: they go out in order
      return;
    }
  }

  // Looks for due events now (the poll also finds them within 2 seconds).
  function kick() {
    if (stopping) return;
    if (running) {
      again = true;
      return;
    }
    running = sendDue()
      .catch(logError)
      .finally(() => {
        running = undefined;
        if (again && !stopping) {
          again = false;
          kick();
        }
      });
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
    await running;
  }

  return { record, kick, start, stop };
}
