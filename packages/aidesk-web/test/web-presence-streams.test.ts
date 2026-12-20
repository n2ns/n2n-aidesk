import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import Fastify from "fastify";
import { createChat, type Chat } from "@n2ns/aidesk-core";
import { chatContext } from "@n2ns/aidesk-core/internal";
import type { AgentChannel, ChatDatabase, HandoffPlugin, LlmClient, TurnPlugin } from "@n2ns/aidesk-core/types";
import { webChannel } from "../dist/index.js";
import { tempDatabase } from "./temp-db.ts";

// The web channel's presence and stream bookkeeping in one process (moved from the former multi-process tests).

// the test-only internals of a web channel (not exported by the package)
const WEB_INTERNALS = Symbol.for("n2n-aidesk.web-internals");

const SETTINGS = { ipDaily: 100, sessionDaily: 100, messageMinute: 100, handoffMinute: 100, idleMinutes: 30 };

function turnPlugin(): TurnPlugin {
  return {
    locales: ["en"],
    settings: async () => SETTINGS,
    languageOf: (_text, siteLocale) => siteLocale,
    askedForPlace: () => false,
    formatStored: (content) => content,
    text: { connecting: { en: "Connecting." }, askContact: { en: "Phone?" }, withoutHandoffAnnouncement: (t) => t },
    rateLimit: { prefix: `wps-${randomUUID()}:`, timezoneOffsetMs: 0 },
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

const llm: LlmClient = {
  model: "fake",
  stream: async () => (async function* () { yield { type: "text" as const, text: "hi" }; })(),
  json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }),
};

// A Chat with the web channel on a temporary database file of its own; the file is removed when the test ends.
function webChat(t: TestContext, agent: AgentChannel): { chat: Chat; db: ChatDatabase; databasePath: string; presence: any; routes: any } {
  const database = tempDatabase();
  const chat = createChat({
    databasePath: database.path, llm, turn: turnPlugin(), handoff: handoffPlugin, agent: () => agent,
    customers: [webChannel()], logger: { error: () => {}, warn: () => {} },
  });
  t.after(async () => {
    await chat.stop();
    database.remove();
  });
  const internals = (chatContext(chat).customers.get("web") as any)[WEB_INTERNALS];
  return { chat, db: chatContext(chat).db, databasePath: database.path, presence: internals.presence, routes: internals.routes };
}

function memoryAgent(posts: { thread: string; text: string }[], beforePost?: () => Promise<void>): AgentChannel {
  return {
    maxTitleLength: 80,
    openThread: async () => `t-${randomUUID().slice(0, 6)}`,
    renameThread: async () => {},
    post: async (thread, text) => {
      await beforePost?.();
      posts.push({ thread, text });
    },
    postLocation: async () => {},
  };
}

const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;

test("a customer who left is reported once although several sweeps look", async (t) => {
  const posts: { thread: string; text: string }[] = [];
  const { db, presence } = webChat(t, memoryAgent(posts));
  const sessionId = randomUUID();
  db.run(
    "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES (?, 'web', 'en', 'human', 'left-thread', ?)",
    sessionId, minutesAgo(5),
  );
  await Promise.all([presence.sweepAbsent(), presence.sweepAbsent(), presence.sweepAbsent(), presence.sweepAbsent()]);
  await Promise.all([presence.sweepAbsent(), presence.sweepAbsent()]);
  assert.deepEqual(posts.filter((p) => p.thread === "left-thread").map((p) => p.text), ["Customer left."]);
  assert.equal(db.get<{ away_notice: string | null }>("SELECT away_notice FROM chat_sessions WHERE id = ?", sessionId)?.away_notice, "left");
});

test("a delivered staff message without a live event reaches the stream through the periodic re-query", async (t) => {
  const { chat, db, routes } = webChat(t, memoryAgent([]));
  const app = Fastify();
  await app.register(chat.fastify);
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  t.after(() => app.close());
  const sessionId = randomUUID();
  db.run(
    "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since, away_notice) VALUES (?, 'web', 'en', 'human', 'lost-thread', ?, 'left')",
    sessionId, Date.now(),
  );
  const controller = new AbortController();
  const stream = await fetch(`${url}/chat/${sessionId}/events`, { signal: controller.signal });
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
  // a message stored and delivered without the live event the stream would read it on
  const messageId = db.run("INSERT INTO chat_messages (session_id, role, content) VALUES (?, 'agent', 'Lost notify')", sessionId).lastInsertRowid;
  db.run("INSERT INTO chat_deliveries (session_id, message_id, channel, status) VALUES (?, ?, 'web', 'sent')", sessionId, messageId);
  await routes.resyncStreams();
  await readUntil("Lost notify");
  controller.abort();
  await reader.cancel().catch(() => {});
});

test("H2: concurrent agentReply on two sessions does not deadlock", { timeout: 5_000 }, async (t) => {
  const posts: { thread: string; text: string }[] = [];
  const { chat, db } = webChat(t, memoryAgent(posts));
  const s1 = randomUUID();
  const s2 = randomUUID();
  db.run(
    `INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since, away_notice)
     VALUES (?, 'web', 'en', 'human', 'th-1', ?, 'left'), (?, 'web', 'en', 'human', 'th-2', ?, 'left')`,
    s1, minutesAgo(5), s2, minutesAgo(5),
  );
  await chat.start();
  const [r1, r2] = await Promise.all([
    chat.agentReply("th-1", "Hello 1", "k1"),
    chat.agentReply("th-2", "Hello 2", "k2"),
  ]);
  assert.equal(r1.kind, "stored");
  assert.equal(r2.kind, "stored");
  assert.equal(posts.filter((p) => p.text === "Not there.").length, 2);
});

test("the sweep reports a handed-over session without an open window as left once, and an open window keeps a session from being reported", async (t) => {
  const posts: { thread: string; text: string }[] = [];
  const { db, presence } = webChat(t, memoryAgent(posts));
  const absent = randomUUID();
  const watched = randomUUID();
  db.run(
    `INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since)
     VALUES (?, 'web', 'en', 'human', 'absent-thread', ?), (?, 'web', 'en', 'human', 'watched-thread', ?)`,
    absent, minutesAgo(5), watched, minutesAgo(5),
  );
  presence.streamOpened(watched);
  await presence.sweepAbsent();
  await presence.sweepAbsent();
  assert.deepEqual(posts, [{ thread: "absent-thread", text: "Customer left." }]);
  const awayNotice = (id: string) => db.get<{ away_notice: string | null }>("SELECT away_notice FROM chat_sessions WHERE id = ?", id)?.away_notice;
  assert.equal(awayNotice(absent), "left");
  assert.equal(awayNotice(watched), null);
});

test("stop() waits for an in-flight sweepAbsent", { timeout: 10_000 }, async (t) => {
  const posts: { thread: string; text: string }[] = [];
  let postGate: Promise<void> | undefined;
  let onPostEnter: (() => void) | undefined;
  const { chat, db, presence } = webChat(t, memoryAgent(posts, async () => {
    if (postGate) {
      const gate = postGate;
      postGate = undefined;
      onPostEnter?.();
      onPostEnter = undefined;
      await gate;
    }
  }));

  const sWait = randomUUID();
  db.run("INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES (?, 'web', 'en', 'human', 'th-wait', ?)", sWait, minutesAgo(5));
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
});
