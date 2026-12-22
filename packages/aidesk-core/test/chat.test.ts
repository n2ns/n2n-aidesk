import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import Fastify from "fastify";
import { chatContext } from "../dist/internal.js";
import { CORE_MIGRATIONS, openDatabase, type OpenedDatabase } from "../dist/db.js";
import { createChat } from "../dist/index.js";
import { createBasicTurnPlugin, createDefaultHandoffPlugin } from "../dist/helpers/index.js";
import type { AgentChannel, ChatEvent, CustomerChannel, HandoffPlugin, LlmClient, TurnPlugin } from "../dist/types.js";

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

type TestDb = OpenedDatabase & { path: string };

// A fresh SQLite database file with the core schema; db is a second connection for the test's own setup and checks.
async function withSchema(run: (db: TestDb) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "n2n-aidesk-test-"));
  const path = join(dir, "chat.db");
  const db = openDatabase(path);
  db.migrate([CORE_MIGRATIONS]);
  try {
    await run(Object.assign(db, { path }));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const HOUR_MS = 3_600_000;

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("chat.start() purges by retentionDays and chat.stop() stops the timers", async () => {
  await withSchema(async (db) => {
    const oldId = randomUUID();
    const freshId = randomUUID();
    const now = Date.now();
    db.run("INSERT INTO chat_sessions (id, channel, locale, last_message_at) VALUES (?, 'web', 'en', ?), (?, 'web', 'en', ?)", oldId, now - 72 * HOUR_MS, freshId, now);
    db.run("INSERT INTO chat_messages (session_id, role, content, created_at) VALUES (?, 'user', 'old', ?), (?, 'user', 'new', ?)", oldId, now - 72 * HOUR_MS, freshId, now);
    const chat = createChat({ databasePath: db.path, llm, turn: turnPlugin(), retentionDays: 2 });
    await chat.start();
    for (let i = 0; i < 50; i++) {
      if (!db.get("SELECT id FROM chat_sessions WHERE id = ?", oldId)) break;
      await settle();
    }
    await chat.stop();
    const sessions = db.all<{ id: string }>("SELECT id FROM chat_sessions ORDER BY id");
    assert.deepEqual(sessions.map((r) => r.id), [freshId]);
    assert.throws(() => createChat({ databasePath: db.path, llm, turn: turnPlugin(), retentionDays: 0 }), /retentionDays/);
    assert.throws(() => createChat({ databasePath: db.path, llm, turn: turnPlugin(), agent: () => ({}) as AgentChannel }), /handoff is required/);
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

test("idle handback returns a Telegram-only human session to AI and tells the thread", async () => {
  await withSchema(async (db) => {
    const id = randomUUID();
    const twoHoursAgo = Date.now() - 2 * HOUR_MS;
    db.run(
      "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since, last_message_at) VALUES (?, 'telegram', 'en', 'human', 'topic-7', ?, ?)",
      id, twoHoursAgo, twoHoursAgo,
    );
    const posts: { thread: string; text: string }[] = [];
    const events: ChatEvent[] = [];
    const chat = createChat({
      databasePath: db.path, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => memoryAgent(posts),
      onEvent: (event) => { events.push(event); },
    });
    await chat.start();
    await chat.stop();
    assert.equal(db.get<{ mode: string }>("SELECT mode FROM chat_sessions WHERE id = ?", id)?.mode, "ai");
    assert.deepEqual(posts, [{ thread: "topic-7", text: "Idle 30" }]);
    await settle();
    assert.deepEqual(events.filter((e) => e.type === "handback_idle"), [{ type: "handback_idle", sessionId: id, idleMinutes: 30 }]);
  });
});

test("inbound calls: a channel without contact prompts hands over at once, staff replies are delivered once per key and closing returns to AI", async () => {
  await withSchema(async (db) => {
    const posts: { thread: string; text: string }[] = [];
    const delivered: { sessionId: string; id: number; content: string }[] = [];
    const app: CustomerChannel = {
      id: "app",
      capabilities: { presence: false, asksContactBeforeHandoff: false },
      deliver: async (target, message) => { delivered.push({ sessionId: target.sessionId, id: message.id, content: message.content }); },
    };
    const agent = memoryAgent(posts);
    const chat = createChat({
      databasePath: db.path, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => agent, customers: [() => app],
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

    await chat.start();
    const first = await chat.agentReply(thread, "Hello from staff", "staff-update-1");
    assert.equal(first.kind, "stored");
    assert.deepEqual(await chat.agentReply(thread, "Hello from staff", "staff-update-1"), { kind: "duplicate", sessionId });
    await waitFor(() => delivered.length === 1);
    assert.deepEqual(delivered.map((d) => d.content), ["Hello from staff"]);
    assert.deepEqual(await chat.agentReply("no-such-thread", "Hi"), { kind: "unknown-thread" });

    const forwarded = await chat.customerMessage({ ...base, content: "Thanks" });
    assert.deepEqual(forwarded, { kind: "forwarded", mode: "human" });
    assert.equal(posts.at(-1)?.text, "Customer: Thanks");

    assert.deepEqual(await chat.closeHuman(thread), { kind: "closed", sessionId });
    assert.deepEqual(await chat.closeHuman(thread), { kind: "not-human", sessionId });
    assert.equal((await chat.store.getSession(sessionId))?.mode, "ai");
    await chat.stop();
  });
});

async function waitFor(check: () => boolean | Promise<boolean>, ms = 15000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("the outbox delivers staff replies in order per session, resumes after sent parts, backs off and gives up once", async () => {
  await withSchema(async (db) => {
    const posts: { thread: string; text: string }[] = [];
    const events: ChatEvent[] = [];
    const sent: string[] = [];
    let failures: { [content: string]: unknown[] } = {};
    const app: CustomerChannel = {
      id: "app",
      capabilities: { presence: false, asksContactBeforeHandoff: false },
      deliver: async (_target, message, progress) => {
        const queued = failures[message.content];
        if (queued?.length) {
          const next = queued.shift();
          if (next === "part") {
            await progress.onPart(1);
            throw new Error("second part failed");
          }
          throw next;
        }
        sent.push(`${message.content}@${progress.sentParts}`);
      },
    };
    const chat = createChat({
      databasePath: db.path, llm, turn: turnPlugin(), agent: () => memoryAgent(posts), customers: [() => app],
      handoff: { ...handoffPlugin, staff: { ...handoffPlugin.staff, deliveryFailed: "Could not deliver." } },
      onEvent: (event) => { events.push(event); },
    });
    const a = randomUUID();
    const b = randomUUID();
    for (const id of [a, b]) {
      await chat.requestHandoff({ channel: "app", sessionId: id, locale: "en", rateKey: id });
    }
    const threadOf = async (id: string) => (await chat.store.getSession(id))!.handoff_thread!;
    await chat.start();
    // a: the first reply fails twice transiently (once after its first part); the second waits behind it
    failures = { "a1": ["part", new Error("timeout")] };
    await chat.agentReply(await threadOf(a), "a1");
    await chat.agentReply(await threadOf(a), "a2");
    // b is not held up by a
    await chat.agentReply(await threadOf(b), "b1");
    await waitFor(() => sent.includes("b1@0"));
    assert.ok(!sent.some((s) => s.startsWith("a2")), "a2 waits for a1");
    // let the retries come due now instead of after the backoff
    await waitFor(() => db.get<{ attempts: number }>("SELECT d.attempts FROM chat_deliveries d JOIN chat_messages m ON m.id = d.message_id WHERE m.content = 'a1'")!.attempts >= 1);
    for (let i = 0; i < 3 && !sent.includes("a1@1"); i++) {
      db.run("UPDATE chat_deliveries SET next_attempt_at = ? WHERE status = 'pending'", Date.now());
      await waitFor(() => db.get<{ n: number }>("SELECT count(*) AS n FROM chat_deliveries WHERE status = 'pending' AND next_attempt_at <= ?", Date.now())!.n === 0 || sent.includes("a1@1"));
    }
    await waitFor(() => sent.includes("a2@0"));
    // a1 resumed after its first part, before a2
    assert.ok(sent.indexOf("a1@1") >= 0 && sent.indexOf("a1@1") < sent.indexOf("a2@0"));

    // a permanent error fails the row and tells the thread once
    failures = { "b2": [Object.assign(new Error("blocked"), { permanent: true })] };
    await chat.agentReply(await threadOf(b), "b2");
    await waitFor(() => db.get<{ status: string }>("SELECT d.status FROM chat_deliveries d JOIN chat_messages m ON m.id = d.message_id WHERE m.content = 'b2'")!.status === "failed");
    await waitFor(() => posts.some((p) => p.text === "Could not deliver."));
    // a row pending for 24 h is given up on its next failure
    failures = { "a3": [new Error("down"), new Error("down")] };
    await chat.agentReply(await threadOf(a), "a3");
    db.run("UPDATE chat_deliveries SET created_at = ? WHERE message_id IN (SELECT id FROM chat_messages WHERE content = 'a3')", Date.now() - 25 * HOUR_MS);
    await waitFor(() => db.get<{ status: string }>("SELECT d.status FROM chat_deliveries d JOIN chat_messages m ON m.id = d.message_id WHERE m.content = 'a3'")!.status === "failed");
    await chat.stop();
    assert.equal(posts.filter((p) => p.text === "Could not deliver.").length, 2);
    await settle();
    assert.equal(events.filter((e) => e.type === "delivery_failed").length, 2);
    assert.ok(events.some((e) => e.type === "agent_reply_delivered"));
  });
});

test("M1: outbox does not head-of-line block another session and claims only registered channels", async () => {
  await withSchema(async (db) => {
    const posts: { thread: string; text: string }[] = [];
    const slowStarted = Promise.withResolvers<void>();
    const releaseSlow = Promise.withResolvers<void>();
    const delivered: string[] = [];
    const app: CustomerChannel = {
      id: "app",
      capabilities: { presence: false, asksContactBeforeHandoff: false },
      deliver: async (_target, message) => {
        if (message.content === "slow-a") {
          slowStarted.resolve();
          await releaseSlow.promise;
        }
        delivered.push(message.content);
      },
    };
    const agent = memoryAgent(posts);
    const chat = createChat({
      databasePath: db.path, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => agent, customers: [() => app],
    });
    const a = randomUUID();
    const b = randomUUID();
    const other = randomUUID();
    await chat.requestHandoff({ channel: "app", sessionId: a, locale: "en", rateKey: "a" });
    await chat.requestHandoff({ channel: "app", sessionId: b, locale: "en", rateKey: "b" });
    // Unregistered channel "sms" has a pending delivery row: this chat must NOT claim or fail it
    db.run("INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread) VALUES (?, 'sms', 'en', 'human', 'sms-t')", other);
    const smsMsg = { id: db.run("INSERT INTO chat_messages (session_id, role, content) VALUES (?, 'agent', 'sms-1')", other).lastInsertRowid };
    db.run("INSERT INTO chat_deliveries (session_id, message_id, channel) VALUES (?, ?, 'sms')", other, smsMsg.id);

    const threadOf = async (id: string) => (await chat.store.getSession(id))!.handoff_thread!;
    await chat.start();

    // 1. Start slow delivery for session A, wait until worker 1 is inside deliver() and speculative worker 2 has exited
    await chat.agentReply(await threadOf(a), "slow-a");
    await slowStarted.promise;
    await new Promise((r) => setTimeout(r, 100));

    // 2. Session B arrives while worker 1 is blocked: B must deliver promptly BEFORE slow-a finishes
    await chat.agentReply(await threadOf(b), "fast-b");
    await waitFor(() => delivered.includes("fast-b"), 1500);
    assert.ok(!delivered.includes("slow-a"), "fast-b must complete while slow-a is still blocked");
    releaseSlow.resolve();
    await waitFor(() => delivered.includes("slow-a"));

    // 3. Unregistered channel row remains pending (not failed)
    const smsRow = db.get<{ status: string }>("SELECT status FROM chat_deliveries WHERE message_id = ?", smsMsg.id)!;
    assert.equal(smsRow.status, "pending", "outbox must not claim or fail deliveries of unregistered channels");
    await chat.stop();

  });
});

test("maxConcurrentModelRequests: model requests above the limit wait their turn, first come first served", async () => {
  await withSchema(async (db) => {
    const started: string[] = [];
    const gates = new Map<string, PromiseWithResolvers<void>>();
    const queuedLlm: LlmClient = {
      model: "fake-queued",
      async stream(request) {
        const text = request.messages.at(-1)!.content;
        started.push(text);
        const gate = Promise.withResolvers<void>();
        gates.set(text, gate);
        return (async function* () {
          await gate.promise;
          yield { type: "text" as const, text: `re: ${text}` };
        })();
      },
      async json() {
        return { content: "{}", promptTokens: 0, completionTokens: 0 };
      },
    };
    const app: CustomerChannel = { id: "app", capabilities: { presence: false, asksContactBeforeHandoff: false }, deliver: async () => {} };
    assert.throws(
      () => createChat({ databasePath: db.path, llm: queuedLlm, turn: turnPlugin(), maxConcurrentModelRequests: 0 }),
      /maxConcurrentModelRequests/,
    );
    const chat = createChat({ databasePath: db.path, llm: queuedLlm, turn: turnPlugin(), customers: [() => app], maxConcurrentModelRequests: 2 });
    const ask = (content: string) => chat.customerMessage({
      channel: "app", sessionId: randomUUID(), locale: "en", content, rateKey: content, signal: new AbortController().signal,
    });
    const replies = ["a", "b", "c", "d"].map((content) => ask(content));
    await waitFor(() => started.length === 2);
    await settle();
    assert.deepEqual(started, ["a", "b"], "only two requests run at once");
    gates.get("b")!.resolve();
    await waitFor(() => started.length === 3);
    assert.deepEqual(started, ["a", "b", "c"], "the first waiting request takes the freed place");
    gates.get("a")!.resolve();
    await waitFor(() => started.length === 4);
    gates.get("c")!.resolve();
    gates.get("d")!.resolve();
    assert.deepEqual((await Promise.all(replies)).map((r) => r.kind === "reply" && r.text), ["re: a", "re: b", "re: c", "re: d"]);
    await chat.stop();
  });
});

test("a shared location is stored with the customer's message and reaches the model as text", async () => {
  await withSchema(async (db) => {
    const seen: string[] = [];
    const placeLlm: LlmClient = {
      model: "fake-place",
      async stream(request) {
        seen.push(request.messages.at(-1)!.content);
        return (async function* () { yield { type: "text" as const, text: "Thanks" }; })();
      },
      async json() { return { content: "{}", promptTokens: 0, completionTokens: 0 }; },
    };
    const app: CustomerChannel = { id: "app", capabilities: { presence: false, asksContactBeforeHandoff: false }, deliver: async () => {} };
    const chat = createChat({
      databasePath: db.path, llm: placeLlm, customers: [() => app],
      turn: turnPlugin({ formatStored: (content, place) => place ? `${content} [${place.latitude},${place.longitude}]` : content }),
    });
    const sessionId = randomUUID();
    const place = { latitude: 11.5564, longitude: 104.9282 };
    const res = await chat.customerMessage({
      channel: "app", sessionId, locale: "en", content: "I am here", place, rateKey: "p", signal: new AbortController().signal,
    });
    assert.equal(res.kind, "reply");
    assert.deepEqual(seen, ["I am here [11.5564,104.9282]"]);
    assert.equal(db.get<{ content: string }>("SELECT content FROM chat_messages WHERE session_id = ? AND role = 'user'", sessionId)!.content, "I am here [11.5564,104.9282]");
    assert.deepEqual(JSON.parse(db.get<{ shared_location: string }>("SELECT shared_location FROM chat_sessions WHERE id = ?", sessionId)!.shared_location), place);
    await chat.stop();
  });
});

test("site events are stored, signed and sent in order, and a failed one is retried", { timeout: 20_000 }, async () => {
  await withSchema(async (db) => {
    const received: { body: string; signature: string }[] = [];
    let failNext = true;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        if (failNext) {
          failNext = false;
          res.writeHead(500).end();
          return;
        }
        received.push({ body, signature: String(req.headers["x-n2n-signature"]) });
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const posts: { thread: string; text: string }[] = [];
    const app: CustomerChannel = { id: "app", capabilities: { presence: false, asksContactBeforeHandoff: false }, deliver: async () => {} };
    const chat = createChat({
      databasePath: db.path, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => memoryAgent(posts), customers: [() => app],
      siteEvents: { url: `http://127.0.0.1:${port}/events`, secret: "site-secret" },
    });
    try {
      await chat.start();
      const sessionId = randomUUID();
      await chat.customerMessage({ channel: "app", sessionId, locale: "en", content: "Hi", rateKey: "e", signal: new AbortController().signal });
      await chat.requestHandoff({ channel: "app", sessionId, locale: "en", rateKey: "e" });
      await chat.closeHuman(posts[0].thread);
      // The receiver sees the request before the sender records the 204 response.
      const statuses = () => db.all<{ status: string }>("SELECT status FROM chat_site_events ORDER BY id").map((r) => r.status);
      await waitFor(() => {
        const rows = statuses();
        return rows.length === 3 && rows.every((status) => status === "sent");
      });
      const bodies = received.map((r) => JSON.parse(r.body));
      assert.deepEqual(bodies.map((b) => b.type), ["session_started", "handoff_started", "handoff_closed"], "in order, the first after its retry");
      assert.ok(bodies.every((b) => b.sessionId === sessionId && b.channel === "app" && typeof b.id === "string" && typeof b.at === "string"));
      assert.equal(bodies[0].locale, "en");
      assert.equal(bodies[1].thread, posts[0].thread);
      assert.equal(bodies[2].reason, "staff");
      for (const { body, signature } of received) {
        const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(signature);
        assert.ok(match, signature);
        assert.ok(Math.abs(Date.now() / 1000 - Number(match[1])) < 60, "the timestamp is current");
        assert.equal(match[2], createHmac("sha256", "site-secret").update(`${match[1]}.${body}`).digest("hex"));
      }
      assert.deepEqual(statuses(), ["sent", "sent", "sent"]);
    } finally {
      await chat.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test("plugin hooks reach the chat's model client through turn.llm", async () => {
  await withSchema(async (db) => {
    const seen: unknown[] = [];
    const app: CustomerChannel = {
      id: "app",
      capabilities: { presence: false, asksContactBeforeHandoff: false },
      deliver: async () => {},
    };
    const chat = createChat({
      databasePath: db.path, llm,
      turn: turnPlugin({
        beforeModel: async (turn) => {
          seen.push(turn.llm);
          return { state: null };
        },
      }),
      customers: [() => app],
    });
    const res = await chat.customerMessage({
      channel: "app", sessionId: randomUUID(), locale: "en", content: "Hi", rateKey: "k", signal: new AbortController().signal,
    });
    assert.equal(res.kind, "reply");
    assert.equal(seen.length, 1);
    const turnLlm = seen[0] as LlmClient;
    assert.equal(turnLlm.model, llm.model);
    const request = { system: "", user: "", maxTokens: 1, timeoutMs: 1000 };
    assert.deepEqual(await turnLlm.json(request, new AbortController().signal), await llm.json(request, new AbortController().signal));
  });
});

test("M5: countsTowardDailyLimit receives channel in customerMessage", async () => {
  await withSchema(async (db) => {
    const seenChannels: unknown[] = [];
    const app: CustomerChannel = {
      id: "app",
      capabilities: { presence: false, asksContactBeforeHandoff: false },
      deliver: async () => {},
    };
    const chat = createChat({
      databasePath: db.path, llm,
      turn: turnPlugin({
        countsTowardDailyLimit: (input: any) => {
          seenChannels.push(input.channel);
          return true;
        },
      }),
      customers: [() => app],
    });
    const res = await chat.customerMessage({
      channel: "app", sessionId: randomUUID(), locale: "en", content: "Hi", rateKey: "k", signal: new AbortController().signal,
    });
    assert.equal(res.kind, "reply");
    assert.deepEqual(seenChannels, ["app"]);
  });
});

test("createChat with createBasicTurnPlugin and createDefaultHandoffPlugin runs a full AI turn and handoff", async () => {
  await withSchema(async (db) => {
    const posts: { thread: string; text: string }[] = [];
    const delivered: string[] = [];
    const app: CustomerChannel = {
      id: "app",
      capabilities: { presence: false, asksContactBeforeHandoff: false },
      deliver: async (_target, message) => { delivered.push(message.content); },
    };
    let nextHandoff = false;
    const basicLlm: LlmClient = {
      model: "fake-basic",
      async stream() {
        const handoffNow = nextHandoff;
        return (async function* () {
          if (handoffNow) {
            yield { type: "text" as const, text: "Connecting you to support." };
            yield { type: "handoff" as const };
          } else {
            yield { type: "text" as const, text: "We are open 9 to 5." };
          }
          yield { type: "usage" as const, prompt: 10, completion: 5 };
        })();
      },
      async json() { return { content: "{}", promptTokens: 0, completionTokens: 0 }; },
    };
    const chat = createChat({
      databasePath: db.path,
      llm: basicLlm,
      turn: createBasicTurnPlugin({
        locales: ["en", "zh"],
        system: "You answer questions for Example Ltd.",
        rateLimit: { prefix: `basic-${randomUUID()}:`, timezoneOffsetMs: 0 },
      }),
      handoff: createDefaultHandoffPlugin({ locale: "zh" }),
      agent: () => memoryAgent(posts),
      customers: [() => app],
    });
    const sessionId = randomUUID();
    const first = await chat.customerMessage({
      channel: "app", sessionId, locale: "en", content: "What are your hours?", rateKey: "user-1", signal: new AbortController().signal,
    });
    assert.deepEqual(first, { kind: "reply", text: "We are open 9 to 5." });

    nextHandoff = true;
    const second = await chat.customerMessage({
      channel: "app", sessionId, locale: "en", content: "Please connect me to a human", rateKey: "user-1", signal: new AbortController().signal,
    });
    assert.deepEqual(second, { kind: "reply", text: "Connecting you to support." });
    assert.equal((await chat.store.getSession(sessionId))?.mode, "human");
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /What are your hours\?/);

    await chat.start();
    const thread = (await chat.store.getSession(sessionId))!.handoff_thread!;
    const staffReply = await chat.agentReply(thread, "Hi, I can help!");
    assert.equal(staffReply.kind, "stored");
    await waitFor(() => delivered.includes("Hi, I can help!"));
    await chat.stop();
  });
});

test("handoff warnings omit the session credential", async () => {
  const warnings: string[] = [];
  const sessionId = randomUUID();
  const chat = createChat({
    databasePath: ":memory:", llm,
    turn: turnPlugin({ finalize: async () => ({ text: "Help", status: "complete", handoff: true }) }),
    customers: [() => ({
      id: "web", capabilities: { presence: false, asksContactBeforeHandoff: false }, deliver: async () => {},
    })],
    logger: { error: () => {}, warn: (message) => warnings.push(message) },
  });
  try {
    await chat.customerMessage({ channel: "web", sessionId, locale: "en", rateKey: "test", content: "Hi", signal: new AbortController().signal });
    assert.ok(warnings.some((message) => message.includes("no agent channel")));
    assert.ok(warnings.every((message) => !message.includes(sessionId)));
  } finally {
    await chat.stop();
  }
});

function message(content: string) {
  return { channel: "web", sessionId: randomUUID(), locale: "en", content, rateKey: "test", signal: new AbortController().signal };
}

test("Fastify closes channel routes before closing the chat database", async () => {
  const chat = createChat({
    databasePath: ":memory:", llm, turn: turnPlugin(), handoff: handoffPlugin,
    agent: () => ({
      ...memoryAgent([]),
      routes: async (app) => {
        app.addHook("onClose", async () => { await chat.store.getSession("check"); });
      },
    }),
  });
  const app = Fastify();
  await app.register(chat.fastify);
  await app.ready();
  await app.close();
});

test("stop waits for running and queued work even without start", async () => {
  const chat = createChat({ databasePath: ":memory:", llm, turn: turnPlugin() });
  const first = message("first");
  const running = chat.customerMessage(first);
  const queued = chat.customerMessage({ ...first, content: "second" });
  const [a, b] = await Promise.all([running, queued, chat.stop()]);
  assert.deepEqual([a.kind, b.kind], ["reply", "reply"]);
});

for (const disconnect of [false, true]) {
  test(`an expired finalize cannot supersede the next turn (disconnect: ${disconnect})`, async () => {
    const client = new AbortController();
    const release = Promise.withResolvers<void>();
    const chat = createChat({
      databasePath: ":memory:", llm, sessionLockTimeoutMs: 100, logger: { error() {}, warn() {} },
      turn: turnPlugin({
        async finalize(turn) {
          if (turn.lastContent === "first") {
            if (disconnect) client.abort();
            await release.promise;
          }
          else {
            release.resolve();
            await settle();
          }
          return { status: "complete", text: "ok", handoff: false };
        },
      }),
    });
    const first = message("first");
    try {
      assert.equal((await chat.customerMessage({ ...first, signal: client.signal })).kind, "error");
      assert.equal((await chat.customerMessage({ ...first, content: "second" })).kind, "reply");
    } finally {
      release.resolve();
      await chat.stop();
    }
  });
}

test("idle sweep skips a human conversation while its message settings are loading", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hold = false;
  const chat = createChat({
    databasePath: ":memory:", llm, agent: () => memoryAgent([]), handoff: handoffPlugin,
    turn: turnPlugin({ settings: async (context) => {
      if (hold && context) {
        started.resolve();
        await release.promise;
      }
      return SETTINGS;
    } }),
  });
  const input = message("hi");
  try {
    await chat.requestHandoff(input);
    const ctx = chatContext(chat);
    ctx.db.run("UPDATE chat_sessions SET human_since = 1, last_message_at = 1");
    hold = true;
    const pending = chat.customerMessage(input);
    await started.promise;
    await ctx.idle.returnIdle();
    release.resolve();
    assert.equal((await pending).kind, "forwarded");
    assert.equal((await chat.store.getSession(input.sessionId))?.mode, "human");
  } finally {
    release.resolve();
    await chat.stop();
  }
});

test("contact deferral keeps the handoff source and note", async () => {
  const posts: { thread: string; text: string }[] = [];
  const chat = createChat({
    databasePath: ":memory:", llm, agent: () => memoryAgent(posts), handoff: handoffPlugin, turn: turnPlugin(),
    customers: [() => ({ id: "web", capabilities: { presence: false, asksContactBeforeHandoff: true }, deliver: async () => {} })],
  });
  const input = message("no phone");
  try {
    assert.equal((await chat.requestHandoff({ ...input, source: "Billing", note: "Invoice" })).kind, "ask-contact");
    await chat.customerMessage(input);
    assert.match(posts[0].text, /Billing/);
    assert.match(posts[0].text, /Invoice/);
  } finally {
    await chat.stop();
  }
});

test("beforeTurn rejects a language outside the configured locales", async () => {
  const chat = createChat({
    databasePath: ":memory:", llm, logger: { error() {}, warn() {} },
    turn: createBasicTurnPlugin({ system: "test", locales: ["en"], beforeTurn: async () => ({ language: "xx", reply: "wrong" }), toolError: () => "invalid" }),
  });
  const input = message("hi");
  try {
    const result = await chat.customerMessage(input);
    assert.equal((await chat.store.getSession(input.sessionId))?.locale, "en");
    assert.equal(result.kind === "reply" && result.text, "invalid");
  } finally {
    await chat.stop();
  }
});

test("stop waits for staff replies still resolving their thread", async () => {
  const posts: { thread: string; text: string }[] = [];
  const chat = createChat({ databasePath: ":memory:", llm, turn: turnPlugin(), agent: () => memoryAgent(posts), handoff: handoffPlugin });
  await chat.start();
  await chat.requestHandoff(message("help"));
  const replies = Array.from({ length: 4 }, (_, i) => chat.agentReply(posts[0].thread, String(i)));
  const [stored] = await Promise.all([Promise.all(replies), chat.stop()]);
  assert.ok(stored.every(r => r.kind === "stored"));
});

test("an expired beforeTurn cannot change the next turn's language", async () => {
  const release = Promise.withResolvers<void>();
  const chat = createChat({
    databasePath: ":memory:", llm, sessionLockTimeoutMs: 100, logger: { error() {}, warn() {} },
    turn: createBasicTurnPlugin({
      system: "test", locales: ["en", "zh"],
      beforeTurn: async (turn) => {
        if (turn.lastContent === "first") {
          await release.promise;
          return { language: "zh", reply: "late" };
        }
        return { language: "en", reply: "ok" };
      },
    }),
  });
  const first = message("first");
  try {
    assert.equal((await chat.customerMessage(first)).kind, "error");
    assert.equal((await chat.customerMessage({ ...first, content: "second" })).kind, "reply");
    release.resolve();
    await settle();
    assert.equal((await chat.store.getSession(first.sessionId))?.locale, "en");
  } finally {
    release.resolve();
    await chat.stop();
  }
});

test("an AI-only restart returns existing human sessions to AI", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  await withSchema(async (db) => {
    const input = message("Hi");
    const first = createChat({ databasePath: db.path, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => memoryAgent([]) });
    try {
      assert.equal((await first.requestHandoff(input)).kind, "human");
    } finally {
      await first.stop();
    }
    const chat = createChat({ databasePath: db.path, llm, turn: turnPlugin(), siteEvents });
    try {
      await chat.start();
      const result = await chat.customerMessage(input);
      assert.equal(result.kind, "reply");
      assert.equal(db.get("SELECT payload ->> 'reason' AS reason FROM chat_site_events WHERE type = 'handoff_closed'")?.reason, "disabled");
      assert.equal((await chat.store.getSession(input.sessionId))?.mode, "ai");
    } finally {
      await chat.stop();
    }
  });
});

const siteEvents = { url: "https://site.invalid/events", secret: "test" };

test("a staff reply reopening a closed thread records handoff_started exactly once", async () => {
  const chat = createChat({ databasePath: ":memory:", llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => memoryAgent([]), siteEvents });
  try {
    const input = message("Hi");
    await chat.requestHandoff(input);
    const thread = (await chat.store.getSession(input.sessionId))!.handoff_thread!;
    await chat.closeHuman(thread);
    await chat.agentReply(thread, "Back", "reply");
    await chat.agentReply(thread, "Back", "reply");
    const rows = chatContext(chat).db.all("SELECT type, payload FROM chat_site_events ORDER BY id");
    assert.deepEqual(rows.map((r) => r.type), ["session_started", "handoff_started", "handoff_closed", "handoff_started"]);
    const last = JSON.parse(rows.at(-1)!.payload);
    assert.equal(last.thread, thread);
    assert.equal(last.source, "staff");
  } finally {
    await chat.stop();
  }
});

test("idle notifications cannot overwrite a concurrent staff reopen", async () => {
  const posts: string[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const chat = createChat({
    databasePath: ":memory:", llm, turn: turnPlugin(), handoff: handoffPlugin,
    agent: () => ({ ...memoryAgent([]), async post(thread, text) {
      if (!text.startsWith("Idle ")) return;
      posts.push(thread);
      started.resolve();
      await release.promise;
    } }),
  });
  const ctx = chatContext(chat);
  try {
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const modes = new Map<string, string>();
    for (const id of ids) {
      ctx.db.run("INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since, last_message_at) VALUES (?, 'web', 'en', 'human', ?, 1, 1)", id, id);
      ctx.live.subscribe(id, (event) => { if (event.type === "mode") modes.set(id, event.mode); });
    }
    const sweep = ctx.idle.returnIdle();
    await started.promise;
    const [other, closed] = ids.filter((id) => id !== posts[0]);
    await chat.agentReply(other, "Back");
    await chat.agentReply(closed, "Back");
    await chat.closeHuman(closed);
    release.resolve();
    await sweep;
    assert.equal((await chat.store.getSession(other))?.mode, "human");
    assert.equal(modes.get(other), "human");
    assert.deepEqual(posts, [posts[0]]);
  } finally {
    release.resolve();
    await chat.stop();
  }
});

test("a failed site event insert rolls back the session change and its notification", async () => {
  const events: ChatEvent[] = [];
  const chat = createChat({
    databasePath: ":memory:", llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => memoryAgent([]), siteEvents,
    onEvent: (event) => { events.push(event); },
  });
  const { db } = chatContext(chat);
  const input = message("Hi");
  try {
    db.run("CREATE TRIGGER reject_event BEFORE INSERT ON chat_site_events BEGIN SELECT RAISE(ABORT, 'event rejected'); END");
    await assert.rejects(chat.store.ensureSession(input.sessionId, "en", null), /event rejected/);
    assert.equal(await chat.store.getSession(input.sessionId), undefined);
    assert.equal(events.length, 0);
    db.run("DROP TRIGGER reject_event");
    await chat.requestHandoff(input);
    const thread = (await chat.store.getSession(input.sessionId))!.handoff_thread!;
    db.run("CREATE TRIGGER reject_event BEFORE INSERT ON chat_site_events BEGIN SELECT RAISE(ABORT, 'event rejected'); END");
    await assert.rejects(chat.closeHuman(thread), /event rejected/);
    assert.equal((await chat.store.getSession(input.sessionId))?.mode, "human");
    assert.deepEqual(events.map((event) => event.type), ["session_created", "handoff_started"]);
  } finally {
    await chat.stop();
  }
});

test("a late handoff summary cannot reopen a thread after a staff reply and close", async () => {
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const chat = createChat({
    databasePath: ":memory:", llm, turn: turnPlugin(), handoff: handoffPlugin, siteEvents,
    agent: () => ({ ...memoryAgent([]), async post() { started.resolve(); await release.promise; } }),
  });
  const ctx = chatContext(chat);
  const id = randomUUID();
  try {
    await chat.store.ensureSession(id, "en", null);
    const delayed = ctx.handoffs.handoff(id);
    await started.promise;
    await chat.agentReply("thread-1", "Back");
    await chat.closeHuman("thread-1");
    release.resolve();
    await delayed;
    assert.equal((await chat.store.getSession(id))?.mode, "ai");
    assert.equal(ctx.db.get("SELECT count(*) AS n FROM chat_site_events WHERE type = 'handoff_started'")?.n, 1);
  } finally {
    release.resolve();
    await chat.stop();
  }
});

test("a retry after afterTurn fails reuses successful site tool results across restarts until success or ten minutes after storage", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await withSchema(async (db) => {
    const input = { ...message("Save it"), clientMessageId: "save-1" };
    let writes = 0;
    let fail = true;
    let args = '{"order":{"id":1,"items":[2,3]}}';
    let name = "save";
    let repeat = false;
    const results: string[] = [];
    const open = () => createChat({
      databasePath: db.path, retentionDays: 1,
      logger: { error() {}, warn() {} },
      llm: {
        ...llm,
        async stream(request) {
          return (async function* () {
            const last = request.messages.at(-1)!;
            if (last.role === "tool") {
              results.push(last.content);
              yield { type: "text" as const, text: "Saved." };
            } else {
              yield { type: "tools" as const, calls: repeat ? [{ name, args }, { name, args }] : [{ name, args }] };
            }
          })();
        },
      },
      turn: createBasicTurnPlugin({
        system: "test",
        toolProvider: {
          list: async () => ["save", "update"].map(name => ({ name, description: name, parameters: { type: "object" } })),
          call: async () => ({ text: `result-${++writes}`, action: `action-${writes}` }),
        },
        afterTurn: async () => {
          if (fail) throw new Error("afterTurn failed");
          return undefined;
        },
      }),
    });
    const first = open();
    try {
      assert.deepEqual(await first.customerMessage(input), { kind: "error", statusCode: 502, error: "The assistant is unavailable" });
      assert.equal(writes, 1);
    } finally {
      await first.stop();
    }

    const chat = open();
    try {
      args = '{"order":{"items":[2,3], "id":1}}';
      fail = false;
      assert.deepEqual(await chat.customerMessage(input), { kind: "reply", text: "Saved.", action: "action-1" });
      assert.equal(writes, 1);
      assert.deepEqual(results, ["result-1", "result-1"]);
      assert.equal(db.get("SELECT 1 FROM chat_tool_results"), undefined);

      fail = true;
      await chat.customerMessage(input);
      await chat.customerMessage({ ...input, sessionId: randomUUID() });
      await chat.customerMessage({ ...input, clientMessageId: "save-2" });
      name = "update";
      await chat.customerMessage(input);
      args = '{"order":{"items":[3,2],"id":1}}';
      await chat.customerMessage(input);
      assert.equal(writes, 6, "session, message, name and argument changes must call the tool");
      now += 10 * 60_000 - 1;
      await chat.customerMessage(input);
      assert.equal(writes, 6, "an entry remains reusable just before ten minutes");
      now += 1;
      await chat.customerMessage(input);
      assert.equal(writes, 7, "a retry does not extend the ten minutes from storage");
      await chat.store.purge(1);
      assert.equal(db.get("SELECT count(*) AS n FROM chat_tool_results")!.n, 1);

      repeat = true;
      const repeated = { ...input, clientMessageId: "repeat" };
      await chat.customerMessage(repeated);
      assert.equal(writes, 9, "two calls in the initial turn both run");
      fail = false;
      await chat.customerMessage(repeated);
      assert.equal(writes, 9, "the retry only reuses results from a previous attempt");

      const rejected = await chat.store.addMessage(input.sessionId, "user", input.content, undefined, false, undefined, input.clientMessageId);
      await chat.store.rejectForward(rejected);
      assert.equal(db.get("SELECT count(*) AS n FROM chat_tool_results")!.n, 1);
      await chat.store.confirmSummary(input.sessionId, rejected, rejected);
      assert.equal(db.get("SELECT count(*) AS n FROM chat_tool_results")!.n, 0, "delivery in a later summary clears the result");
    } finally {
      await chat.stop();
    }
  });
});

test("dynamic turn settings supply the idle timeout for each handoff", async () => {
  const a = message("a"), b = message("b");
  const chat = createChat({
    databasePath: ":memory:", llm, handoff: handoffPlugin, agent: () => memoryAgent([]),
    turn: turnPlugin({ settings: async (context) => ({
      ...SETTINGS, idleMinutes: context?.sessionId === a.sessionId ? 5 : 30,
    }) }),
  });
  try {
    await chat.requestHandoff(a);
    await chat.requestHandoff(b);
    const { db, idle } = chatContext(chat);
    const then = Date.now() - 10 * 60_000;
    db.run("UPDATE chat_sessions SET human_since = ?, last_message_at = ?", then, then);
    await idle.returnIdle();
    assert.equal((await chat.store.getSession(a.sessionId))?.mode, "ai");
    assert.equal((await chat.store.getSession(b.sessionId))?.mode, "human");
  } finally {
    await chat.stop();
  }
});

test("idle handback forgets the shared location and pending action, as a staff close does", async () => {
  const chat = createChat({
    databasePath: ":memory:", llm, agent: () => memoryAgent([]), handoff: handoffPlugin, turn: turnPlugin(),
    customers: [() => ({ id: "web", capabilities: { presence: false, asksContactBeforeHandoff: false }, deliver: async () => {} })],
  });
  try {
    const input = message("hi");
    await chat.requestHandoff(input);
    const ctx = chatContext(chat);
    ctx.db.run(`UPDATE chat_sessions SET human_since = 1, last_message_at = 1,
      shared_location = '{"latitude":1,"longitude":2,"timestamp":1}', pending_action = '{"version":1}'`);
    await ctx.idle.returnIdle();
    assert.deepEqual({ ...ctx.db.get<object>("SELECT mode, shared_location, pending_action FROM chat_sessions") },
      { mode: "ai", shared_location: null, pending_action: null });
  } finally {
    await chat.stop();
  }
});
