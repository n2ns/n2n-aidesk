import assert from "node:assert/strict";
import { test } from "node:test";
import { CORE_MIGRATIONS, openDatabase } from "../dist/db.js";
import { createSiteEvents } from "../dist/site-events.js";

test("a redirect never forwards a signed event or acknowledges it as sent", async (t) => {
  const db = openDatabase(":memory:");
  db.migrate([CORE_MIGRATIONS]);
  const logger = { error() {}, warn() {} };
  const events = createSiteEvents(db, { url: "https://site.invalid/events", secret: "test" }, logger);
  let redirect: RequestRedirect | undefined;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    redirect = init.redirect;
    return new Response(null, { status: 307, headers: { location: "https://other.invalid/" } });
  });
  try {
    events.record({ type: "session_created", sessionId: "test", channel: "web", locale: "en" });
    events.start();
    await events.stop();
    assert.ok(redirect === "error" || redirect === "manual");
    assert.equal(db.get("SELECT status FROM chat_site_events")?.status, "pending");
    assert.throws(() => createSiteEvents(db, { url: "http://example.org/", secret: "test" }, logger), /https/);
  } finally {
    db.close();
  }
});

test("a slow or retrying event holds only later events of its own session", async (t) => {
  const db = openDatabase(":memory:");
  db.migrate([CORE_MIGRATIONS]);
  const events = createSiteEvents(db, { url: "https://site.invalid/events", secret: "test" }, { error() {}, warn() {} });
  const first = Promise.withResolvers<Response>();
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { sessionId, type } = JSON.parse(String(init.body));
    calls.push(`${sessionId} ${type}`);
    return calls.length === 1 ? first.promise : new Response(null, { status: 204 });
  });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    events.record({ type: "session_created", sessionId: "a", channel: "web", locale: "en" });
    events.record({ type: "handoff_started", sessionId: "A", channel: "web", thread: "1", source: "staff" });
    events.start();
    events.record({ type: "session_created", sessionId: "b", channel: "web", locale: "en" });
    await settle();
    assert.deepEqual(calls, ["a session_started", "b session_started"]);

    first.resolve(new Response(null, { status: 503 }));
    await settle();
    await events.stop();
    events.record({ type: "handoff_closed", sessionId: "b" });
    events.start();
    await settle();
    assert.deepEqual(calls, ["a session_started", "b session_started", "b handoff_closed"]);

    db.run("UPDATE chat_site_events SET next_attempt_at = 0 WHERE status = 'pending'");
    events.kick();
    await settle();
    assert.deepEqual(calls.slice(3), ["a session_started", "A handoff_started"]);
    assert.equal(db.get("SELECT count(*) AS n FROM chat_site_events WHERE status = 'sent'")?.n, 4);
  } finally {
    first.resolve(new Response(null, { status: 503 }));
    await events.stop();
    db.close();
  }
});
