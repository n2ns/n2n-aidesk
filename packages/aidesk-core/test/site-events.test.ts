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
