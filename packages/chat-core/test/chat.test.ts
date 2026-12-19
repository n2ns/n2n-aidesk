import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import Fastify from "fastify";
import pg from "pg";
import { createChat } from "../dist/index.js";
import type { AgentChannel, ChatEvent, HandoffPlugin, LlmClient, TurnPlugin } from "../dist/types.js";

const dbUrl = process.env.CHAT_CORE_TEST_DATABASE_URL;
const SETTINGS = { ipDaily: 50, sessionDaily: 50, messageMinute: 50, handoffMinute: 50, idleMinutes: 30 };

function turnPlugin(overrides: Partial<TurnPlugin> = {}): TurnPlugin {
  return {
    locales: ["en"],
    settings: async () => SETTINGS,
    languageOf: (_text, siteLocale) => siteLocale,
    askedForPlace: () => false,
    formatStored: (content) => content,
    text: { connecting: { en: "Connecting." }, askContact: { en: "Your phone?" }, withoutHandoffAnnouncement: (t) => t },
    rateLimit: { prefix: `chat-test-${randomUUID()}:`, timezoneOffsetMs: 0 },
    limitNotice: () => ({ code: "chat_rate_limit", message: "Slow down" }),
    contact: {},
    beforeModel: async () => ({ state: null }),
    keepsPendingAction: () => false,
    modelRequest: async () => ({ system: "test" }),
    selectCalls: (_state, calls) => calls,
    finalize: async (_turn, _state, draft) => ({ text: draft.text, status: "complete", handoff: draft.handoff }),
    failureNote: () => "failed",
    ...overrides,
  };
}

const llm: LlmClient = {
  model: "fake",
  async stream() {
    return (async function* () {
      yield { type: "text" as const, text: "Hello there" };
      yield { type: "usage" as const, prompt: 7, completion: 3 };
    })();
  },
  async json() {
    return { content: "{}", promptTokens: 0, completionTokens: 0 };
  },
};

const handoffPlugin: HandoffPlugin = {
  handoffLabel: async () => null,
  staff: {
    languageName: { en: "English" },
    historyLine: (role, content) => `${role}: ${content}`,
    client: () => "Web",
    heading: () => "Support",
    source: { button: "Button", system: "System", customerRequest: "Request" },
    replyHint: "Reply here.",
    contact: (c) => c,
    label: (l) => l,
    noteHasLabel: () => false,
    history: "History",
    noHistory: "None",
    customer: (t) => `Customer: ${t}`,
    customerLocation: () => "Location",
    presence: { left: "Left", back: "Back", notThere: "Offline", idle: (m) => `Idle ${m}` },
  },
};

async function withSchema(run: (pool: pg.Pool) => Promise<void>) {
  const schema = `chat_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  try {
    for (const file of ["0001_core.sql", "0002_forward_rejected.sql"]) {
      await pool.query(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
    }
    await run(pool);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("createChat without Redis serves the web routes through chat.fastify and reports events after commit", { skip: !dbUrl }, async () => {
  await withSchema(async (pool) => {
    const events: ChatEvent[] = [];
    const posts: string[] = [];
    let seenStore: unknown;
    const agent: AgentChannel = {
      maxTitleLength: 80,
      openThread: async () => "thread-1",
      renameThread: async () => {},
      post: async (_thread, text) => { posts.push(text); },
      postLocation: async () => {},
    };
    const chat = createChat({
      db: pool,
      llm,
      turn: turnPlugin({
        beforeModel: async (turn) => {
          seenStore = turn.store;
          return { state: null };
        },
      }),
      handoff: handoffPlugin,
      agent: () => agent,
      onEvent: (event) => {
        events.push(event);
        // a throwing handler is logged and never reaches the conversation
        throw new Error("handler failed");
      },
      logger: { error: () => {}, warn: () => {} },
    });
    const app = Fastify();
    await app.register(chat.fastify);
    await app.ready();
    try {
      const sessionId = randomUUID();
      const res = await app.inject({
        method: "POST",
        url: "/chat",
        payload: { sessionId, locale: "en", messages: [{ role: "user", content: "Hi" }] },
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body, "Hello there");
      assert.equal(seenStore, chat.store);
      const handoffRes = await app.inject({ method: "POST", url: "/chat/handoff", payload: { sessionId, locale: "en" } });
      assert.equal(handoffRes.statusCode, 200);
      await settle();
      const created = events.find((e) => e.type === "session_created");
      assert.deepEqual(created, { type: "session_created", sessionId, channel: "web", locale: "en" });
      const completed = events.find((e) => e.type === "turn_completed");
      assert.ok(completed && completed.type === "turn_completed");
      assert.equal(completed.status, "reply");
      assert.equal(completed.promptTokens, 7);
      assert.equal(completed.completionTokens, 3);
      assert.ok(completed.latencyMs >= 0);
      // no contact yet: the handoff button asked for it (user, reply, contact prompt)
      assert.deepEqual(handoffRes.json(), { mode: "ai", prompt: "Your phone?" });
      const { rows } = await pool.query("SELECT count(*)::int AS n FROM chat_messages WHERE session_id = $1", [sessionId]);
      assert.equal(rows[0].n, 3);
      // the next message starts the handoff, so the throwing handler did not break anything
      const again = await app.inject({ method: "POST", url: "/chat", payload: { sessionId, locale: "en", messages: [{ role: "user", content: "+1 555 010 0123" }] } });
      assert.equal(again.statusCode, 200);
      assert.equal(again.body, "Connecting.");
      await settle();
      const started = events.find((e) => e.type === "handoff_started");
      assert.ok(started && started.type === "handoff_started");
      assert.equal(started.thread, "thread-1");
      assert.equal(posts.length, 1);
    } finally {
      await app.close();
    }
  });
});

test("chat.start() purges by retentionDays and chat.stop() stops the timers", { skip: !dbUrl }, async () => {
  await withSchema(async (pool) => {
    const oldId = randomUUID();
    const freshId = randomUUID();
    await pool.query("INSERT INTO chat_sessions (id, channel, locale, last_message_at) VALUES ($1, 'web', 'en', now() - interval '3 days'), ($2, 'web', 'en', now())", [oldId, freshId]);
    await pool.query("INSERT INTO chat_messages (session_id, role, content, created_at) VALUES ($1, 'user', 'old', now() - interval '3 days'), ($2, 'user', 'new', now())", [oldId, freshId]);
    const chat = createChat({ db: pool, llm, turn: turnPlugin(), retentionDays: 2 });
    await chat.start();
    for (let i = 0; i < 50; i++) {
      const { rows } = await pool.query("SELECT id FROM chat_sessions WHERE id = $1", [oldId]);
      if (!rows.length) break;
      await settle();
    }
    await chat.stop();
    const { rows: sessions } = await pool.query("SELECT id FROM chat_sessions ORDER BY id");
    assert.deepEqual(sessions.map((r) => r.id), [freshId]);
    assert.throws(() => createChat({ db: pool, llm, turn: turnPlugin(), retentionDays: 0 }), /retentionDays/);
    assert.throws(() => createChat({ db: pool, llm, turn: turnPlugin(), agent: () => ({}) as AgentChannel }), /handoff is required/);
  });
});
