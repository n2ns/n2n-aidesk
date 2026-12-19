import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { extractCustomerContact } from "@n2ns/chat-core/contact";
import { forwardToAgent, handoff } from "./runtime-fixture.ts";
import { agentReplied, returnIdle, startPresence, stopPresence, streamClosed, streamOpened, watch } from "./runtime-fixture.ts";
import { admitChatRequest } from "./runtime-fixture.ts";
import { chatRateIp } from "@n2ns/chat-core/rate-limit";
import { db, interceptDb, resetTables, useFixture } from "./runtime-fixture.ts";
import { ensureSession, getSession, listMessages, purgeChat } from "./runtime-fixture.ts";
import { runAiTurn } from "./runtime-fixture.ts";
import type { ChatRuntime } from "./runtime-fixture.ts";
import type {
  ChatRedis,
  CoreChatSettings,
  AgentChannel,
  HandoffPlugin,
  LlmClient,
  Place,
  Role,
  TurnPlugin,
} from "@n2ns/chat-core/types";

test("chat core compiled utilities run without database or host app", () => {
  assert.equal(chatRateIp("2001:db8:1234:5678::42"), "2001:db8:1234:5678::/64");
  assert.equal(chatRateIp("203.0.113.10"), "203.0.113.10");
  assert.equal(extractCustomerContact(["Reach me at @alice_support"], null, {}), "@alice_support");
});

test("stopPresence cancels both the idle sweep interval and pending leaving timers", async (t) => {
  let dbQueries = 0;
  let posts = 0;
  resetTables();
  // presence starts watching the human session without an away notice
  db.run("INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES ('session-a', 'web', 'en', 'human', 't-a', ?)", Date.now());
  interceptDb(t, () => { dbQueries++; });
  useFixture({
    redis: { isReady: false, withCommandOptions: () => ({ eval: async () => [0, 0] }) },
    llm: { model: "none", stream: async () => (async function* () {})(), json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }) },
    turn: {
      settings: async () => ({ ipDaily: 20, sessionDaily: 20, messageMinute: 10, handoffMinute: 5, idleMinutes: 30 }),
    } as unknown as TurnPlugin,
    handoff: {
      staff: {
        presence: {
          left: "Customer left.",
          back: "Customer returned.",
          notThere: "Customer offline.",
          idle: (m: number) => `Idle ${m}m.`,
        },
      },
    } as unknown as HandoffPlugin,
    channel: {
      maxTitleLength: 80,
      openThread: async () => "t1",
      renameThread: async () => {},
      post: async () => { posts++; },
      postLocation: async () => {},
    },
  } as ChatRuntime);

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    await startPresence({ error: () => {} });
    watch("session-b");
    await stopPresence();
    const queriesAfterStop = dbQueries;

    t.mock.timers.tick(180_000);
    await Promise.resolve();
    assert.equal(dbQueries, queriesAfterStop);
    assert.equal(posts, 0);
  } finally {
    await stopPresence();
    t.mock.timers.reset();
    resetTables();
  }
});

test("startPresence keeps the existing sweep interval when a later start fails on SELECT", async (t) => {
  let idleUpdates = 0;
  let failSelect = false;
  resetTables();
  interceptDb(t, (sql) => {
    if (sql.includes("SELECT id FROM chat_sessions")) {
      if (failSelect) throw new Error("select failed");
    }
    if (sql.includes("UPDATE chat_sessions SET mode = 'ai'")) {
      idleUpdates++;
    }
  });
  useFixture({
    redis: { isReady: false, withCommandOptions: () => ({ eval: async () => [0, 0] }) },
    llm: { model: "none", stream: async () => (async function* () {})(), json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }) },
    turn: {
      settings: async () => ({ ipDaily: 20, sessionDaily: 20, messageMinute: 10, handoffMinute: 5, idleMinutes: 30 }),
    } as unknown as TurnPlugin,
    handoff: {
      staff: {
        presence: {
          left: "Customer left.",
          back: "Customer returned.",
          notThere: "Customer offline.",
          idle: (m: number) => `Idle ${m}m.`,
        },
      },
    } as unknown as HandoffPlugin,
    channel: {
      maxTitleLength: 80,
      openThread: async () => "t1",
      renameThread: async () => {},
      post: async () => {},
      postLocation: async () => {},
    },
  } as ChatRuntime);

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    await startPresence({ error: () => {} });
    failSelect = true;
    await assert.rejects(() => startPresence({ error: () => {} }), /select failed/);

    const updatesBeforeTick = idleUpdates;
    t.mock.timers.tick(60_000);
    // the sweep runs under its job lock; let it take the lock and run (setImmediate is not faked)
    for (let i = 0; i < 30 && idleUpdates === updatesBeforeTick; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(idleUpdates, updatesBeforeTick + 1);
  } finally {
    await stopPresence();
    t.mock.timers.reset();
  }
});

test("chat core runs standalone against the core schema with a minimal plugin, in-memory channel, and fake LLM", async (t) => {
  resetTables();
  const settings: CoreChatSettings = {
    ipDaily: 20,
    sessionDaily: 20,
    messageMinute: 10,
    handoffMinute: 5,
    idleMinutes: 30,
  };

  let nextThread = 1;
  const opened: Array<{ thread: string; title: string }> = [];
  const renamed: Array<{ thread: string; title: string }> = [];
  const posts: Array<{ thread: string; text: string }> = [];
  const locations: Array<{ thread: string; place: Place }> = [];
  const channel: AgentChannel = {
    maxTitleLength: 80,
    async openThread(title) {
      const thread = `mem-${nextThread++}`;
      opened.push({ thread, title });
      return thread;
    },
    async renameThread(thread, title) {
      renamed.push({ thread, title });
    },
    async post(thread, text) {
      posts.push({ thread, text });
    },
    async postLocation(thread, place) {
      locations.push({ thread, place });
    },
  };

  let redisEvalCalls = 0;
  const fakeRedis: ChatRedis = {
    isReady: true,
    withCommandOptions() {
      return {
        async eval() {
          redisEvalCalls++;
          return [0, 0];
        },
      };
    },
  };

  const fakeLlm: LlmClient = {
    model: "fake-llm",
    async stream(request) {
      const last = request.messages.at(-1)?.content ?? "";
      return (async function* () {
        const reply = last.includes("footbridge")
          ? "Address confirmed: the footbridge connecting the two towers."
          : `Echo(${last})`;
        yield { type: "text", text: reply };
        yield { type: "usage", prompt: 12, completion: 5 };
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };

  const minimalTurn: TurnPlugin = {
    locales: ["fr"],
    async settings() {
      return settings;
    },
    languageOf(_text, siteLocale) {
      return siteLocale;
    },
    askedForPlace() {
      return false;
    },
    formatStored(content) {
      return content;
    },
    text: {
      connecting: { fr: "Connecting you to an adviser." },
      askContact: { fr: "Please leave your phone number." },
      withoutHandoffAnnouncement(text) {
        return text;
      },
    },
    rateLimit: { prefix: "standalone:chat:", timezoneOffsetMs: 0 },
    limitNotice() {
      return { code: "chat_rate_limit", message: "Too many requests" };
    },
    contact: {},
    async beforeModel() {
      return { state: null };
    },
    keepsPendingAction() {
      return false;
    },
    async modelRequest() {
      return { system: "You are a minimal test assistant." };
    },
    selectCalls(_state, calls) {
      return calls;
    },
    async finalize(_turn, _state, draft) {
      return { text: draft.text, status: "complete", handoff: draft.handoff };
    },
    failureNote() {
      return "Assistant error";
    },
  };

  const speaker: Record<Role, string> = { user: "Client", assistant: "AI", agent: "Agent" };
  const minimalHandoff: HandoffPlugin = {
    async handoffLabel(_history, _note, label) {
      return label ?? null;
    },
    staff: {
      languageName: { fr: "French" },
      historyLine: (role, content) => `${speaker[role]}: ${content}`,
      client() {
        return "Web";
      },
      heading() {
        return "Support";
      },
      source: { button: "Manual", system: "Auto", customerRequest: "Direct" },
      replyHint: "Reply in thread.",
      contact: (c) => `Contact: ${c}`,
      label: (l) => `Label: ${l}`,
      noteHasLabel: (note, label) => note.includes(label),
      history: "History:",
      noHistory: "(empty)",
      customer: (text) => `Client: ${text}`,
      customerLocation: (p) => `Location: ${p.latitude},${p.longitude}`,
      presence: {
        left: "Client left.",
        back: "Client is back.",
        notThere: "Client offline.",
        idle: (minutes) => `Returned to AI after ${minutes}m idle.`,
      },
    },
  };

  useFixture({
    redis: fakeRedis,
    llm: fakeLlm,
    turn: minimalTurn,
    handoff: minimalHandoff,
    channel,
  });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const errors: unknown[] = [];
  const warnings: string[] = [];
  const log = { error: (e: unknown) => errors.push(e), warn: (m: string) => warnings.push(m) };

  try {
    // 1. Rate limiter uses injected runtime.redis by default.
    const sessionId = randomUUID();
    const rejected = await admitChatRequest(
      { ip: "203.0.113.10", session: sessionId, action: "message", countDaily: true },
      settings,
      minimalTurn.rateLimit,
      (m) => warnings.push(m),
    );
    assert.equal(rejected, null);
    assert.equal(redisEvalCalls, 1);

    // 2. Arbitrary site locale works against the core schema and runAiTurn persists user + assistant messages.
    const session = (await ensureSession(sessionId, "fr", "203.0.113.10"))!;
    assert.equal(session.locale, "fr");
    assert.equal(session.mode, "ai");

    const turnResult = await runAiTurn({
      session,
      siteLocale: "fr",
      language: "fr",
      messages: [{ role: "user", content: "Good morning" }],
      lastContent: "Good morning",
      stored: "Good morning",
      settings,
      signal: new AbortController().signal,
      log,
    });
    assert.deepEqual(turnResult, { kind: "reply", text: "Echo(Good morning)" });

    const history = await listMessages(sessionId);
    assert.deepEqual(history.map((m) => [m.role, m.content]), [
      ["user", "Good morning"],
      ["assistant", "Echo(Good morning)"],
    ]);

    // 3. Handoff opens an in-memory thread and switches session to human mode.
    const handedOff = await handoff(sessionId, "Needs specialist", undefined, "Acme Tower");
    assert.equal(handedOff, true);
    assert.equal(opened.length, 1);
    const thread = opened[0].thread;
    assert.match(opened[0].title, /Web \u00b7 French \u00b7 Acme Tower/);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].thread, thread);
    assert.match(posts[0].text, /Needs specialist/);
    assert.match(posts[0].text, /Client: Good morning/);
    assert.match(posts[0].text, /AI: Echo\(Good morning\)/);
    assert.equal(posts[0].text.includes("\uff1a"), false);

    // 3b. Core trusts final.handoff === false and never re-scans final.text into a false handoff.
    const noHandoffSessionId = randomUUID();
    const noHandoffSession = (await ensureSession(noHandoffSessionId, "fr", "203.0.113.11"))!;
    const noHandoffResult = await runAiTurn({
      session: noHandoffSession,
      siteLocale: "fr",
      language: "fr",
      messages: [{ role: "user", content: "Address next to the footbridge" }],
      lastContent: "Address next to the footbridge",
      stored: "Address next to the footbridge",
      settings,
      signal: new AbortController().signal,
      log,
    });
    assert.deepEqual(noHandoffResult, {
      kind: "reply",
      text: "Address confirmed: the footbridge connecting the two towers.",
    });
    const afterNoHandoff = await getSession(noHandoffSessionId);
    assert.equal(afterNoHandoff?.mode, "ai");
    assert.equal(afterNoHandoff?.pending_handoff, null);

    const humanSession = await getSession(sessionId);
    assert.equal(humanSession?.mode, "human");
    assert.equal(humanSession?.handoff_thread, thread);

    // 4. forwardToAgent routes text and location through the in-memory channel.
    await forwardToAgent(thread, { text: "Floor 12" });
    await forwardToAgent(thread, { place: { latitude: 48.8566, longitude: 2.3522 } });
    assert.deepEqual(locations, [{ thread, place: { latitude: 48.8566, longitude: 2.3522 } }]);
    assert.equal(posts[1].text, "Client: Floor 12");
    assert.equal(posts[2].text, "Location: 48.8566,2.3522");

    // 5. Presence notifications (left -> offline -> back -> idle handback) all go to the in-memory channel.
    // handoff() already started the 60s watch timer since no stream is open.
    t.mock.timers.tick(60_000);
    await agentReplied(sessionId);
    assert.deepEqual(posts.slice(3).map((p) => p.text), ["Client left.", "Client offline."]);

    streamOpened(sessionId);
    // Queue a no-op agentReplied on the same session chain to wait deterministically for streamOpened's notice.
    await agentReplied(sessionId);
    assert.equal(posts.at(-1)?.text, "Client is back.");

    // Close the stream and immediately reopen after returnIdle to leave no dangling timers.
    const idleSince = Date.now() - 31 * 60_000;
    db.run("UPDATE chat_sessions SET human_since = ?, last_message_at = ? WHERE id = ?", idleSince, idleSince, sessionId);
    await returnIdle();
    assert.equal(posts.at(-1)?.text, "Returned to AI after 30m idle.");
    assert.equal((await getSession(sessionId))?.mode, "ai");

    streamClosed(sessionId);
    streamOpened(sessionId);

    // 6. purgeChat removes stale (>365d) messages and empty sessions while keeping active sessions intact.
    const staleId = randomUUID();
    const staleAt = Date.now() - 366 * 86_400_000;
    db.run(
      "INSERT INTO chat_sessions (id, channel, locale, created_at, last_message_at, shared_location) VALUES (?, 'web', 'fr', ?, ?, ?)",
      staleId, staleAt, staleAt, JSON.stringify({ timestamp: staleAt }),
    );
    db.run("INSERT INTO chat_messages (session_id, role, content, created_at) VALUES (?, 'user', 'Old message', ?)", staleId, staleAt);
    await purgeChat();
    assert.equal(await getSession(staleId), undefined);
    assert.deepEqual(await listMessages(staleId), []);
    assert.equal((await getSession(sessionId))?.id, sessionId);
    assert.equal((await listMessages(sessionId)).length, 2);

    assert.deepEqual(errors, []);
    assert.deepEqual(warnings, []);
    assert.deepEqual(renamed, []);
  } finally {
    await stopPresence();
    t.mock.timers.reset();
  }
});
