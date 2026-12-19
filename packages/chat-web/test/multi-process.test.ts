import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import Fastify from "fastify";
import pg from "pg";
import { createChat, type Chat } from "@n2ns/chat-core";
import { chatContext } from "@n2ns/chat-core/internal";
import type { AgentChannel, CustomerChannel, HandoffPlugin, LlmClient, StreamEvent, TurnPlugin } from "@n2ns/chat-core/types";
import { webChannel } from "../dist/index.js";

// the test-only internals of a web channel (not exported by the package)
const WEB_INTERNALS = Symbol.for("n2n-chat.web-internals");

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

    await t.test("an SSE stream gets every staff message in order when two processes deliver them (B 9, A 10)", async () => {
      const sessionId = randomUUID();
      await admin.query(
        "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since, away_notice) VALUES ($1, 'web', 'en', 'human', 'order-thread', now(), 'left')",
        [sessionId],
      );
      const webOf = (chat: Chat) => chatContext(chat).customers.get("web")!;
      const ctxA = chatContext(a);
      const ctxB = chatContext(b);
      await ctxA.outbox.stop();
      await ctxB.outbox.stop();
      try {
        const first = await a.agentReply("order-thread", "Message nine");
        const second = await a.agentReply("order-thread", "Message ten");
        assert.equal(first.kind, "stored");
        assert.equal(second.kind, "stored");
        const nine = first.kind === "stored" ? first.messageId : 0;
        const ten = second.kind === "stored" ? second.messageId : 0;
        const controller = new AbortController();
        const stream = await fetch(`${urlA}/chat/${sessionId}/events?after=${nine - 1}`, { signal: controller.signal });
        const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
        let text = "";
        const readUntil = async (needle: string) => {
          while (!text.includes(needle)) {
            const chunk = await reader.read();
            if (chunk.done) throw new Error("stream ended");
            text += chunk.value;
          }
        };
        // the backlog shows both; read past it, then deliver two newer ones across processes
        await readUntil("Message ten");
        const r11 = await a.agentReply("order-thread", "Message eleven");
        const r12 = await a.agentReply("order-thread", "Message twelve");
        const eleven = r11.kind === "stored" ? r11.messageId : 0;
        const twelve = r12.kind === "stored" ? r12.messageId : 0;
        assert.ok(ten < eleven && eleven < twelve);
        // B has delivered 11 (its row is sent), and A delivers 12 at once
        await admin.query("UPDATE chat_deliveries SET status = 'sent' WHERE message_id = $1", [eleven]);
        const progress = { sentParts: 0, onPart: async () => {} };
        await Promise.all([
          webOf(b).deliver({ sessionId }, { id: eleven, content: "Message eleven" }, progress),
          webOf(a).deliver({ sessionId }, { id: twelve, content: "Message twelve" }, progress),
        ]);
        await readUntil("Message twelve");
        await new Promise((resolve) => setTimeout(resolve, 300));
        const order = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
        assert.deepEqual(order, [nine, ten, eleven, twelve]);
        controller.abort();
        await reader.cancel().catch(() => {});
      } finally {
        await admin.query("UPDATE chat_deliveries SET status = 'sent' WHERE session_id = $1", [sessionId]);
        ctxA.outbox.start();
        ctxB.outbox.start();
      }
    });

    await t.test("a staff message whose NOTIFY was lost reaches the stream through the periodic re-query", async () => {
      const sessionId = randomUUID();
      await admin.query(
        "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since, away_notice) VALUES ($1, 'web', 'en', 'human', 'lost-thread', now(), 'left')",
        [sessionId],
      );
      const controller = new AbortController();
      const stream = await fetch(`${urlA}/chat/${sessionId}/events`, { signal: controller.signal });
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
      // another process stored and delivered a message, but its NOTIFY never arrived
      const { rows: [m] } = await admin.query<{ id: string }>(
        "INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'agent', 'Lost notify') RETURNING id::text",
        [sessionId],
      );
      await admin.query("INSERT INTO chat_deliveries (session_id, message_id, channel, status) VALUES ($1, $2, 'web', 'sent')", [sessionId, m.id]);
      const routes = (chatContext(a).customers.get("web") as any)[WEB_INTERNALS].routes;
      await routes.resyncStreams();
      await readUntil("Lost notify");
      controller.abort();
      await reader.cancel().catch(() => {});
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

test("H2: concurrent agentReply on a pool of size 2 does not deadlock", { skip: !dbUrl, timeout: 5_000 }, async () => {
  const schema = `h2_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Pool({ connectionString: dbUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}`, max: 2 });
  try {
    for (const name of ["0001_core.sql", "0002_forward_rejected.sql", "0003_deliveries.sql", "0004_web_streams.sql"]) {
      await pool.query(readFileSync(new URL(`../../chat-core/migrations/${name}`, import.meta.url), "utf8"));
    }
    const posts: { thread: string; text: string }[] = [];
    const agent: AgentChannel = {
      maxTitleLength: 80,
      openThread: async () => `t-${randomUUID().slice(0, 6)}`,
      renameThread: async () => {},
      post: async (thread, text) => { posts.push({ thread, text }); },
      postLocation: async () => {},
    };
    const llm: LlmClient = {
      model: "fake",
      stream: async () => (async function* () { yield { type: "text" as const, text: "hi" }; })(),
      json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }),
    };
    const chat = createChat({
      db: pool, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => agent,
      customers: [webChannel()], logger: { error: () => {}, warn: () => {} },
    });
    const s1 = randomUUID();
    const s2 = randomUUID();
    await pool.query(
      `INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since, away_notice)
       VALUES ($1, 'web', 'en', 'human', 'th-1', now() - interval '5 minutes', 'left'),
              ($2, 'web', 'en', 'human', 'th-2', now() - interval '5 minutes', 'left')`,
      [s1, s2],
    );
    await chat.start();
    const [r1, r2] = await Promise.all([
      chat.agentReply("th-1", "Hello 1", "k1"),
      chat.agentReply("th-2", "Hello 2", "k2"),
    ]);
    assert.equal(r1.kind, "stored");
    assert.equal(r2.kind, "stored");
    assert.equal(posts.filter((p) => p.text === "Not there.").length, 2);
    await chat.stop();
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test("M2 & L1: recordStreams order, stop cleanup & sweepAbsent wait, in-lock othersWatching, and dead-process row cleanup", { skip: !dbUrl, timeout: 10_000 }, async () => {
  const schema = `m2_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Pool({ connectionString: dbUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  try {
    for (const name of ["0001_core.sql", "0002_forward_rejected.sql", "0003_deliveries.sql", "0004_web_streams.sql"]) {
      await pool.query(readFileSync(new URL(`../../chat-core/migrations/${name}`, import.meta.url), "utf8"));
    }
    const insertDelay = Promise.withResolvers<void>();
    let delayNextInsert = false;
    let failNextInsert = false;
    const wrappedPool = {
      query: async (text: string, values?: unknown[]) => {
        if (text.includes("INSERT INTO chat_web_streams")) {
          if (failNextInsert) {
            failNextInsert = false;
            throw new Error("transient insert failure");
          }
          if (delayNextInsert) {
            delayNextInsert = false;
            await insertDelay.promise;
          }
        }
        return pool.query(text, values);
      },
      connect: () => pool.connect(),
    };
    const posts: { thread: string; text: string }[] = [];
    let postGate: Promise<void> | undefined;
    let onPostEnter: (() => void) | undefined;
    const agent: AgentChannel = {
      maxTitleLength: 80,
      openThread: async () => "t1",
      renameThread: async () => {},
      post: async (thread, text) => {
        if (postGate) {
          const gate = postGate;
          postGate = undefined;
          onPostEnter?.();
          onPostEnter = undefined;
          await gate;
        }
        posts.push({ thread, text });
      },
      postLocation: async () => {},
    };
    const llm: LlmClient = {
      model: "fake",
      stream: async () => (async function* () { yield { type: "text" as const, text: "hi" }; })(),
      json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }),
    };
    const chat = createChat({
      db: wrappedPool as any, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => agent,
      customers: [webChannel()], logger: { error: () => {}, warn: () => {} },
    });
    const presence = (chatContext(chat).customers.get("web") as any)[WEB_INTERNALS].presence;

    // 1. Out-of-order open/close must not leave a ghost row in chat_web_streams
    const sGhost = randomUUID();
    await pool.query("INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES ($1, 'web', 'en', 'human', 'th-ghost', now() - interval '5 minutes')", [sGhost]);
    delayNextInsert = true;
    presence.streamOpened(sGhost);
    presence.streamClosed(sGhost);
    insertDelay.resolve();
    await new Promise((r) => setTimeout(r, 80));
    const { rows: ghostRows } = await pool.query("SELECT * FROM chat_web_streams WHERE session_id = $1", [sGhost]);
    assert.equal(ghostRows.length, 0, "rapid open+close must not leave a ghost row in chat_web_streams");

    // 2. Failed initial INSERT is recovered by heartbeat refresh
    const sRecover = randomUUID();
    await pool.query("INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES ($1, 'web', 'en', 'human', 'th-rec', now() - interval '5 minutes')", [sRecover]);
    failNextInsert = true;
    presence.streamOpened(sRecover);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await pool.query("SELECT * FROM chat_web_streams WHERE session_id = $1", [sRecover])).rows.length, 0);
    assert.equal(typeof presence.refreshStreams, "function", "presence exposes refreshStreams for heartbeat upsert");
    await presence.refreshStreams();
    assert.equal((await pool.query("SELECT * FROM chat_web_streams WHERE session_id = $1", [sRecover])).rows.length, 1, "heartbeat must upsert missing row");

    // 3. othersWatching must be checked INSIDE the presence lock
    const sLock = randomUUID();
    await pool.query("INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES ($1, 'web', 'en', 'human', 'th-lock', now() - interval '5 minutes')", [sLock]);
    const peerClient = await pool.connect();
    await peerClient.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`n2n-chat:presence:${sLock}`]);
    posts.length = 0;
    const sweepPromise = presence.sweepAbsent();
    await new Promise((r) => setTimeout(r, 80));
    // While this process waits for the presence lock, another process opens a window for sLock
    await pool.query("INSERT INTO chat_web_streams (session_id, process_id, streams, seen_at) VALUES ($1, $2, 1, now())", [sLock, randomUUID()]);
    await peerClient.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`n2n-chat:presence:${sLock}`]);
    peerClient.release();
    await sweepPromise;
    assert.equal(posts.filter((p) => p.thread === "th-lock").length, 0, "must recheck othersWatching inside presence lock and skip left notice");

    // 4. L1: sweepAbsent cleans up expired chat_web_streams rows from dead processes
    const deadProc = randomUUID();
    await pool.query("INSERT INTO chat_web_streams (session_id, process_id, streams, seen_at) VALUES ($1, $2, 1, now() - interval '2 minutes')", [sGhost, deadProc]);
    await presence.sweepAbsent();
    const { rows: deadRows } = await pool.query("SELECT * FROM chat_web_streams WHERE process_id = $1", [deadProc]);
    assert.equal(deadRows.length, 0, "sweepAbsent must delete expired rows from dead processes");

    // 5. stop() deletes this process's rows unconditionally AND waits for an in-flight sweepAbsent()
    presence.streamClosed(sRecover);
    await pool.query("INSERT INTO chat_web_streams (session_id, process_id, streams, seen_at) VALUES ($1, $2, 1, now()) ON CONFLICT DO NOTHING", [sRecover, presence.processId]);
    const sWait = randomUUID();
    await pool.query("INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES ($1, 'web', 'en', 'human', 'th-wait', now() - interval '5 minutes')", [sWait]);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    postGate = gate.promise;
    onPostEnter = () => entered.resolve();
    let sweepFinished = false;
    const inFlightSweep = presence.sweepAbsent().then(() => { sweepFinished = true; });
    await entered.promise;
    let stopFinished = false;
    const stopPromise = chat.stop().then(() => { stopFinished = true; });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(stopFinished, false, "stop() must wait for an in-flight sweepAbsent() to finish");
    gate.resolve();
    await Promise.all([inFlightSweep, stopPromise]);
    assert.equal(sweepFinished, true);
    assert.equal(stopFinished, true);
    const { rows: ownRows } = await pool.query("SELECT * FROM chat_web_streams WHERE process_id = $1", [presence.processId]);
    assert.equal(ownRows.length, 0, "stop() must delete this process's chat_web_streams rows unconditionally");
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test("review-fix 4: refreshStreams does not resurrect a session closed while heartbeat is in flight", { skip: !dbUrl, timeout: 5_000 }, async () => {
  const schema = `rf4_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Pool({ connectionString: dbUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  try {
    for (const name of ["0001_core.sql", "0002_forward_rejected.sql", "0003_deliveries.sql", "0004_web_streams.sql"]) {
      await pool.query(readFileSync(new URL(`../../chat-core/migrations/${name}`, import.meta.url), "utf8"));
    }
    const pauseRefresh = Promise.withResolvers<void>();
    const refreshEntered = Promise.withResolvers<void>();
    let interceptNextRefresh = false;
    const wrappedPool = {
      query: async (text: string, values?: unknown[]) => {
        if (interceptNextRefresh && text.includes("INSERT INTO chat_web_streams")) {
          interceptNextRefresh = false;
          refreshEntered.resolve();
          await pauseRefresh.promise;
        }
        return pool.query(text, values);
      },
      connect: () => pool.connect(),
    };
    const agent: AgentChannel = {
      maxTitleLength: 80, openThread: async () => "t1", renameThread: async () => {},
      post: async () => {}, postLocation: async () => {},
    };
    const llm: LlmClient = {
      model: "fake",
      stream: async () => (async function* () {})(),
      json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }),
    };
    const chat = createChat({
      db: wrappedPool as any, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => agent,
      customers: [webChannel()], logger: { error: () => {}, warn: () => {} },
    });
    const presence = (chatContext(chat).customers.get("web") as any)[WEB_INTERNALS].presence;
    const s = randomUUID();
    await pool.query("INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES ($1, 'web', 'en', 'human', 'th-rf4', now())", [s]);
    presence.streamOpened(s);
    await new Promise((r) => setTimeout(r, 40));

    interceptNextRefresh = true;
    const refreshPromise = presence.refreshStreams();
    await refreshEntered.promise;
    // Customer closes stream while heartbeat refresh is in flight
    presence.streamClosed(s);
    await new Promise((r) => setTimeout(r, 40));
    pauseRefresh.resolve();
    await refreshPromise;
    await new Promise((r) => setTimeout(r, 40));
    const { rows } = await pool.query("SELECT * FROM chat_web_streams WHERE session_id = $1", [s]);
    assert.equal(rows.length, 0, "in-flight refreshStreams must not resurrect a closed session row");
    await chat.stop();
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test("a web delivery whose NOTIFY fails stays pending and is retried", { skip: !dbUrl, timeout: 10_000 }, async () => {
  const schema = `nf_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Pool({ connectionString: dbUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  try {
    for (const name of ["0001_core.sql", "0002_forward_rejected.sql", "0003_deliveries.sql", "0004_web_streams.sql"]) {
      await pool.query(readFileSync(new URL(`../../chat-core/migrations/${name}`, import.meta.url), "utf8"));
    }
    let failNotify = true;
    const wrappedPool = {
      query: async (text: string, values?: unknown[]) => {
        if (failNotify && text.includes("pg_notify") && String(values?.[1]).match(/:\d+$/)) throw new Error("notify failed");
        return pool.query(text, values);
      },
      connect: () => pool.connect(),
    };
    const agent: AgentChannel = {
      maxTitleLength: 80, openThread: async () => "t1", renameThread: async () => {},
      post: async () => {}, postLocation: async () => {},
    };
    const llm: LlmClient = {
      model: "fake",
      stream: async () => (async function* () {})(),
      json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }),
    };
    const chat = createChat({
      db: wrappedPool as any, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => agent,
      customers: [webChannel()], logger: { error: () => {}, warn: () => {} },
    });
    const sessionId = randomUUID();
    await pool.query(
      "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since, away_notice) VALUES ($1, 'web', 'en', 'human', 'nf-thread', now(), 'left')",
      [sessionId],
    );
    await chat.start();
    try {
      assert.equal((await chat.agentReply("nf-thread", "Hello")).kind, "stored");
      const row = async () => (await pool.query("SELECT status, attempts, last_error FROM chat_deliveries WHERE session_id = $1", [sessionId])).rows[0];
      await waitFor(async () => (await row()).last_error === "notify failed");
      assert.equal((await row()).status, "pending", "not marked sent while the NOTIFY failed");
      failNotify = false;
      await pool.query("UPDATE chat_deliveries SET next_attempt_at = now() WHERE session_id = $1", [sessionId]);
      chatContext(chat).outbox.kick();
      await waitFor(async () => (await row()).status === "sent");
      assert.ok((await row()).attempts >= 2);
    } finally {
      await chat.stop();
    }
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
