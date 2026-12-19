import assert from "node:assert/strict";
import { test } from "node:test";
import { createOutbox } from "../dist/outbox.js";

test("a delivery running past the deliver timeout is aborted and backed off well inside the lease", { timeout: 5_000 }, async () => {
  const updates: { text: string; values: unknown[] }[] = [];
  let claimed = false;
  const db = {
    query: async (text: string, values: unknown[] = []) => {
      if (text.includes("RETURNING d.id::text")) {
        if (claimed) return { rows: [], rowCount: 0 };
        claimed = true;
        return {
          rows: [{ id: "1", session_id: "s1", message_id: "7", channel: "app", sent_parts: 0, attempts: 1, age_ms: 0, content: "Hi" }],
          rowCount: 1,
        };
      }
      updates.push({ text, values });
      return { rows: [], rowCount: 1 };
    },
  };
  let signal: AbortSignal | undefined;
  const ctx = {
    db,
    logger: { error: () => {}, warn: () => {} },
    emit: () => {},
    customers: new Map([["app", {
      id: "app",
      capabilities: { presence: false, asksContactBeforeHandoff: false },
      deliver: (_target: unknown, _message: unknown, progress: { signal?: AbortSignal }) => {
        signal = progress.signal;
        return new Promise<void>(() => {});
      },
    }]]),
  };
  const outbox = (createOutbox as any)(ctx, { deliverTimeoutMs: 100 });
  outbox.start();
  const started = Date.now();
  await outbox.stop();
  assert.ok(Date.now() - started < 2_000, "stop() does not wait for a hanging delivery");
  const backoff = updates.find((u) => u.text.includes("next_attempt_at = now() + make_interval(secs"));
  assert.ok(backoff, `the row is backed off: ${JSON.stringify(updates)}`);
  assert.match(String(backoff.values[2]), /did not finish within 100 ms/);
  assert.ok(!updates.some((u) => u.text.includes("status = 'sent'")), "not marked sent");
  assert.ok(signal?.aborted, "the channel's signal is aborted");
});
