import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import pg from "pg";
import { createChat } from "../dist/index.js";
import { createBasicTurnPlugin, createDefaultHandoffPlugin } from "../dist/helpers/index.js";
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
    for (const file of ["0001_core.sql", "0002_forward_rejected.sql", "0003_deliveries.sql", "0004_web_streams.sql"]) {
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
    const agent = memoryAgent(posts);
    const chat = createChat({
      db: pool, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => agent, customers: [() => app],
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

test("the outbox delivers staff replies in order per session, resumes after sent parts, backs off and gives up once", { skip: !dbUrl }, async () => {
  await withSchema(async (pool) => {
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
      db: pool, llm, turn: turnPlugin(), agent: () => memoryAgent(posts), customers: [() => app],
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
    await waitFor(async () => (await pool.query("SELECT d.attempts FROM chat_deliveries d JOIN chat_messages m ON m.id = d.message_id WHERE m.content = 'a1'")).rows[0].attempts >= 1);
    for (let i = 0; i < 3 && !sent.includes("a1@1"); i++) {
      await pool.query("UPDATE chat_deliveries SET next_attempt_at = now() WHERE status = 'pending'");
      await waitFor(async () => (await pool.query("SELECT count(*)::int AS n FROM chat_deliveries WHERE status = 'pending' AND next_attempt_at <= now()")).rows[0].n === 0 || sent.includes("a1@1"));
    }
    await waitFor(() => sent.includes("a2@0"));
    // a1 resumed after its first part, before a2
    assert.ok(sent.indexOf("a1@1") >= 0 && sent.indexOf("a1@1") < sent.indexOf("a2@0"));

    // a permanent error fails the row and tells the thread once
    failures = { "b2": [Object.assign(new Error("blocked"), { permanent: true })] };
    await chat.agentReply(await threadOf(b), "b2");
    await waitFor(async () => (await pool.query("SELECT d.status FROM chat_deliveries d JOIN chat_messages m ON m.id = d.message_id WHERE m.content = 'b2'")).rows[0].status === "failed");
    await waitFor(() => posts.some((p) => p.text === "Could not deliver."));
    // a row pending for 24 h is given up on its next failure
    failures = { "a3": [new Error("down"), new Error("down")] };
    await chat.agentReply(await threadOf(a), "a3");
    await pool.query("UPDATE chat_deliveries SET created_at = now() - interval '25 hours' FROM chat_messages m WHERE m.id = chat_deliveries.message_id AND m.content = 'a3'");
    await waitFor(async () => (await pool.query("SELECT d.status FROM chat_deliveries d JOIN chat_messages m ON m.id = d.message_id WHERE m.content = 'a3'")).rows[0].status === "failed");
    await chat.stop();
    assert.equal(posts.filter((p) => p.text === "Could not deliver.").length, 2);
    await settle();
    assert.equal(events.filter((e) => e.type === "delivery_failed").length, 2);
    assert.ok(events.some((e) => e.type === "agent_reply_delivered"));
  });
});

test("H1: background work triggered inside session lock exits sessionClient with zero pg concurrent-query warnings", { skip: !dbUrl }, async () => {
  await withSchema(async (pool) => {
    const warnings: string[] = [];
    const onWarning = (w: Error) => { warnings.push(w.message); };
    process.on("warning", onWarning);
    try {
      const posts: { thread: string; text: string }[] = [];
      const delivered: number[] = [];
      let onEventDone!: () => void;
      const eventPromise = new Promise<void>((r) => { onEventDone = r; });
      const app: CustomerChannel = {
        id: "app",
        capabilities: { presence: false, asksContactBeforeHandoff: false },
        deliver: async (_target, message) => { delivered.push(message.id); },
      };
      let chat!: ReturnType<typeof createChat>;
      chat = createChat({
        db: pool, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => memoryAgent(posts), customers: [() => app],
        onEvent: async (event) => {
          if (event.type === "handoff_started") {
            await chat.store.getSession(event.sessionId);
            onEventDone();
          }
        },
      });
      const sessionId = randomUUID();
      await chat.requestHandoff({ channel: "app", sessionId, locale: "en", rateKey: "h1" });
      await eventPromise;
      const thread = (await chat.store.getSession(sessionId))!.handoff_thread!;
      await chat.start();
      for (let i = 0; i < 5; i++) {
        const res = await chat.agentReply(thread, `msg-${i}`, `h1-k-${i}`);
        assert.equal(res.kind, "stored");
      }
      await waitFor(() => delivered.length === 5);
      await chat.stop();
      assert.deepEqual(
        warnings.filter((m) => m.includes("already executing a query")),
        [],
        `must not reuse lock client concurrently: ${warnings.join("; ")}`,
      );
    } finally {
      process.off("warning", onWarning);
    }
  });
});

test("M1: outbox does not head-of-line block another session, guards lease expiry races, and claims only registered channels", { skip: !dbUrl }, async () => {
  await withSchema(async (pool) => {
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
      db: pool, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => agent, customers: [() => app],
    });
    const a = randomUUID();
    const b = randomUUID();
    const other = randomUUID();
    await chat.requestHandoff({ channel: "app", sessionId: a, locale: "en", rateKey: "a" });
    await chat.requestHandoff({ channel: "app", sessionId: b, locale: "en", rateKey: "b" });
    // Unregistered channel "sms" has a pending delivery row: this chat must NOT claim or fail it
    await pool.query("INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread) VALUES ($1, 'sms', 'en', 'human', 'sms-t')", [other]);
    const { rows: [smsMsg] } = await pool.query<{ id: string }>("INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'agent', 'sms-1') RETURNING id::text", [other]);
    await pool.query("INSERT INTO chat_deliveries (session_id, message_id, channel) VALUES ($1, $2, 'sms')", [other, smsMsg.id]);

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
    const { rows: [smsRow] } = await pool.query<{ status: string }>("SELECT status FROM chat_deliveries WHERE message_id = $1", [smsMsg.id]);
    assert.equal(smsRow.status, "pending", "outbox must not claim or fail deliveries of unregistered channels");
    await chat.stop();

    // 4. Lease-expiry race: stale worker A (attempt 1) cannot rewind sent_parts, shorten attempt 2's lease, or overwrite failed->sent
    const worker1InDeliver = Promise.withResolvers<void>();
    const worker1Resume = Promise.withResolvers<void>();
    let worker1OnPart!: (n: number) => Promise<void>;
    let callCount = 0;
    const raceChannel: CustomerChannel = {
      id: "app",
      capabilities: { presence: false, asksContactBeforeHandoff: false },
      deliver: async (_target, _message, progress) => {
        callCount++;
        if (callCount === 1) {
          worker1OnPart = progress.onPart;
          worker1InDeliver.resolve();
          await worker1Resume.promise;
          await worker1OnPart(1);
          throw new Error("stale worker 1 transient fail");
        }
        await progress.onPart(3);
      },
    };
    const raceChat = createChat({
      db: pool, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => agent, customers: [() => raceChannel],
    });
    const r = randomUUID();
    await raceChat.requestHandoff({ channel: "app", sessionId: r, locale: "en", rateKey: "r" });
    await raceChat.start();
    await raceChat.agentReply(await (async () => (await raceChat.store.getSession(r))!.handoff_thread!)(), "race-msg");
    await worker1InDeliver.promise;

    // Expire lease so worker 2 claims attempt 2 and advances sent_parts to 3 (and marks sent)
    await pool.query("UPDATE chat_deliveries SET next_attempt_at = now() - interval '1 second' WHERE session_id = $1", [r]);
    // Pause attempt 2? Even simpler: let attempt 2 complete with sent_parts=3, OR test both sent_parts monotonic + retry lease preservation
    await waitFor(() => callCount === 2);
    await waitFor(async () => (await pool.query<{ status: string }>("SELECT status FROM chat_deliveries WHERE session_id = $1", [r])).rows[0].status === "sent");
    // Now stale worker 1 resumes, calls onPart(1), and throws transient error
    worker1Resume.resolve();
    await raceChat.stop();
    const { rows: [finalRow] } = await pool.query<{ status: string; sent_parts: number }>(
      "SELECT status, sent_parts FROM chat_deliveries WHERE session_id = $1",
      [r],
    );
    assert.equal(finalRow.status, "sent");
    assert.equal(finalRow.sent_parts, 3, "stale worker must not rewind sent_parts");

    // Also verify stale worker 1 failing while attempt 2 is STILL pending does not shorten attempt 2's 5-min lease
    const s1In = Promise.withResolvers<void>();
    const s1Go = Promise.withResolvers<void>();
    const s2In = Promise.withResolvers<void>();
    const s2Go = Promise.withResolvers<void>();
    let n = 0;
    const leaseChannel: CustomerChannel = {
      id: "app",
      capabilities: { presence: false, asksContactBeforeHandoff: false },
      deliver: async (_target, _message, progress) => {
        const mine = ++n;
        if (mine === 1) {
          s1In.resolve();
          await s1Go.promise;
          throw new Error("stale fail");
        }
        await progress.onPart(2);
        s2In.resolve();
        await s2Go.promise;
      },
    };
    const leaseChat = createChat({
      db: pool, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => agent, customers: [() => leaseChannel],
    });
    const r2 = randomUUID();
    await leaseChat.requestHandoff({ channel: "app", sessionId: r2, locale: "en", rateKey: "r2" });
    await leaseChat.start();
    await leaseChat.agentReply((await leaseChat.store.getSession(r2))!.handoff_thread!, "lease-msg");
    await s1In.promise;
    await pool.query("UPDATE chat_deliveries SET next_attempt_at = now() - interval '1 second' WHERE session_id = $1", [r2]);
    await s2In.promise;
    const { rows: [beforeStaleFail] } = await pool.query<{ next_ms: number }>(
      "SELECT (extract(epoch from next_attempt_at - now()) * 1000)::float8 AS next_ms FROM chat_deliveries WHERE session_id = $1",
      [r2],
    );
    assert.ok(beforeStaleFail.next_ms > 60_000, "attempt 2 holds 5-min lease");
    s1Go.resolve();
    await new Promise((res) => setTimeout(res, 100));
    const { rows: [afterStaleFail] } = await pool.query<{ next_ms: number }>(
      "SELECT (extract(epoch from next_attempt_at - now()) * 1000)::float8 AS next_ms FROM chat_deliveries WHERE session_id = $1",
      [r2],
    );
    assert.ok(afterStaleFail.next_ms > 60_000, "stale attempt 1 failure must not shorten attempt 2's active lease");
    s2Go.resolve();
    await leaseChat.stop();
  });
});

test("plugin hooks reach the chat's model client through turn.llm", { skip: !dbUrl }, async () => {
  await withSchema(async (pool) => {
    const seen: unknown[] = [];
    const app: CustomerChannel = {
      id: "app",
      capabilities: { presence: false, asksContactBeforeHandoff: false },
      deliver: async () => {},
    };
    const chat = createChat({
      db: pool, llm,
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
    assert.deepEqual(seen, [llm]);
    assert.equal(seen[0], llm);
  });
});

test("M5: countsTowardDailyLimit receives channel in customerMessage", { skip: !dbUrl }, async () => {
  await withSchema(async (pool) => {
    const seenChannels: unknown[] = [];
    const app: CustomerChannel = {
      id: "app",
      capabilities: { presence: false, asksContactBeforeHandoff: false },
      deliver: async () => {},
    };
    const chat = createChat({
      db: pool, llm,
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

test("createChat with createBasicTurnPlugin and createDefaultHandoffPlugin runs a full AI turn and handoff", { skip: !dbUrl }, async () => {
  await withSchema(async (pool) => {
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
      db: pool,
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
