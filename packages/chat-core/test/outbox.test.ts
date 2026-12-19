import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createChat } from "../dist/index.js";
import { createDefaultHandoffPlugin } from "../dist/helpers/index.js";
import { chatContext } from "../dist/internal.js";
import { createOutbox } from "../dist/outbox.js";
import type { CustomerChannel, LlmClient, TurnPlugin } from "../dist/types.js";

test("a delivery running past the deliver timeout is aborted and backed off well inside the lease", { timeout: 5_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "n2n-chat-test-"));
  let signal: AbortSignal | undefined;
  const app: CustomerChannel = {
    id: "app",
    capabilities: { presence: false, asksContactBeforeHandoff: false },
    deliver: (_target, _message, progress) => {
      signal = progress.signal;
      return new Promise<void>(() => {});
    },
  };
  const chat = createChat({
    databasePath: join(dir, "chat.db"),
    llm: {} as LlmClient,
    turn: { locales: ["en"], settings: async () => ({ ipDaily: 9, sessionDaily: 9, messageMinute: 9, handoffMinute: 9, idleMinutes: 30 }), rateLimit: { prefix: "t:", timezoneOffsetMs: 0 } } as unknown as TurnPlugin,
    handoff: createDefaultHandoffPlugin(),
    agent: () => ({ maxTitleLength: 80, openThread: async () => "t1", renameThread: async () => {}, post: async () => {}, postLocation: async () => {} }),
    customers: [() => app],
  });
  try {
    const ctx = chatContext(chat);
    const sessionId = randomUUID();
    await ctx.store.ensureSession(sessionId, "en", null, "app");
    await ctx.store.setThread(sessionId, "t1");
    await ctx.store.setMode(sessionId, "human");
    const reply = await chat.agentReply("t1", "Hi");
    assert.equal(reply.kind, "stored");

    const outbox = (createOutbox as any)(ctx, { deliverTimeoutMs: 100 });
    outbox.start();
    const started = Date.now();
    await outbox.stop();
    assert.ok(Date.now() - started < 2_000, "stop() does not wait for a hanging delivery");
    const row = ctx.db.get<{ status: string; next_attempt_at: number; last_error: string | null }>(
      "SELECT status, next_attempt_at, last_error FROM chat_deliveries WHERE session_id = ?", sessionId,
    )!;
    assert.equal(row.status, "pending", "not marked sent");
    assert.match(String(row.last_error), /did not finish within 100 ms/);
    const wait = row.next_attempt_at - Date.now();
    assert.ok(wait > 0 && wait < 60_000, `the row is backed off, well inside the 5-minute lease: ${wait} ms`);
    assert.ok(signal?.aborted, "the channel's signal is aborted");
  } finally {
    await chat.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
