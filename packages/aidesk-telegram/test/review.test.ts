import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { webChannel } from "@n2ns/aidesk-web";
import { createChat, type ChatOptions } from "@n2ns/aidesk-core";
import { chatContext } from "@n2ns/aidesk-core/internal";
import type { HandoffPlugin, LlmClient, TurnPlugin } from "@n2ns/aidesk-core/types";
import { telegramAgent } from "../dist/agent.js";
import { createTelegramBot } from "../dist/bot.js";
import { telegramCustomer, type TelegramCustomerOptions } from "../dist/customer.js";
import { TELEGRAM_MIGRATIONS } from "../dist/migrations.js";
import { createTelegramStore } from "../dist/store.js";
import { TELEGRAM_BOT_TEXTS, TELEGRAM_NOTICES } from "../dist/texts.js";
import { telegramWebhook } from "../dist/webhook.js";

const SUPPORT = -100800;
const SECRET = "review-secret";

function turnPlugin(locales: string[]): TurnPlugin {
  return {
    locales,
    settings: async () => ({ ipDaily: 100, sessionDaily: 100, messageMinute: 100, handoffMinute: 100, idleMinutes: 30 }),
    languageOf: (_text, siteLocale) => siteLocale,
    askedForPlace: () => false,
    formatStored: (content) => content,
    text: {
      connecting: Object.fromEntries(locales.map((l) => [l, `Connecting (${l}).`])),
      askContact: Object.fromEntries(locales.map((l) => [l, `Phone (${l})?`])),
      withoutHandoffAnnouncement: (t) => t,
    },
    rateLimit: { prefix: `review-${randomUUID()}:`, timezoneOffsetMs: 0 },
    limitNotice: () => ({ code: "chat_rate_limit", message: "limited" }),
    contact: {},
    beforeModel: async () => ({ state: null }),
    keepsPendingAction: () => false,
    modelRequest: async () => ({ system: "test" }),
    selectCalls: (_state, calls) => calls,
    finalize: async (_turn, _state, draft) => ({ text: draft.text, status: "complete", handoff: false }),
    failureNote: () => "failed",
  };
}

const handoffPlugin = {
  handoffLabel: async () => null,
  staff: {
    languageName: { en: "English" }, historyLine: (r: string, c: string) => `${r}: ${c}`, client: () => "Telegram", heading: () => "Support",
    source: { button: "Button", system: "System", customerRequest: "Request" }, replyHint: "Reply", contact: (c: string) => c,
    label: (l: string) => l, noteHasLabel: () => false, history: "History", noHistory: "None", customer: (t: string) => `Customer: ${t}`,
    customerLocation: () => "Location", presence: { left: "Left", back: "Back", notThere: "Offline", idle: (m: number) => `Idle ${m}` },
  },
} as unknown as HandoffPlugin;

type Sent = { method: string; chatId: unknown; threadId?: unknown; text?: string };

type SetupOptions = {
  locales?: string[];
  agent?: boolean;
  customer?: boolean;
  customerTexts?: TelegramCustomerOptions["texts"];
  // the supportChatId given to telegramAgent (default: the support group's id)
  supportChatId?: string;
  llm?: LlmClient;
  // answers a Bot API call instead of the default success
  respond?: (method: string, body: Record<string, any>, signal?: AbortSignal | null) => Response | undefined | Promise<Response | undefined>;
  chatOptions?: Partial<ChatOptions>;
};

// One SQLite file per test: a chat built from the public roles, mounted on a Fastify app.
async function setup(t: TestContext, options: SetupOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "n2n-aidesk-test-"));
  const databasePath = join(dir, "chat.db");
  const sent: Sent[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const method = String(url).split("/").at(-1)!;
    if (method === "getMe") return Response.json({ ok: true, result: { username: "DeskBot" } });
    const body = JSON.parse(String(init?.body ?? "{}"));
    const custom = await options.respond?.(method, body, init?.signal);
    if (custom) return custom;
    sent.push({ method, chatId: body.chat_id, threadId: body.message_thread_id, text: body.text });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1, message_thread_id: 700 + sent.length } }), { status: 200 });
  });
  const errors: unknown[] = [];
  const warnings: string[] = [];
  const logger = { error: (e: unknown) => { errors.push(e); }, warn: (message: string) => { warnings.push(message); }, info: () => {} };
  const llm: LlmClient = options.llm ?? {
    model: "fake",
    async stream(request) {
      const last = request.messages.at(-1)?.content ?? "";
      return (async function* () { yield { type: "text" as const, text: `AI(${last})` }; })();
    },
    async json() { return { content: "{}", promptTokens: 0, completionTokens: 0 }; },
  };
  const locales = options.locales ?? ["en"];
  const apps: FastifyInstance[] = [];
  // a chat and its app
  const start = async (support = SUPPORT, agent = options.agent !== false) => {
    const bot = createTelegramBot({ token: "t", chatId: String(support) });
    const webhook = telegramWebhook({ bot, secret: SECRET });
    const chat = createChat({
      databasePath, migrations: [TELEGRAM_MIGRATIONS], llm, turn: turnPlugin(locales), logger,
      ...(!agent ? {} : { handoff: handoffPlugin, agent: telegramAgent({ bot, supportChatId: options.supportChatId ?? String(support), webhook }) }),
      customers: options.customer === false ? [] : [telegramCustomer({ bot, webhook, ...(options.customerTexts ? { texts: options.customerTexts } : {}) })],
      ...options.chatOptions,
    });
    const app = Fastify();
    apps.push(app);
    await app.register(chat.fastify);
    await app.ready();
    const post = (payload: object, secret = SECRET) => app.inject({
      method: "POST", url: "/telegram/webhook", headers: { "x-telegram-bot-api-secret-token": secret }, payload,
    });
    return { chat, app, post };
  };
  const first = await start();
  // the test's own connection to the chat's database file (it stays usable after the chat stopped)
  const sqlite = new DatabaseSync(databasePath);
  sqlite.exec("PRAGMA foreign_keys = ON");
  sqlite.exec("PRAGMA busy_timeout = 5000");
  const db = {
    all: <R = Record<string, any>>(query: string, ...params: SQLInputValue[]) => sqlite.prepare(query).all(...params).map((row) => ({ ...row }) as R),
    get: <R = Record<string, any>>(query: string, ...params: SQLInputValue[]) => {
      const row = sqlite.prepare(query).get(...params);
      return row && ({ ...row } as R);
    },
    run: (query: string, ...params: SQLInputValue[]) => sqlite.prepare(query).run(...params),
  };
  t.after(async () => {
    for (const app of apps) await app.close();
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const privateMessage = (updateId: number, chatId: number, message: Record<string, unknown>) => ({
    update_id: updateId, message: { chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false }, ...message },
  });
  const topicMessage = (updateId: number, threadId: number, message: Record<string, unknown>) => ({
    update_id: updateId,
    message: { chat: { id: SUPPORT, type: "supergroup" }, message_thread_id: threadId, from: { id: 9, is_bot: false }, ...message },
  });
  // a session handed to staff in topic threadId
  const humanSession = async (threadId: number, telegramChatId = threadId + 10_000) => {
    const id = randomUUID();
    db.run(
      "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES (?, 'telegram', 'en', 'human', ?, ?)",
      id, `${SUPPORT}:${threadId}`, Date.now(),
    );
    db.run("INSERT INTO chat_telegram_customers (session_id, telegram_chat_id) VALUES (?, ?)", id, telegramChatId);
    return id;
  };
  const modeOf = async (sessionId: string) => db.get<{ mode: string }>("SELECT mode FROM chat_sessions WHERE id = ?", sessionId)!.mode;
  // holds the session's serialized work (as a request of the session in progress would) until release() is called
  const holdSession = (sessionId: string) => {
    const release = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const done = chatContext(first.chat).queue.runSerially(sessionId, async () => {
      held.resolve();
      await release.promise;
    });
    return { held: held.promise, release: async () => { release.resolve(); await done; } };
  };
  return { ...first, start, db, apps, sent, errors, warnings, privateMessage, topicMessage, humanSession, modeOf, holdSession };
}

test("item 1: NUL characters outside message.text are stored and the update is handled", async (t) => {
  const s = await setup(t);
  const res = await s.post(s.privateMessage(1001, 501, {
    from: { id: 501, is_bot: false, first_name: "Bad\u0000Name" },
    text: "hello",
    entities: [{ type: "bold", offset: 0, length: 1, custom: "x\u0000y" }],
  }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(s.sent.filter((m) => m.chatId === 501).map((m) => m.text), ["AI(hello)"]);
  const stored = s.db.get("SELECT status, payload FROM chat_telegram_inbound WHERE telegram_update_id = 1001")!;
  assert.equal(stored.status, "done");
  assert.equal(JSON.parse(stored.payload).message.from.first_name, "Bad\uFFFDName");

  // a photo with a caption containing NUL in a private chat: answered as unsupported
  const photo = await s.post(s.privateMessage(1002, 501, { caption: "cap\u0000tion", photo: [{ file_id: "f" }] }));
  assert.equal(photo.statusCode, 200);
  assert.equal(s.sent.filter((m) => m.chatId === 501).length, 2);

  // the support group: a staff reply by a member whose name has NUL, and a captioned photo
  const sessionId = await s.humanSession(55);
  const reply = await s.post(s.topicMessage(1003, 55, { from: { id: 9, is_bot: false, first_name: "Staff\u0000" }, text: "Staff reply" }));
  assert.equal(reply.statusCode, 200);
  const rows = s.db.all("SELECT content FROM chat_messages WHERE session_id = ? AND role = 'agent'", sessionId);
  assert.deepEqual(rows.map((r) => r.content), ["Staff reply"]);
  const groupPhoto = await s.post(s.topicMessage(1004, 55, { caption: "x\u0000", photo: [{ file_id: "f" }] }));
  assert.equal(groupPhoto.statusCode, 200);
  assert.equal(s.sent.at(-1)?.text, TELEGRAM_NOTICES.en.humanNonText);
});

test("item 2: the first message and a concurrent redelivery of it while it is handled create one session and one AI answer", { timeout: 20_000 }, async (t) => {
  let llmCalls = 0;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const s = await setup(t, {
    llm: {
      model: "fake",
      async stream(request) {
        llmCalls++;
        started.resolve();
        await release.promise;
        const last = request.messages.at(-1)?.content ?? "";
        return (async function* () { yield { type: "text" as const, text: `AI(${last})` }; })();
      },
      async json() { return { content: "{}", promptTokens: 0, completionTokens: 0 }; },
    },
  });
  const update = s.privateMessage(2001, 601, { text: "first" });
  const first = s.post(update);
  await started.promise;
  // a redelivery of the update arrives while the first handling waits for the model
  const retry = s.post(update);
  await new Promise((resolve) => setTimeout(resolve, 200));
  release.resolve();
  assert.equal((await first).statusCode, 200);
  assert.equal((await retry).statusCode, 200);
  const rows = s.db.all("SELECT session_id FROM chat_telegram_customers WHERE telegram_chat_id = 601");
  assert.equal(rows.length, 1);
  assert.equal(llmCalls, 1);
  assert.deepEqual(s.sent.filter((m) => m.chatId === 601).map((m) => m.text), ["AI(first)"]);
});

test("item 3: /close queued behind a reopening reply closes the reopened handoff", async (t) => {
  const s = await setup(t);
  const sessionId = await s.humanSession(56);
  // the first /close waits for the session (busy elsewhere) while the next two updates arrive
  const holder = s.holdSession(sessionId);
  await holder.held;
  const pending = [];
  for (const [id, text] of [[3001, "/close"], [3002, "One more thing"], [3003, "/close"]] as const) {
    pending.push(s.post(s.topicMessage(id, 56, { text })));
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await holder.release();
  const results = await Promise.all(pending);
  assert.deepEqual(results.map((r) => r.statusCode), [200, 200, 200]);
  assert.equal(await s.modeOf(sessionId), "ai", "the second /close closes the handoff the reply reopened");
  const notices = s.sent.filter((m) => m.chatId === String(SUPPORT)).map((m) => m.text);
  assert.deepEqual(notices, [TELEGRAM_NOTICES.en.closed, TELEGRAM_NOTICES.en.reopenedTelegram, TELEGRAM_NOTICES.en.closed]);
});

test("item 3: /close waiting for the session while other work of the session closes and reopens it closes the current handoff", async (t) => {
  const s = await setup(t);
  const sessionId = await s.humanSession(57);
  // other work of the session holds it while it closes and reopens the handoff
  const holder = s.holdSession(sessionId);
  await holder.held;
  const close = s.post(s.topicMessage(3101, 57, { text: "/close" }));
  await new Promise((resolve) => setTimeout(resolve, 200));
  s.db.run("UPDATE chat_sessions SET human_since = human_since + 1000 WHERE id = ?", sessionId);
  await holder.release();
  assert.equal((await close).statusCode, 200);
  assert.equal(await s.modeOf(sessionId), "ai");
  assert.equal(s.sent.at(-1)?.text, TELEGRAM_NOTICES.en.closed);
});

test("item 3: /close of a session already with the AI records nothing, so it does not count as a close", async (t) => {
  const s = await setup(t);
  const sessionId = await s.humanSession(58);
  s.db.run("UPDATE chat_sessions SET mode = 'ai', human_since = NULL WHERE id = ?", sessionId);
  assert.equal((await s.post(s.topicMessage(3201, 58, { text: "/close" }))).statusCode, 200);
  const rows = s.db.all("SELECT 1 FROM chat_telegram_closes WHERE session_id = ?", sessionId);
  assert.equal(rows.length, 0);
  assert.equal(s.sent.length, 0);
});

test("item 4: a private reply refused with 429 is retried after Telegram's retry_after", async (t) => {
  let limited = true;
  const s = await setup(t, {
    respond: (method) => limited && method === "sendMessage"
      ? new Response(JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 40 } }), { status: 429 })
      : undefined,
  });
  assert.equal((await s.post(s.privateMessage(4001, 641, { text: "/start" }))).statusCode, 200);
  const stored = s.db.get<{ next_attempt_at: number; status: string }>(
    "SELECT next_attempt_at, status FROM chat_telegram_inbound WHERE telegram_update_id = 4001",
  )!;
  const row = { wait_s: (stored.next_attempt_at - Date.now()) / 1000, status: stored.status };
  assert.equal(row.status, "pending");
  assert.ok(row.wait_s > 35 && row.wait_s <= 40, `waits retry_after (40 s), got ${row.wait_s}`);
  limited = false;
  const update = s.privateMessage(4001, 641, { text: "/start" });
  assert.equal((await s.post(update)).statusCode, 200);
  assert.equal(s.sent.length, 0, "a redelivery cannot bypass retry_after");
  s.db.run("UPDATE chat_telegram_inbound SET next_attempt_at = ? WHERE telegram_update_id = 4001", Date.now());
  await s.post(update);
  assert.equal(s.sent.length, 1);
});

test("two Fastify instances on one chat share in-flight updates", { timeout: 5000 }, async (t) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const s = await setup(t, {
    respond: async () => {
      if (++calls === 1) {
        started.resolve();
        await release.promise;
      }
      return undefined;
    },
  });
  await s.humanSession(57);
  const other = Fastify();
  s.apps.push(other);
  await other.register(s.chat.fastify);
  await other.ready();
  const payload = s.topicMessage(4002, 57, { photo: [{}] });
  const first = s.post(payload);
  await started.promise;
  try {
    const duplicate = await other.inject({
      method: "POST", url: "/telegram/webhook", headers: { "x-telegram-bot-api-secret-token": SECRET }, payload,
    });
    assert.equal(duplicate.statusCode, 200);
  } finally {
    release.resolve();
    await first;
  }
  assert.equal(s.sent.length, 1, "only one non-text notice");
});

test("item 5a: region locales use the built-in en and zh texts and match Telegram language codes", async (t) => {
  const s = await setup(t, { locales: ["en-US", "zh-CN"] });
  await s.post(s.privateMessage(5001, 651, { from: { id: 651, is_bot: false, language_code: "zh-hans" }, text: "/start" }));
  await s.post(s.privateMessage(5002, 652, { from: { id: 652, is_bot: false, language_code: "zh" }, text: "/start" }));
  await s.post(s.privateMessage(5003, 653, { from: { id: 653, is_bot: false, language_code: "en" }, text: "/start" }));
  await s.post(s.privateMessage(5004, 654, { from: { id: 654, is_bot: false, language_code: "de" }, text: "/start" }));
  assert.deepEqual(s.sent.map((m) => m.text), [
    TELEGRAM_BOT_TEXTS.welcome.zh, TELEGRAM_BOT_TEXTS.welcome.zh, TELEGRAM_BOT_TEXTS.welcome.en, TELEGRAM_BOT_TEXTS.welcome.en,
  ]);
  const rows = s.db.all("SELECT locale FROM chat_sessions ORDER BY locale");
  assert.deepEqual(rows.map((r) => r.locale), ["en-US", "en-US", "zh-CN", "zh-CN"]);
});

test("item 5b: a session whose stored locale the site no longer has answers /start in the site's first language", async (t) => {
  const s = await setup(t);
  const id = randomUUID();
  s.db.run("INSERT INTO chat_sessions (id, channel, locale) VALUES (?, 'telegram', 'fr')", id);
  s.db.run("INSERT INTO chat_telegram_customers (session_id, telegram_chat_id) VALUES (?, 661)", id);
  assert.equal((await s.post(s.privateMessage(5101, 661, { text: "/start" }))).statusCode, 200);
  assert.deepEqual(s.sent.map((m) => m.text), [TELEGRAM_BOT_TEXTS.welcome.en]);
  assert.deepEqual(s.errors, []);
});

test("item 5c: without an agent, /human answers the configurable noHuman text, other locales falling back to the first", async (t) => {
  const km = { welcome: { km: "w" }, unsupported: { km: "u" }, unavailable: { km: "unavailable km" }, humanActive: { km: "h" }, myLocation: { km: "l" } };
  const s = await setup(t, { agent: false, locales: ["en", "km"], customerTexts: { ...km, noHuman: { en: "No staff here." } } });
  await s.post(s.privateMessage(5201, 671, { text: "/human" }));
  await s.post(s.privateMessage(5202, 672, { from: { id: 672, is_bot: false, language_code: "km" }, text: "/human" }));
  assert.deepEqual(s.sent.map((m) => m.text), ["No staff here.", "No staff here."]);
  assert.equal(TELEGRAM_BOT_TEXTS.noHuman.zh, "当前暂未开启人工客服。");
});

test("item 6: service messages in a topic (title change, pin, topic closed or reopened) post no notice", async (t) => {
  const s = await setup(t);
  await s.humanSession(59);
  const service = [
    { forum_topic_edited: { name: "New title" } },
    { pinned_message: { message_id: 3, date: 1, chat: { id: SUPPORT, type: "supergroup" } } },
    { forum_topic_closed: {} },
    { forum_topic_reopened: {} },
  ];
  for (const [i, fields] of service.entries()) {
    assert.equal((await s.post(s.topicMessage(6001 + i, 59, fields))).statusCode, 200);
  }
  assert.deepEqual(s.sent, []);
  // a service message in a private chat is not answered either
  assert.equal((await s.post(s.privateMessage(6010, 691, { pinned_message: { message_id: 1, date: 1, chat: { id: 691, type: "private" } } }))).statusCode, 200);
  assert.deepEqual(s.sent, []);
});

test("item 8: the same chat registered on a new Fastify instance mounts the webhook there too", async (t) => {
  const s = await setup(t);
  // the first instance stays open: closing it stops the chat, and a stopped chat cannot be used again
  const app = Fastify();
  s.apps.push(app);
  await app.register(s.chat.fastify);
  await app.ready();
  assert.equal(app.printRoutes().match(/webhook/g)?.length, 1, "mounted once on the new instance");
  const res = await app.inject({
    method: "POST", url: "/telegram/webhook", headers: { "x-telegram-bot-api-secret-token": SECRET },
    payload: s.privateMessage(8001, 801, { text: "/start" }),
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(s.sent.map((m) => m.text), [TELEGRAM_BOT_TEXTS.welcome.en]);
});

test("item 8: telegramAgent trims supportChatId", async (t) => {
  const s = await setup(t, { customer: false, supportChatId: ` ${SUPPORT} ` });
  const sessionId = await s.humanSession(81);
  const res = await s.post(s.topicMessage(8101, 81, { text: "Reply in a trimmed group" }));
  assert.equal(res.statusCode, 200);
  const rows = s.db.all("SELECT content FROM chat_messages WHERE session_id = ? AND role = 'agent'", sessionId);
  assert.deepEqual(rows.map((r) => r.content), ["Reply in a trimmed group"]);
});

test("item 9: the webhook answers 401 to a missing or wrong secret and stores nothing", async (t) => {
  const s = await setup(t);
  const update = s.privateMessage(9001, 901, { text: "/start" });
  assert.equal((await s.post(update, "wrong-secret")).statusCode, 401);
  const missing = await s.app.inject({ method: "POST", url: "/telegram/webhook", payload: update });
  assert.equal(missing.statusCode, 401);
  const rows = s.db.all("SELECT 1 FROM chat_telegram_inbound");
  assert.equal(rows.length, 0);
  assert.deepEqual(s.sent, []);
});

test("item 9: an anonymous admin's reply is stored with a reminder; other sender_chat posts and bots are ignored", async (t) => {
  const s = await setup(t);
  const sessionId = await s.humanSession(91);
  const anonymous = { from: { id: 1087968824, is_bot: true, username: "GroupAnonymousBot" }, sender_chat: { id: SUPPORT, type: "supergroup" } };
  assert.equal((await s.post(s.topicMessage(9101, 91, { ...anonymous, text: "Anonymous reply" }))).statusCode, 200);
  assert.equal((await s.post(s.topicMessage(9102, 91, { from: { id: 136817688, is_bot: true, username: "Channel_Bot" }, sender_chat: { id: -100123, type: "channel" }, text: "From a channel" }))).statusCode, 200);
  assert.equal((await s.post(s.topicMessage(9103, 91, { from: { id: 77, is_bot: true, username: "other_bot" }, text: "From a bot" }))).statusCode, 200);
  const rows = s.db.all("SELECT content FROM chat_messages WHERE session_id = ? AND role = 'agent'", sessionId);
  assert.deepEqual(rows.map((r) => r.content), ["Anonymous reply"]);
  assert.deepEqual(s.sent.filter((m) => m.chatId === String(SUPPORT)).map((m) => m.text), [TELEGRAM_NOTICES.en.anonymousAdminReminder]);
});

test("item 9: onReady starts the retry sweep and onClose stops it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  // the first send to each chat fails
  const failed = new Set<unknown>();
  const s = await setup(t, {
    respond: (method, body) => method === "sendMessage" && !failed.has(body.chat_id) && failed.add(body.chat_id)
      ? new Response(JSON.stringify({ ok: false, error_code: 503, description: "Service Unavailable" }), { status: 503 })
      : undefined,
  });
  const pause = () => new Promise((resolve) => setImmediate(resolve)).then(() => new Promise((resolve) => setTimeout(resolve, 200)));
  const status = async (id: number) =>
    s.db.get<{ status: string }>("SELECT status FROM chat_telegram_inbound WHERE telegram_update_id = ?", id)!.status;
  await s.post(s.privateMessage(9201, 921, { text: "/start" }));
  assert.equal(await status(9201), "pending");
  s.db.run("UPDATE chat_telegram_inbound SET next_attempt_at = ?", Date.now());
  t.mock.timers.tick(5_000);
  await pause();
  assert.equal(await status(9201), "done", "the sweep retried the update while the app is up");
  assert.deepEqual(s.sent.map((m) => m.text), [TELEGRAM_BOT_TEXTS.welcome.en]);

  await s.post(s.privateMessage(9202, 922, { text: "/start" }));
  assert.equal(await status(9202), "pending");
  await s.app.close();
  s.db.run("UPDATE chat_telegram_inbound SET next_attempt_at = ?", Date.now());
  t.mock.timers.tick(15_000);
  await pause();
  assert.equal(await status(9202), "pending", "no sweep after the app closed");
});

test("item 9: a chat with only the customer role ignores support-group messages", async (t) => {
  const s = await setup(t, { agent: false });
  const sessionId = await s.humanSession(95);
  assert.equal((await s.post(s.topicMessage(9501, 95, { text: "Staff reply" }))).statusCode, 200);
  assert.equal((await s.post(s.topicMessage(9502, 95, { text: "/close" }))).statusCode, 200);
  assert.equal((await s.post(s.topicMessage(9503, 95, { photo: [{ file_id: "f" }] }))).statusCode, 200);
  const rows = s.db.all("SELECT 1 FROM chat_messages WHERE session_id = ?", sessionId);
  assert.equal(rows.length, 0);
  assert.equal(await s.modeOf(sessionId), "human");
  assert.deepEqual(s.sent, []);
});

test("a webhook redelivery of an update the retry sweep is handling is skipped, so the update is handled once", { timeout: 20_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let llmCalls = 0;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const s = await setup(t, {
    llm: {
      model: "fake",
      async stream(request) {
        llmCalls++;
        started.resolve();
        await release.promise;
        const last = request.messages.at(-1)?.content ?? "";
        return (async function* () { yield { type: "text" as const, text: `AI(${last})` }; })();
      },
      async json() { return { content: "{}", promptTokens: 0, completionTokens: 0 }; },
    },
  });
  const update = s.privateMessage(9601, 961, { text: "swept" });
  // a stored update whose earlier handling did not finish, due for its retry
  s.db.run(
    "INSERT INTO chat_telegram_inbound (telegram_update_id, payload, attempts, next_attempt_at) VALUES (?, ?, 1, ?)",
    9601, JSON.stringify(update), Date.now() - 1000,
  );
  // the sweep takes the update and waits for the model
  t.mock.timers.tick(5_000);
  await started.promise;
  // Telegram delivers the same update again meanwhile
  const redelivery = s.post(update);
  await new Promise((resolve) => setTimeout(resolve, 200));
  release.resolve();
  assert.equal((await redelivery).statusCode, 200);
  // closing the app waits for the sweep in progress
  await s.app.close();
  assert.equal(llmCalls, 1);
  assert.deepEqual(s.sent.filter((m) => m.chatId === 961).map((m) => m.text), ["AI(swept)"]);
  const sessions = s.db.all("SELECT session_id FROM chat_telegram_customers WHERE telegram_chat_id = 961");
  assert.equal(sessions.length, 1);
  const messages = s.db.all("SELECT role, content FROM chat_messages WHERE session_id = ? ORDER BY id", sessions[0].session_id);
  assert.deepEqual(messages, [{ role: "user", content: "swept" }, { role: "assistant", content: "AI(swept)" }]);
  assert.equal(s.db.get("SELECT status FROM chat_telegram_inbound WHERE telegram_update_id = 9601")!.status, "done");
});

test("after a restart, the retry sweep of the new chat handles the stored updates that were not finished", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  // the first send to chat 971 fails
  let failed = false;
  const s = await setup(t, {
    respond: (method, body) => method === "sendMessage" && body.chat_id === 971 && !failed && (failed = true)
      ? new Response(JSON.stringify({ ok: false, error_code: 503, description: "Service Unavailable" }), { status: 503 })
      : undefined,
  });
  const status = (id: number) => s.db.get<{ status: string }>("SELECT status FROM chat_telegram_inbound WHERE telegram_update_id = ?", id)!.status;
  // an update whose handling failed (it waits for its retry) ...
  assert.equal((await s.post(s.privateMessage(9701, 971, { text: "/start" }))).statusCode, 200);
  // ... and one the stopped process had taken but not finished
  s.db.run(
    "INSERT INTO chat_telegram_inbound (telegram_update_id, payload, attempts) VALUES (?, ?, 1)",
    9702, JSON.stringify(s.privateMessage(9702, 972, { text: "/start" })),
  );
  // the process stops before either is retried
  await s.app.close();
  assert.equal(status(9701), "pending");
  assert.equal(status(9702), "pending");
  assert.equal(s.sent.length, 0);

  // a new process: a new chat on the same database file
  const second = await s.start();
  s.db.run("UPDATE chat_telegram_inbound SET next_attempt_at = ?", Date.now());
  t.mock.timers.tick(5_000);
  // closing the app waits for the sweep in progress
  await second.app.close();
  assert.equal(status(9701), "done");
  assert.equal(status(9702), "done");
  assert.deepEqual(s.sent.filter((m) => m.chatId === 971).map((m) => m.text), [TELEGRAM_BOT_TEXTS.welcome.en]);
  assert.deepEqual(s.sent.filter((m) => m.chatId === 972).map((m) => m.text), [TELEGRAM_BOT_TEXTS.welcome.en]);
});

test("outbox cancellation aborts the active Telegram request and stops further parts", async (t) => {
  const cancel = new AbortController();
  const s = await setup(t, {
    respond: (_method, _body, signal) => {
      cancel.abort();
      signal?.throwIfAborted();
      return undefined;
    },
  });
  const sessionId = await s.humanSession(56);
  const channel = chatContext(s.chat).customers.get("telegram")!;
  await assert.rejects(channel.deliver({ sessionId }, { id: 1, content: "x".repeat(5000) }, {
    sentParts: 0, signal: cancel.signal, onPart: async () => {},
  }), { name: "AbortError" });
  assert.equal(s.sent.length, 0);
});

test("a full batch of in-flight updates does not block a due retry", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pending = 0;
  const s = await setup(t, {
    respond: async (_method, body) => {
      if (body.chat_id !== 999) {
        if (++pending === 20) started.resolve();
        await release.promise;
      }
      return undefined;
    },
  });
  const requests = Array.from({ length: 20 }, (_, i) => s.post(s.privateMessage(100 + i, 500 + i, { text: "/start" })));
  try {
    await started.promise;
    const update = s.privateMessage(200, 999, { text: "/start" });
    s.db.run(
      "INSERT INTO chat_telegram_inbound (telegram_update_id, payload, attempts, next_attempt_at) VALUES (?, ?, 1, ?)",
      200, JSON.stringify(update), Date.now(),
    );
    t.mock.timers.tick(5000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(s.db.get("SELECT status FROM chat_telegram_inbound WHERE telegram_update_id = 200")!.status, "done");
  } finally {
    release.resolve();
    await Promise.all(requests);
  }
});

test("a group change isolates both directions even when the new group reuses a topic number", async (t) => {
  const s = await setup(t, {
    respond: method => method === "createForumTopic" ? Response.json({ ok: true, result: { message_thread_id: 57 } }) : undefined,
  });
  await s.post(s.privateMessage(7001, 101, { text: "/human" }));
  const old = s.db.get("SELECT id, mode, handoff_thread FROM chat_sessions")!;
  assert.equal(old.mode, "human");
  await s.app.close();
  const nextGroup = -100900;
  const next = await s.start(nextGroup);
  s.sent.length = 0;
  const agent = chatContext(next.chat).agent!;
  await assert.rejects(agent.post(old.handoff_thread, "Old web customer"), { notDelivered: true });
  await assert.rejects(agent.postLocation(old.handoff_thread, { latitude: 1, longitude: 2 }), { notDelivered: true });
  await assert.rejects(agent.renameThread(old.handoff_thread, "Old customer"), { notDelivered: true });
  const reply = (id: number) => s.topicMessage(id, 57, { chat: { id: nextGroup, type: "supergroup" }, text: "New staff" });
  await next.post(reply(7002));
  await next.post(s.privateMessage(7003, 101, { text: "Old customer" }));
  assert.deepEqual({
    staffReplies: s.db.all("SELECT id FROM chat_messages WHERE session_id = ? AND role = 'agent'", old.id).length,
    forwards: s.sent.filter(m => m.chatId === String(nextGroup)).length,
  }, { staffReplies: 0, forwards: 0 });

  await next.post(s.privateMessage(7004, 102, { text: "/human" }));
  await next.post(reply(7005));
  const rows = s.db.all("SELECT session_id FROM chat_messages WHERE role = 'agent'");
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].session_id, old.id);
  assert.deepEqual(s.db.get("SELECT id, mode, handoff_thread FROM chat_sessions WHERE id = ?", old.id), { ...old, mode: "ai" });
});

test("a legacy topic number without a group cannot route a reply or customer message", async (t) => {
  const s = await setup(t);
  const id = await s.humanSession(57, 101);
  s.db.run("UPDATE chat_sessions SET handoff_thread = '57' WHERE id = ?", id);
  await s.post(s.topicMessage(8001, 57, { text: "Staff reply" }));
  await s.post(s.privateMessage(8002, 101, { text: "Customer message" }));
  assert.deepEqual(s.db.all("SELECT id FROM chat_messages WHERE session_id = ? AND role = 'agent'", id), []);
  assert.equal(s.sent.filter(m => m.chatId === String(SUPPORT)).length, 0);
});

test("Telegram session creation and closure roll back with a failed site event", async (t) => {
  const { chat, db, humanSession, modeOf } = await setup(t, {
    chatOptions: { siteEvents: { url: "https://site.invalid/events", secret: "test" } },
  });
  const ctx = chatContext(chat);
  const store = createTelegramStore(ctx.db, { emit: ctx.emit, bumpSessionEpoch: ctx.queue.bumpSessionEpoch });
  db.run("CREATE TRIGGER reject_event BEFORE INSERT ON chat_site_events BEGIN SELECT RAISE(ABORT, 'event rejected'); END");
  await assert.rejects(store.ensureTelegramSession(900, "en"), /event rejected/);
  assert.equal(await store.getSessionByTelegramChat(900), undefined);
  const id = await humanSession(902);
  const session = await store.sessionByThread(`${SUPPORT}:902`);
  await assert.rejects(store.closeFromTelegram(session!, 903), /event rejected/);
  assert.equal(await modeOf(id), "human");
  assert.equal(db.get("SELECT 1 FROM chat_telegram_closes"), undefined);
});

test("a bot targeting a different support group cannot send through the agent or webhook", async () => {
  const bot = createTelegramBot({ token: "t", chatId: SUPPORT + 1 });
  const webhook = telegramWebhook({ bot, secret: SECRET });
  assert.throws(() => telegramAgent({ bot, supportChatId: String(SUPPORT), webhook }), /supportChatId/);
  const agentBot = createTelegramBot({ token: "t", chatId: SUPPORT });
  const chat = createChat({
    databasePath: ":memory:", migrations: [TELEGRAM_MIGRATIONS], llm: {} as LlmClient, turn: turnPlugin(["en"]), handoff: handoffPlugin,
    agent: telegramAgent({ bot: agentBot, supportChatId: String(SUPPORT), webhook }),
  });
  const app = Fastify();
  try {
    await assert.rejects(async () => { await app.register(chat.fastify); await app.ready(); }, /supportChatId/);
  } finally {
    await app.close();
  }
});

test("the first Telegram agent start binds numeric topics once and restores replies and close", async (t) => {
  const s = await setup(t, { agent: false });
  const id = await s.humanSession(44, 101);
  s.db.run("UPDATE chat_sessions SET handoff_thread = '44' WHERE id = ?", id);
  await s.app.close();
  const upgraded = await s.start(SUPPORT, true);
  await upgraded.post(s.topicMessage(8101, 44, { text: "Reply" }));
  await upgraded.post(s.topicMessage(8102, 44, { text: "/close" }));
  assert.equal(s.db.get("SELECT content FROM chat_messages WHERE session_id = ? AND role = 'agent'", id)?.content, "Reply");
  assert.equal(await s.modeOf(id), "ai");
  await upgraded.post(s.privateMessage(8103, 101, { text: "/human" }));
  assert.equal(await s.modeOf(id), "human");
  assert.equal(s.db.get("SELECT handoff_thread FROM chat_sessions WHERE id = ?", id)?.handoff_thread, `${SUPPORT}:44`);
  const later = await s.humanSession(45);
  s.db.run("UPDATE chat_sessions SET handoff_thread = '45' WHERE id = ?", later);
  await upgraded.app.close();
  await s.start(SUPPORT, true);
  assert.equal(s.db.get("SELECT handoff_thread FROM chat_sessions WHERE id = ?", later)?.handoff_thread, "45");
  assert.equal(await s.modeOf(later), "ai");
});

test("switching groups hands old sessions back to AI and opens fresh web and private topics", async (t) => {
  const s = await setup(t, { chatOptions: { siteEvents: { url: "https://site.invalid/events", secret: "test" } } });
  const id = await s.humanSession(44, 101);
  const web = randomUUID();
  s.db.run("INSERT INTO chat_sessions(id, channel, locale, mode, handoff_thread) VALUES (?, 'web', 'en', 'ai', 'invalid')", web);
  await s.app.close();
  const group = -100900;
  const next = await s.start(group);
  assert.equal(await s.modeOf(id), "ai");
  assert.equal(s.db.get("SELECT payload ->> 'reason' AS reason FROM chat_site_events WHERE type = 'handoff_closed'")?.reason, "unreachable");
  await next.post(s.privateMessage(8201, 101, { text: "New question" }));
  assert.ok(s.sent.some(m => m.chatId === 101 && m.text === "AI(New question)"));
  await next.post(s.privateMessage(8202, 101, { text: "/human" }));
  assert.equal((await next.chat.requestHandoff({ channel: "web", sessionId: web, locale: "en", rateKey: "test" })).kind, "human");
  for (const session of [id, web]) {
    assert.equal(await s.modeOf(session), "human");
    assert.match(s.db.get("SELECT handoff_thread FROM chat_sessions WHERE id = ?", session)!.handoff_thread, /^-100900:\d+$/);
  }
});

test("an unreachable private forward finishes with unavailable instead of retrying or crossing groups", async (t) => {
  const s = await setup(t);
  const id = await s.humanSession(44, 101);
  s.db.run("INSERT INTO chat_telegram_customer_updates (telegram_update_id, session_id, kind, sent_parts) VALUES (8301, ?, 'forward', 1)", id);
  await s.app.close();
  const next = await s.start(-100900);
  await next.post(s.privateMessage(8302, 101, { text: "/human" }));
  s.sent.length = 0;
  await next.post(s.privateMessage(8301, 101, { text: "Old question" }));
  assert.deepEqual(s.sent.map(m => [m.chatId, m.text]), [[101, TELEGRAM_BOT_TEXTS.unavailable.en]]);
  assert.equal(s.db.get("SELECT status FROM chat_telegram_inbound WHERE telegram_update_id = 8301")?.status, "done");
});

test("unmapped staff replies and close warn without identifiers", async (t) => {
  const s = await setup(t);
  await s.post(s.topicMessage(8401, 44, { text: "Reply" }));
  await s.post(s.topicMessage(8402, 44, { text: "/close" }));
  assert.deepEqual(s.warnings, Array(2).fill("Ignoring a Telegram staff message in an unmapped topic"));
  assert.deepEqual(s.sent, []);
});

test("retired group threads cannot reopen or close sessions through the chat API", async (t) => {
  const s = await setup(t);
  const id = await s.humanSession(44);
  await s.app.close();
  const next = await s.start(-100900);
  const thread = `${SUPPORT}:44`;
  assert.equal((await next.chat.agentReply(thread, "Reply")).kind, "unknown-thread");
  assert.equal((await next.chat.closeHuman(thread)).kind, "unknown-thread");
  assert.equal(await s.modeOf(id), "ai");
});

test("binding a mixed database preserves the existing owner of a topic", async (t) => {
  const s = await setup(t, { agent: false });
  const owner = await s.humanSession(44);
  const duplicate = await s.humanSession(45);
  s.db.run("UPDATE chat_sessions SET handoff_thread = '44' WHERE id = ?", duplicate);
  await s.app.close();
  const next = await s.start(SUPPORT, true);
  assert.equal(await next.chat.store.sessionIdByThread(`${SUPPORT}:44`), owner);
  assert.equal(await s.modeOf(duplicate), "ai");
});

for (const channel of ["web", "telegram"] as const) {
  test(`a deleted topic is replaced with history before the ${channel} message`, async (t) => {
    const s = await setup(t, {
      ...(channel === "web" ? { chatOptions: { customers: [webChannel()] } } : {}),
      respond: (method, body) => method === "sendMessage" && body.message_thread_id === 44
        ? Response.json({ ok: false, error_code: 400, description: "Bad Request: message thread not found" }, { status: 400 })
        : undefined,
    });
    const id = channel === "web" ? randomUUID() : await s.humanSession(44, 101);
    if (channel === "web") {
      s.db.run("INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES (?, 'web', 'en', 'human', ?, ?)",
        id, `${SUPPORT}:44`, Date.now());
    }
    await s.chat.store.addMessage(id, "user", "Earlier");
    const key = randomUUID();
    const send = () => channel === "web"
      ? s.app.inject({ method: "POST", url: "/chat", payload: {
        sessionId: id, clientMessageId: key, locale: "en", messages: [{ role: "user", content: "Help" }],
      } })
      : s.post(s.privateMessage(8501, 101, { text: "Help" }));
    assert.equal((await send()).statusCode, 200);
    assert.equal(await s.modeOf(id), "human");
    const thread = (await s.chat.store.getSession(id))?.handoff_thread;
    assert.equal(thread, `${SUPPORT}:701`);
    assert.deepEqual(s.sent.map(m => [m.method, m.threadId]), [["createForumTopic", undefined], ["sendMessage", 701], ["sendMessage", 701]]);
    assert.match(s.sent[1].text!, /History\nuser: Earlier/);
    assert.doesNotMatch(s.sent[1].text!, /Help/);
    assert.equal(s.sent[2].text, "Customer: Help");
    assert.equal((await send()).statusCode, 200);
    assert.equal(s.sent.length, 3);
  });
}

test("a deleted topic during a location caption resends the point on the new topic", async (t) => {
  const s = await setup(t, {
    respond: (method, body) => method === "sendMessage" && body.message_thread_id === 44
      ? Response.json({ ok: false, error_code: 400, description: "Bad Request: message thread not found" }, { status: 400 })
      : undefined,
  });
  await s.humanSession(44, 101);
  await s.post(s.privateMessage(8502, 101, { location: { latitude: 1, longitude: 2 } }));
  assert.deepEqual(s.sent.map(m => [m.method, m.threadId]), [
    ["sendLocation", 44], ["createForumTopic", undefined], ["sendMessage", 702], ["sendLocation", 702], ["sendMessage", 702],
  ]);
  assert.equal(s.sent[4].text, "Location");
});

test("a failed replacement summary is retried before the customer message", async (t) => {
  let fail = true;
  const s = await setup(t, {
    respond: (method, body) => {
      if (method !== "sendMessage") return;
      if (body.message_thread_id === 44) {
        return Response.json({ ok: false, error_code: 400, description: "Bad Request: message thread not found" }, { status: 400 });
      }
      if (fail) return Response.json({ ok: false, error_code: 503 }, { status: 503 });
    },
  });
  const id = await s.humanSession(44, 101);
  const update = s.privateMessage(8503, 101, { text: "Help" });
  await s.post(update);
  assert.deepEqual(s.sent.map(m => m.method), ["createForumTopic"]);
  assert.equal(await s.modeOf(id), "human");
  fail = false;
  s.db.run("UPDATE chat_telegram_inbound SET next_attempt_at = ? WHERE telegram_update_id = 8503", Date.now());
  await s.post(update);
  assert.match(s.sent.at(-2)!.text!, /History/);
  assert.equal(s.sent.at(-1)!.text, "Customer: Help");
  assert.equal(s.db.all("SELECT id FROM chat_messages WHERE session_id = ?", id).length, 1);
});

const missingTopic = () => Response.json(
  { ok: false, error_code: 400, description: "Bad Request: message thread not found" }, { status: 400 },
);
const temporaryFailure = () => Response.json({ ok: false, error_code: 503 }, { status: 503 });

test("a late failed summary cannot strand a second web message on an unmapped topic", async (t) => {
  let failFirst = true;
  const blocked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const s = await setup(t, {
    chatOptions: { customers: [webChannel()], sessionLockTimeoutMs: 100 },
    respond: async (method, body) => {
      if (method !== "sendMessage") return;
      if (body.message_thread_id === 44) return missingTopic();
      if (failFirst && body.message_thread_id === 701 && body.text.includes("History")) {
        failFirst = false;
        blocked.resolve();
        await release.promise;
        return temporaryFailure();
      }
    },
  });
  const id = randomUUID();
  s.db.run("INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES (?, 'web', 'en', 'human', ?, ?)",
    id, `${SUPPORT}:44`, Date.now());
  const send = (content: string) => s.app.inject({ method: "POST", url: "/chat", payload: {
    sessionId: id, clientMessageId: content, locale: "en", messages: [{ role: "user", content }],
  } });
  const first = send("First");
  await blocked.promise;
  try {
    assert.equal((await first).statusCode, 502);
    assert.equal((await send("Second")).statusCode, 502);
    assert.equal(s.sent.some(m => m.threadId === 701), false);
  } finally {
    release.resolve();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal((await send("Second")).statusCode, 200);
  const thread = (await s.chat.store.getSession(id))!.handoff_thread!;
  assert.equal(thread, `${SUPPORT}:701`);
  assert.equal((await s.chat.agentReply(thread, "Reply")).kind, "stored");
});

test("a new handoff replacing a deleted topic resets pending location progress", async (t) => {
  let deleted = false;
  const s = await setup(t, {
    respond: (method, body) => {
      if (method === "sendMessage" && body.message_thread_id === 44) return deleted ? missingTopic() : temporaryFailure();
    },
  });
  const id = await s.humanSession(44, 101);
  const update = s.privateMessage(8504, 101, { location: { latitude: 1, longitude: 2 } });
  await s.post(update);
  await s.post(s.topicMessage(8505, 44, { text: "/close" }));
  deleted = true;
  await s.post(s.privateMessage(8506, 101, { text: "/human" }));
  const thread = (await s.chat.store.getSession(id))!.handoff_thread!;
  s.db.run("UPDATE chat_telegram_inbound SET next_attempt_at = ? WHERE telegram_update_id = 8504", Date.now());
  await s.post(update);
  assert.deepEqual(s.sent.filter(m => `${SUPPORT}:${m.threadId}` === thread).map(m => m.method),
    ["sendMessage", "sendLocation", "sendMessage"]);
});

test("a pending Telegram forward reaches a replacement topic just once", async (t) => {
  const s = await setup(t, {
    respond: (method, body) => {
      if (method === "sendMessage" && body.message_thread_id === 44) {
        return body.text.includes("First") ? temporaryFailure() : missingTopic();
      }
    },
  });
  await s.humanSession(44, 101);
  const first = s.privateMessage(8507, 101, { text: "First" });
  await s.post(first);
  await s.post(s.privateMessage(8508, 101, { text: "Second" }));
  s.db.run("UPDATE chat_telegram_inbound SET next_attempt_at = ? WHERE telegram_update_id = 8507", Date.now());
  await s.post(first);
  assert.equal(s.sent.filter(m => m.text?.includes("First")).length, 1);
});

test("replacement retries keep one bound topic and resume the summary across restarts", async (t) => {
  let failures = 3;
  const s = await setup(t, {
    respond: (method, body) => {
      if (method !== "sendMessage") return;
      if (body.message_thread_id === 44) return missingTopic();
      if (body.text.includes("History") && failures-- > 0) return temporaryFailure();
    },
  });
  const id = await s.humanSession(44, 101);
  const update = s.privateMessage(9101, 101, { text: "Help" });
  await s.post(update);
  const thread = `${SUPPORT}:701`;
  assert.equal(await s.chat.store.sessionIdByThread(thread), id);
  await s.app.close();
  const next = await s.start();
  for (let i = 0; i < 3; i++) {
    s.db.run("UPDATE chat_telegram_inbound SET next_attempt_at = 0 WHERE telegram_update_id = 9101");
    await next.post(update);
  }
  assert.deepEqual(s.sent.map(m => m.method), ["createForumTopic", "sendMessage", "sendMessage"]);
  assert.match(s.sent[1].text!, /History/);
  assert.equal(s.sent[2].text, "Customer: Help");
  assert.equal(await next.chat.store.sessionIdByThread(thread), id);
});

test("a wrapped topic creation rate limit respects Telegram retry_after", async (t) => {
  const s = await setup(t, { respond: (method, body) => {
    if (method === "sendMessage" && body.message_thread_id === 44) return missingTopic();
    if (method === "createForumTopic") return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 60 } }, { status: 429 });
  } });
  const id = await s.humanSession(44, 101);
  const before = Date.now();
  await s.post(s.privateMessage(9102, 101, { text: "Help" }));
  assert.equal(await s.modeOf(id), "human");
  assert.ok(s.db.get("SELECT next_attempt_at FROM chat_telegram_inbound WHERE telegram_update_id = 9102")!.next_attempt_at >= before + 60_000);
});

test("a refused replacement topic returns the private customer to AI with an unavailable notice", async (t) => {
  const s = await setup(t, { respond: (method, body) => {
    if (method === "sendMessage" && body.message_thread_id === 44) return missingTopic();
    if (method === "createForumTopic") return Response.json({ ok: false, error_code: 403 }, { status: 403 });
  } });
  const id = await s.humanSession(44, 101);
  await s.post(s.privateMessage(9103, 101, { text: "Help" }));
  assert.equal(await s.modeOf(id), "ai");
  assert.deepEqual(s.sent.map(m => [m.chatId, m.text]), [[101, TELEGRAM_BOT_TEXTS.unavailable.en]]);
  assert.equal(s.db.get("SELECT status FROM chat_telegram_inbound WHERE telegram_update_id = 9103")?.status, "done");
});

test("an abandoned private forward is included in the next replacement summary", async (t) => {
  let deleted = false;
  const s = await setup(t, { respond: (method, body) => {
    if (method === "sendMessage" && body.message_thread_id === 44) return deleted ? missingTopic() : temporaryFailure();
  } });
  await s.humanSession(44, 101);
  const update = s.privateMessage(9104, 101, { text: "Earlier question" });
  await s.post(update);
  s.db.run("UPDATE chat_telegram_inbound SET created_at = 1, next_attempt_at = 0 WHERE telegram_update_id = 9104");
  await s.post(update);
  assert.equal(s.db.get("SELECT status FROM chat_telegram_customer_updates WHERE telegram_update_id = 9104")?.status, "failed");
  deleted = true;
  await s.post(s.privateMessage(9105, 101, { text: "New question" }));
  assert.match(s.sent.at(-2)!.text!, /Earlier question/);
});

test("binding a replacement records one handoff_thread_changed event before the summary succeeds", async (t) => {
  let fail = true;
  const s = await setup(t, {
    chatOptions: { siteEvents: { url: "https://site.invalid/events", secret: "test" } },
    respond: (method, body) => {
      if (method === "events") return new Response(null, { status: 204 });
      if (method !== "sendMessage") return;
      if (body.message_thread_id === 44) return missingTopic();
      if (fail) return temporaryFailure();
    },
  });
  const id = await s.humanSession(44, 101);
  const update = s.privateMessage(9106, 101, { text: "Hello" });
  await s.post(update);
  const events = () => s.db.all("SELECT payload FROM chat_site_events WHERE type = 'handoff_thread_changed'");
  assert.equal(events().length, 1);
  const event = JSON.parse(events()[0].payload);
  assert.deepEqual([event.sessionId, event.channel, event.thread], [id, "telegram", `${SUPPORT}:701`]);
  fail = false;
  s.db.run("UPDATE chat_telegram_inbound SET next_attempt_at = 0 WHERE telegram_update_id = 9106");
  await s.post(update);
  assert.equal(events().length, 1);
});

test("a multipart replacement summary respects nested retry_after and resumes after the posted part", async (t) => {
  let part = 0;
  const s = await setup(t, { respond: (method, body) => {
    if (method !== "sendMessage") return;
    if (body.message_thread_id === 44) return missingTopic();
    if (++part === 2) return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 60 } }, { status: 429 });
  } });
  const id = await s.humanSession(44, 101);
  for (let i = 0; i < 8; i++) s.db.run(
    "INSERT INTO chat_messages(session_id, role, content, created_at) VALUES (?, 'user', ?, ?)", id, String(i).repeat(800), Date.now(),
  );
  const update = s.privateMessage(9107, 101, { text: "Help" });
  const before = Date.now();
  await s.post(update);
  const next = s.db.get("SELECT next_attempt_at FROM chat_telegram_inbound WHERE telegram_update_id = 9107")!;
  assert.equal(part, 2);
  await s.app.close();
  const restarted = await s.start();
  s.db.run("UPDATE chat_telegram_inbound SET next_attempt_at = 0 WHERE telegram_update_id = 9107");
  await restarted.post(update);
  assert.deepEqual([next.next_attempt_at >= before + 60_000, s.sent.filter(m => m.text?.includes("History")).length], [true, 1]);
  assert.equal(s.sent.at(-1)?.text, "Customer: Help");
});

test("reopening a pending replacement excludes private forwards still scheduled for retry", async (t) => {
  let fail = true;
  const s = await setup(t, { respond: (method, body) => {
    if (method !== "sendMessage") return;
    if (body.message_thread_id === 44) return missingTopic();
    if (fail) return temporaryFailure();
  } });
  await s.humanSession(44, 101);
  const update = s.privateMessage(9108, 101, { text: "FirstHi" });
  await s.post(update);
  fail = false;
  await s.post(s.topicMessage(9109, 701, { text: "/close" }));
  await s.post(s.privateMessage(9110, 101, { text: "/human" }));
  s.db.run("UPDATE chat_telegram_inbound SET next_attempt_at = 0 WHERE telegram_update_id = 9108");
  await s.post(update);
  assert.deepEqual(s.sent.filter(m => m.text?.includes("FirstHi")).map(m => m.text), ["Customer: FirstHi"]);
});
