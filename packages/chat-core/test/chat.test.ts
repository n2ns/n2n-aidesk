import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import pg from "pg";
import { createChat } from "../dist/index.js";
import type { AgentChannel, ChatEvent, CustomerChannel, HandoffPlugin, LlmClient, TurnPlugin } from "../dist/types.js";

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

function memoryAgent(posts: { thread: string; text: string }[]): AgentChannel {
  let next = 1;
  return {
    maxTitleLength: 80,
    openThread: async () => `thread-${next++}`,
    renameThread: async () => {},
    post: async (thread, text) => { posts.push({ thread, text }); },
    postLocation: async () => {},
  };
}

test("idle handback returns a Telegram-only human session to AI and tells the thread", { skip: !dbUrl }, async () => {
  await withSchema(async (pool) => {
    const id = randomUUID();
    await pool.query(
      "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since, last_message_at) VALUES ($1, 'telegram', 'en', 'human', 'topic-7', now() - interval '2 hours', now() - interval '2 hours')",
      [id],
    );
    const posts: { thread: string; text: string }[] = [];
    const events: ChatEvent[] = [];
    const chat = createChat({
      db: pool, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => memoryAgent(posts),
      onEvent: (event) => { events.push(event); },
    });
    await chat.start();
    await chat.stop();
    const { rows } = await pool.query("SELECT mode FROM chat_sessions WHERE id = $1", [id]);
    assert.equal(rows[0].mode, "ai");
    assert.deepEqual(posts, [{ thread: "topic-7", text: "Idle 30" }]);
    await settle();
    assert.deepEqual(events.filter((e) => e.type === "handback_idle"), [{ type: "handback_idle", sessionId: id, idleMinutes: 30 }]);
  });
});

test("inbound calls: a channel without contact prompts hands over at once, staff replies are delivered once per key and closing returns to AI", { skip: !dbUrl }, async () => {
  await withSchema(async (pool) => {
    const posts: { thread: string; text: string }[] = [];
    const delivered: { sessionId: string; id: number; content: string }[] = [];
    const app: CustomerChannel = {
      id: "app",
      capabilities: { presence: false, asksContactBeforeHandoff: false },
      deliver: async (target, message) => { delivered.push({ sessionId: target.sessionId, id: message.id, content: message.content }); },
    };
    const chat = createChat({
      db: pool, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => memoryAgent(posts), customers: [() => app],
    });
    const sessionId = randomUUID();
    const base = { channel: "app", sessionId, locale: "en", rateKey: "app:1", signal: new AbortController().signal };
    const reply = await chat.customerMessage({ ...base, content: "Hi" });
    assert.deepEqual(reply, { kind: "reply", text: "Hello there" });
    // another channel's session is not found
    assert.deepEqual(await chat.customerMessage({ ...base, channel: "web", content: "Hi" }), { kind: "error", statusCode: 404, error: "Unknown chat session" });

    assert.deepEqual(await chat.requestHandoff({ channel: "app", sessionId, locale: "en", rateKey: "app:1", note: "Wants a person" }), { kind: "human" });
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /Wants a person/);
    const thread = posts[0].thread;

    const first = await chat.agentReply(thread, "Hello from staff", "staff-update-1");
    assert.equal(first.kind, "stored");
    assert.deepEqual(await chat.agentReply(thread, "Hello from staff", "staff-update-1"), { kind: "duplicate", sessionId });
    assert.deepEqual(delivered.map((d) => d.content), ["Hello from staff"]);
    assert.deepEqual(await chat.agentReply("no-such-thread", "Hi"), { kind: "unknown-thread" });

    const forwarded = await chat.customerMessage({ ...base, content: "Thanks" });
    assert.deepEqual(forwarded, { kind: "forwarded", mode: "human" });
    assert.equal(posts.at(-1)?.text, "Customer: Thanks");

    assert.deepEqual(await chat.closeHuman(thread), { kind: "closed", sessionId });
    assert.deepEqual(await chat.closeHuman(thread), { kind: "not-human", sessionId });
    assert.equal((await chat.store.getSession(sessionId))?.mode, "ai");
  });
});
