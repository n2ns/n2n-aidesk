import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import Fastify from "fastify";
import pg from "pg";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatDb } from "@n2ns/chat-core/types";
import { getSession, listSessions, type AdminMessageRow, type AdminSessionDetail, type AdminSessionSummary } from "../dist/queries.js";
import { ChatSessionDetail, ChatSessionList, ChatTranscript, formatAdminTime } from "../dist/react/index.js";
import { chatAdminRoutes } from "../dist/server.js";

const require = createRequire(import.meta.url);
const testDatabaseUrl = process.env.CHAT_ADMIN_TEST_DATABASE_URL ?? process.env.TEST_DATABASE_URL;

test("getSession returns null without querying DB when id is not a UUID", async () => {
  let called = false;
  const db: ChatDb = {
    async connect() {
      throw new Error("unexpected connect");
    },
    async query() {
      called = true;
      return { rows: [], rowCount: 0 };
    },
  };
  assert.equal(await getSession(db, "not-a-uuid"), null);
  assert.equal(called, false);
});

test("chatAdminRoutes rejects missing, empty, or non-function preHandler", async () => {
  const db: ChatDb = {
    async connect() {
      throw new Error("unexpected connect");
    },
    async query() {
      return { rows: [], rowCount: 0 };
    },
  };

  for (const invalid of [undefined, [], [null], "not-a-fn"]) {
    assert.throws(
      () => chatAdminRoutes({ db, preHandler: invalid as never }),
      /preHandler/i,
      `expected chatAdminRoutes to reject invalid preHandler: ${JSON.stringify(invalid)}`,
    );
  }
});

test("chatAdminRoutes enforces host preHandler, serves GET /sessions and GET /sessions/:id, and supports enrichment", async () => {
  const sessionId = randomUUID();
  const created = new Date("2026-01-10T08:00:00Z");
  const last = new Date("2026-01-10T08:05:00Z");

  const db: ChatDb = {
    async connect() {
      throw new Error("unexpected connect");
    },
    async query(sql) {
      if (sql.includes("count(*)::int AS total")) {
        return { rows: [{ total: 1 } as never], rowCount: 1 };
      }
      if (sql.includes("first_user_message")) {
        return {
          rows: [
            {
              id: sessionId,
              channel: "web",
              locale: "en",
              mode: "ai",
              customer_contact: "+15550101234",
              created_at: created,
              last_message_at: last,
              message_count: 2,
              first_user_message: "Hello support",
              prompt_tokens: 120,
              completion_tokens: 45,
            } as never,
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("array_agg(DISTINCT m.model")) {
        return {
          rows: [
            {
              id: sessionId,
              channel: "web",
              locale: "en",
              mode: "ai",
              handoff_thread: null,
              ip: "203.0.113.10",
              customer_contact: "+15550101234",
              created_at: created,
              last_message_at: last,
              prompt_tokens: 120,
              completion_tokens: 45,
              models: ["gpt-4o-mini"],
            } as never,
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM chat_messages") && sql.includes("ORDER BY id ASC")) {
        return {
          rows: [
            {
              id: "1",
              role: "user",
              content: "Hello support",
              status: null,
              model: null,
              prompt_tokens: null,
              completion_tokens: null,
              staff_note: null,
              created_at: created,
            } as never,
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const app = Fastify();
  await app.register(
    chatAdminRoutes({
      db,
      prefix: "/admin/chat",
      preHandler: async (request, reply) => {
        if (request.headers["x-admin-token"] !== "secret") {
          return reply.code(401).send({ error: "Unauthorized" });
        }
      },
      enrichSessions: (rows) => rows.map((r) => ({ ...r, ticketId: "T-42" })),
      enrichSession: (session) => ({ ...session, ticketId: "T-42" }),
    }),
  );

  try {
    const unauthorized = await app.inject({ method: "GET", url: "/admin/chat/sessions" });
    assert.equal(unauthorized.statusCode, 401);

    const listRes = await app.inject({
      method: "GET",
      url: "/admin/chat/sessions?locale=en&mode=ai&page=1",
      headers: { "x-admin-token": "secret" },
    });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.headers["cache-control"], "no-store");
    const listBody = listRes.json();
    assert.equal(listBody.total, 1);
    assert.equal(listBody.rows[0].ticketId, "T-42");

    const detailRes = await app.inject({
      method: "GET",
      url: `/admin/chat/sessions/${sessionId}`,
      headers: { "x-admin-token": "secret" },
    });
    assert.equal(detailRes.statusCode, 200);
    const detailBody = detailRes.json();
    assert.equal(detailBody.session.id, sessionId);
    assert.equal(detailBody.session.ticketId, "T-42");
    assert.deepEqual(detailBody.session.models, ["gpt-4o-mini"]);
    assert.equal(detailBody.messages.length, 1);

    const badUuid = await app.inject({
      method: "GET",
      url: "/admin/chat/sessions/not-a-uuid",
      headers: { "x-admin-token": "secret" },
    });
    assert.equal(badUuid.statusCode, 400);

    const badFrom = await app.inject({
      method: "GET",
      url: "/admin/chat/sessions?from=not-a-date",
      headers: { "x-admin-token": "secret" },
    });
    assert.equal(badFrom.statusCode, 400);

    const badTo = await app.inject({
      method: "GET",
      url: "/admin/chat/sessions?to=not-a-date",
      headers: { "x-admin-token": "secret" },
    });
    assert.equal(badTo.statusCode, 400);
  } finally {
    await app.close();
  }

  // prefix: "/" must mount at /sessions (not //sessions).
  const rootApp = Fastify();
  await rootApp.register(chatAdminRoutes({ db, prefix: "/", preHandler: async () => {} }));
  try {
    const res = await rootApp.inject({ method: "GET", url: "/sessions" });
    assert.equal(res.statusCode, 200);
  } finally {
    await rootApp.close();
  }
});

test("React admin components render en/zh built-in strings, host slots, and map links", () => {
  type HostRow = AdminSessionSummary & { ticketId?: string };
  type HostSession = AdminSessionDetail & { ticketId?: string };

  const row: HostRow = {
    id: "00000000-0000-4000-8000-000000000010",
    channel: "web",
    locale: "zh",
    mode: "human",
    customerContact: "@alice",
    createdAt: new Date("2026-01-10T08:00:00Z"),
    lastMessageAt: new Date("2026-01-10T08:10:00Z"),
    messageCount: 3,
    firstUserMessage: "请问如何开通？",
    promptTokens: 300,
    completionTokens: 90,
    ticketId: "#88",
  };

  const listHtml = renderToStaticMarkup(
    createElement(ChatSessionList<HostRow>, {
      rows: [row],
      total: 1,
      page: 1,
      pageSize: 50,
      locale: "zh",
      extraColumns: [{ key: "ticket", header: "工单", render: (r) => r.ticketId ?? "—" }],
    }),
  );
  assert.ok(listHtml.includes("最后活跃"));
  assert.ok(listHtml.includes("人工"));
  assert.ok(listHtml.includes("请问如何开通？"));
  assert.ok(listHtml.includes("工单"));
  assert.ok(listHtml.includes("#88"));

  const session: HostSession = {
    id: row.id,
    channel: "web",
    locale: "en",
    mode: "human",
    handoffThread: "99",
    ip: "198.51.100.7",
    customerContact: "@alice",
    createdAt: row.createdAt,
    lastMessageAt: row.lastMessageAt,
    promptTokens: 300,
    completionTokens: 90,
    models: ["gpt-4o-mini"],
    ticketId: "#88",
  };

  const messages: AdminMessageRow[] = [
    {
      id: 1,
      role: "user",
      content: "My pin\nhttps://www.google.com/maps?q=11.55,104.92",
      status: null,
      model: null,
      promptTokens: null,
      completionTokens: null,
      staffNote: null,
      createdAt: new Date("2026-01-10T08:00:00Z"),
    },
    {
      id: 2,
      role: "assistant",
      content: "Connecting you now.",
      status: "complete",
      model: "gpt-4o-mini",
      promptTokens: 300,
      completionTokens: 90,
      staffNote: "Needs manual review",
      createdAt: new Date("2026-01-10T08:01:00Z"),
    },
    {
      id: 3,
      role: "agent",
      content: "Hi Alice!",
      status: null,
      model: null,
      promptTokens: null,
      completionTokens: null,
      staffNote: null,
      createdAt: new Date("2026-01-10T08:10:00Z"),
    },
  ];

  const detailHtml = renderToStaticMarkup(
    createElement(ChatSessionDetail<HostSession>, {
      session,
      messages,
      locale: "en",
      extraFacts: (s) => [{ key: "ticket", label: "Ticket", value: s.ticketId ?? "—" }],
    }),
  );
  assert.ok(detailHtml.includes("Session ID"));
  assert.ok(detailHtml.includes("198.51.100.7"));
  assert.ok(detailHtml.includes("Ticket"));
  assert.ok(detailHtml.includes("#88"));
  assert.ok(detailHtml.includes('href="https://www.google.com/maps?q=11.55,104.92"'));
  assert.ok(detailHtml.includes("Needs manual review"));
  assert.ok(detailHtml.includes("Hi Alice!"));

  const emptyTranscriptHtml = renderToStaticMarkup(createElement(ChatTranscript, { messages: [], locale: "zh" }));
  assert.ok(emptyTranscriptHtml.includes("该对话暂无消息"));
});

test("formatAdminTime normalizes underscore locales and falls back to en on invalid tags", () => {
  const sample = "2026-01-10T08:00:00Z";
  assert.equal(formatAdminTime(sample, "en_US"), formatAdminTime(sample, "en-US"));
  assert.equal(formatAdminTime(sample, "zh_CN"), formatAdminTime(sample, "zh-CN"));
  assert.equal(formatAdminTime(sample, "not a valid locale!!!"), formatAdminTime(sample, "en"));
  assert.equal(formatAdminTime(sample, ""), formatAdminTime(sample, "en"));
});

test(
  "queries and server routes run against an empty PostgreSQL database initialized with chat-core migrations",
  { skip: !testDatabaseUrl },
  async () => {
    const pool = new pg.Pool({ connectionString: testDatabaseUrl });
    try {
      const migration0001 = readFileSync(require.resolve("@n2ns/chat-core/migrations/0001_core.sql"), "utf8");
      const migration0002 = readFileSync(require.resolve("@n2ns/chat-core/migrations/0002_forward_rejected.sql"), "utf8");
      await pool.query(migration0001);
      await pool.query(migration0002);

      const s1 = randomUUID();
      const s2 = randomUUID();
      const s3 = randomUUID();

      await pool.query(
        `INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, ip, customer_contact, created_at, last_message_at)
         VALUES
           ($1, 'web', 'en', 'ai', NULL, '203.0.113.1', '+15550001111', '2026-01-01T10:00:00Z', '2026-01-01T10:05:00Z'),
           ($2, 'telegram', 'zh', 'human', '42', NULL, '@bob_support', '2026-01-05T10:00:00Z', '2026-01-05T12:00:00Z'),
           ($3, 'web', 'en', 'human', '77', '203.0.113.2', NULL, '2026-01-10T09:00:00Z', '2026-01-10T09:30:00Z')`,
        [s1, s2, s3],
      );

      await pool.query(
        `INSERT INTO chat_messages (session_id, role, content, status, model, prompt_tokens, completion_tokens, staff_note, created_at)
         VALUES
           ($1, 'user', 'Do you offer 100% fiber uptime?', NULL, NULL, NULL, NULL, NULL, '2026-01-01T10:00:00Z'),
           ($1, 'assistant', 'Yes, our SLA is documented online.', 'complete', 'model-a', 100, 40, NULL, '2026-01-01T10:01:00Z'),
           ($1, 'assistant', 'Second answer', 'complete', 'model-b', 50, 20, 'Internal note', '2026-01-01T10:05:00Z'),
           ($2, 'user', '你好，需要人工处理订单 1000', NULL, NULL, NULL, NULL, NULL, '2026-01-05T10:00:00Z'),
           ($2, 'agent', '好的，LiteralXunderscore 我来跟进。', NULL, NULL, NULL, NULL, NULL, '2026-01-05T12:00:00Z'),
           ($3, 'user', 'Literal_underscore query', NULL, NULL, NULL, NULL, NULL, '2026-01-10T09:00:00Z')`,
        [s1, s2, s3],
      );

      // All sessions ordered by last_message_at DESC.
      const all = await listSessions(pool, { page: 1, pageSize: 2 });
      assert.equal(all.total, 3);
      assert.deepEqual(all.rows.map((r) => r.id), [s3, s2]);

      const page2 = await listSessions(pool, { page: 2, pageSize: 2 });
      assert.deepEqual(page2.rows.map((r) => r.id), [s1]);
      assert.equal(page2.rows[0].messageCount, 3);
      assert.equal(page2.rows[0].promptTokens, 150);
      assert.equal(page2.rows[0].completionTokens, 60);

      // Filter by channel, locale, mode.
      const tgOnly = await listSessions(pool, { channel: "telegram", locale: "zh", mode: "human" });
      assert.equal(tgOnly.total, 1);
      assert.equal(tgOnly.rows[0].id, s2);

      // Filter by LIKE special characters (% and _) must match literally.
      const percentSearch = await listSessions(pool, { q: "100%" });
      assert.deepEqual(percentSearch.rows.map((r) => r.id), [s1]);
      const underscoreSearch = await listSessions(pool, { q: "Literal_underscore" });
      assert.deepEqual(underscoreSearch.rows.map((r) => r.id), [s3]);

      // Filter by customer_contact.
      const contactSearch = await listSessions(pool, { q: "@bob_support" });
      assert.deepEqual(contactSearch.rows.map((r) => r.id), [s2]);

      // Filter by date range.
      const range = await listSessions(pool, { from: "2026-01-02T00:00:00Z", to: "2026-01-08T00:00:00Z" });
      assert.deepEqual(range.rows.map((r) => r.id), [s2]);

      // getSession returns totals, sorted distinct models, IP, and ordered transcript.
      const detail = await getSession(pool, s1);
      assert.ok(detail);
      assert.equal(detail.session.ip, "203.0.113.1");
      assert.equal(detail.session.promptTokens, 150);
      assert.equal(detail.session.completionTokens, 60);
      assert.deepEqual(detail.session.models, ["model-a", "model-b"]);
      assert.equal(detail.messages.length, 3);
      assert.equal(detail.messages[2].staffNote, "Internal note");

      // Missing session returns null and 404 over Fastify.
      assert.equal(await getSession(pool, randomUUID()), null);
      const app = Fastify();
      await app.register(chatAdminRoutes({ db: pool, prefix: "/admin", preHandler: async () => {} }));
      try {
        const res = await app.inject({ method: "GET", url: `/admin/sessions/${s2}` });
        assert.equal(res.statusCode, 200);
        assert.equal(res.json().session.handoffThread, "42");
        const missing = await app.inject({ method: "GET", url: `/admin/sessions/${randomUUID()}` });
        assert.equal(missing.statusCode, 404);
      } finally {
        await app.close();
      }
    } finally {
      await pool.end();
    }
  },
);
