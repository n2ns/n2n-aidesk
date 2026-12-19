import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import Fastify from "fastify";
import pg from "pg";
import { createChat, type Chat } from "@n2ns/chat-core";
import { chatContext } from "@n2ns/chat-core/internal";
import type { AgentChannel, CustomerChannel, HandoffPlugin, LlmClient, StreamEvent, TurnPlugin } from "@n2ns/chat-core/types";
import { WEB_INTERNALS, webChannel } from "../dist/index.js";

const dbUrl = process.env.CHAT_CORE_TEST_DATABASE_URL;
const SETTINGS = { ipDaily: 100, sessionDaily: 100, messageMinute: 100, handoffMinute: 100, idleMinutes: 30 };

function turnPlugin(): TurnPlugin {
  return {
    locales: ["en"],
    settings: async () => SETTINGS,
    languageOf: (_text, siteLocale) => siteLocale,
    askedForPlace: () => false,
    formatStored: (content) => content,
    text: { connecting: { en: "Connecting." }, askContact: { en: "Phone?" }, withoutHandoffAnnouncement: (t) => t },
    rateLimit: { prefix: `mp-${randomUUID()}:`, timezoneOffsetMs: 0 },
    limitNotice: () => ({ code: "chat_rate_limit", message: "Slow down" }),
    contact: {},
    beforeModel: async () => ({ state: null }),
    keepsPendingAction: () => false,
    modelRequest: async () => ({ system: "test" }),
    selectCalls: (_state, calls) => calls,
    finalize: async (_turn, _state, draft) => ({ text: draft.text, status: "complete", handoff: draft.handoff }),
    failureNote: () => "failed",
  };
}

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
    presence: { left: "Customer left.", back: "Customer back.", notThere: "Not there.", idle: (m) => `Idle ${m}` },
  },
};

const waitFor = async (check: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

// Two "processes": two pools and two chats on one schema, each started (LISTEN, outbox, sweeps).
async function twoProcesses(run: (env: {
  admin: pg.Pool; a: Chat; b: Chat; posts: { thread: string; text: string }[];
  llm: { gate?: Promise<void>; started: string[] }; delivered: number[]; urlA: string; urlB: string;
}) => Promise<void>) {
  const schema = `mp_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Pool({ connectionString: dbUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pools = [0, 1].map(() => new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` }));
  const scoped = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  for (const name of ["0001_core.sql", "0002_forward_rejected.sql", "0003_deliveries.sql", "0004_web_streams.sql"]) {
    await scoped.query(readFileSync(new URL(`../../chat-core/migrations/${name}`, import.meta.url), "utf8"));
  }
  const posts: { thread: string; text: string }[] = [];
  const delivered: number[] = [];
  let thread = 0;
  const llmState: { gate?: Promise<void>; started: string[] } = { started: [] };
  const make = (pool: pg.Pool, name: string) => {
    const agent: AgentChannel = {
      maxTitleLength: 80,
      openThread: async () => `t${++thread}`,
      renameThread: async () => {},
      post: async (t, text) => { posts.push({ thread: t, text }); },
      postLocation: async () => {},
    };
    const app: CustomerChannel = {
      id: "app",
      capabilities: { presence: false, asksContactBeforeHandoff: false },
      deliver: async (_target, message) => { delivered.push(message.id); },
    };
    const llm: LlmClient = {
      model: "fake",
      async stream(request) {
        const last = request.messages.at(-1)?.content ?? "";
        llmState.started.push(`${name}:${last}:start`);
        const gate = llmState.gate;
        return (async function* (): AsyncGenerator<StreamEvent> {
          if (gate) await gate;
          llmState.started.push(`${name}:${last}:end`);
          yield { type: "text", text: `Reply to ${last}` };
        })();
      },
      async json() { return { content: "{}", promptTokens: 0, completionTokens: 0 }; },
    };
    return createChat({
      db: pool, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => agent,
      customers: [webChannel(), () => app], logger: { error: () => {}, warn: () => {} },
    });
  };
  const a = make(pools[0], "A");
  const b = make(pools[1], "B");
  const appA = Fastify();
  const appB = Fastify();
  await appA.register(a.fastify);
  await appB.register(b.fastify);
  const urlA = await appA.listen({ port: 0, host: "127.0.0.1" });
  const urlB = await appB.listen({ port: 0, host: "127.0.0.1" });
  try {
    await run({ admin: scoped, a, b, posts, llm: llmState, delivered, urlA, urlB });
  } finally {
    await appA.close();
    await appB.close();
    for (const p of pools) await p.end();
    await scoped.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
}

test("two chat processes on one database: SSE across processes, serialized sessions, single deliveries and one left notice", { skip: !dbUrl }, async (t) => {
  await twoProcesses(async ({ admin, a, b, posts, llm, delivered, urlA, urlB }) => {
    await t.test("a staff reply recorded in A reaches an SSE stream open on B", async () => {
      const sessionId = randomUUID();
      const handoff = await fetch(`${urlA}/chat/handoff`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, locale: "en" }),
      });
      assert.equal(handoff.status, 200);
      // a web customer without contact details is asked first; give one so the handoff starts
      await admin.query("UPDATE chat_sessions SET customer_contact = '+15550100123', pending_handoff = NULL WHERE id = $1", [sessionId]);
      assert.deepEqual(await (await fetch(`${urlA}/chat/handoff`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, locale: "en" }),
      })).json(), { mode: "human" });
      const thread = (await a.store.getSession(sessionId))!.handoff_thread!;
      const controller = new AbortController();
      const stream = await fetch(`${urlB}/chat/${sessionId}/events`, { signal: controller.signal });
      const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
      let text = "";
      const readUntil = async (needle: string) => {
        while (!text.includes(needle)) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("stream ended");
          text += chunk.value;
        }
      };
      await readUntil('"human"');
      const stored = await a.agentReply(thread, "Hello from A");
      assert.equal(stored.kind, "stored");
      await readUntil("Hello from A");
      controller.abort();
      await reader.cancel().catch(() => {});
    });

    await t.test("two requests of one session on A and B run one after another", async () => {
      const sessionId = randomUUID();
      const gate = Promise.withResolvers<void>();
      llm.gate = gate.promise;
      llm.started.length = 0;
      const post = (url: string, content: string) => fetch(`${url}/chat`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, locale: "en", messages: [{ role: "user", content }] }),
      });
      const first = post(urlA, "one");
      await waitFor(() => llm.started.includes("A:one:start"));
      const second = post(urlB, "two");
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.deepEqual(llm.started, ["A:one:start"], "B waits for the session lock held by A's turn");
      llm.gate = undefined;
      gate.resolve();
      const [r1, r2] = await Promise.all([first, second]);
      assert.equal(await r1.text(), "Reply to one");
      assert.equal(await r2.text(), "Reply to two");
      assert.deepEqual(llm.started, ["A:one:start", "A:one:end", "B:two:start", "B:two:end"]);
    });

    await t.test("each staff reply is delivered once although both processes run the outbox", async () => {
      delivered.length = 0;
      const ids: number[] = [];
      for (let i = 0; i < 6; i++) {
        const sessionId = randomUUID();
        assert.deepEqual(await a.requestHandoff({ channel: "app", sessionId, locale: "en", rateKey: sessionId }), { kind: "human" });
        const thread = (await a.store.getSession(sessionId))!.handoff_thread!;
        for (const text of ["x", "y"]) {
          const chat = (i + ids.length) % 2 ? a : b;
          const stored = await chat.agentReply(thread, `${text}${i}`);
          assert.equal(stored.kind, "stored");
          if (stored.kind === "stored") ids.push(stored.messageId);
        }
      }
      await waitFor(async () => (await admin.query("SELECT count(*)::int AS n FROM chat_deliveries WHERE status = 'pending'")).rows[0].n === 0);
      assert.deepEqual([...delivered].sort((x, y) => x - y), [...ids].sort((x, y) => x - y));
    });

    await t.test("a customer who left is reported once although both processes look", async () => {
      const sessionId = randomUUID();
      await admin.query(
        "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES ($1, 'web', 'en', 'human', 'left-thread', now() - interval '5 minutes')",
        [sessionId],
      );
      const internals = (chat: Chat) => (chatContext(chat).customers.get("web") as any)[WEB_INTERNALS].presence;
      posts.length = 0;
      await Promise.all([internals(a).sweepAbsent(), internals(b).sweepAbsent(), internals(a).sweepAbsent(), internals(b).sweepAbsent()]);
      await Promise.all([internals(a).sweepAbsent(), internals(b).sweepAbsent()]);
      assert.deepEqual(posts.filter((p) => p.thread === "left-thread").map((p) => p.text), ["Customer left."]);
      const { rows } = await admin.query("SELECT away_notice FROM chat_sessions WHERE id = $1", [sessionId]);
      assert.equal(rows[0].away_notice, "left");
    });
  });
});
