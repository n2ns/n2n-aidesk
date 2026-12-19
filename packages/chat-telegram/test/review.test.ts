import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import pg from "pg";
import { createChat, type ChatOptions } from "@n2ns/chat-core";
import type { HandoffPlugin, LlmClient, TurnPlugin } from "@n2ns/chat-core/types";
import { telegramAgent } from "../dist/agent.js";
import { createTelegramBot } from "../dist/bot.js";
import { telegramCustomer, type TelegramCustomerOptions } from "../dist/customer.js";
import { TELEGRAM_BOT_TEXTS, TELEGRAM_NOTICES } from "../dist/texts.js";
import { telegramWebhook } from "../dist/webhook.js";

const dbUrl = process.env.CHAT_TELEGRAM_TEST_DATABASE_URL;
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
  llm?: LlmClient;
  // answers a Bot API call instead of the default success
  respond?: (method: string, body: Record<string, any>) => Response | undefined | Promise<Response | undefined>;
  chatOptions?: Partial<ChatOptions>;
};

// One schema per test: a chat built from the public roles, mounted on a Fastify app.
async function setup(t: TestContext, options: SetupOptions = {}) {
  const schema = `tg_review_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pools: pg.Pool[] = [];
  const newPool = () => {
    const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
    pools.push(pool);
    return pool;
  };
  const pool = newPool();
  const sent: Sent[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const method = String(url).split("/").at(-1)!;
    const body = JSON.parse(String(init?.body ?? "{}"));
    const custom = await options.respond?.(method, body);
    if (custom) return custom;
    sent.push({ method, chatId: body.chat_id, threadId: body.message_thread_id, text: body.text });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1, message_thread_id: 700 + sent.length } }), { status: 200 });
  });
  const errors: unknown[] = [];
  const logger = { error: (e: unknown) => { errors.push(e); }, warn: () => {}, info: () => {} };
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
  // a chat and its app; call again for a second "process" on the same database
  const start = async (db: pg.Pool = pool, migrate = false) => {
    const bot = createTelegramBot({ token: "t", chatId: String(SUPPORT) });
    const webhook = telegramWebhook({ bot, secret: SECRET });
    const chat = createChat({
      db, llm, turn: turnPlugin(locales), logger,
      ...(options.agent === false ? {} : { handoff: handoffPlugin, agent: telegramAgent({ bot, supportChatId: String(SUPPORT), webhook }) }),
      customers: options.customer === false ? [] : [telegramCustomer({ bot, webhook, ...(options.customerTexts ? { texts: options.customerTexts } : {}) })],
      ...options.chatOptions,
    });
    if (migrate) await chat.migrate();
    const app = Fastify();
    apps.push(app);
    await app.register(chat.fastify);
    await app.ready();
    const post = (payload: object, secret = SECRET) => app.inject({
      method: "POST", url: "/telegram/webhook", headers: { "x-telegram-bot-api-secret-token": secret }, payload,
    });
    return { chat, app, post };
  };
  const first = await start(pool, true);
  t.after(async () => {
    for (const app of apps) await app.close();
    for (const p of pools) await p.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end();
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
    await pool.query(
      "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES ($1, 'telegram', 'en', 'human', $2, now())",
      [id, String(threadId)],
    );
    await pool.query("INSERT INTO chat_telegram_customers (session_id, telegram_chat_id) VALUES ($1, $2)", [id, telegramChatId]);
    return id;
  };
  const modeOf = async (sessionId: string) =>
    (await pool.query<{ mode: string }>("SELECT mode FROM chat_sessions WHERE id = $1", [sessionId])).rows[0].mode;
  return { ...first, start, newPool, pool, apps, sent, errors, privateMessage, topicMessage, humanSession, modeOf };
}

test("item 1: NUL characters outside message.text are stored and the update is handled", { skip: !dbUrl }, async (t) => {
  const s = await setup(t);
  const res = await s.post(s.privateMessage(1001, 501, {
    from: { id: 501, is_bot: false, first_name: "Bad\u0000Name" },
    text: "hello",
    entities: [{ type: "bold", offset: 0, length: 1, custom: "x\u0000y" }],
  }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(s.sent.filter((m) => m.chatId === 501).map((m) => m.text), ["AI(hello)"]);
  const { rows: [stored] } = await s.pool.query("SELECT status, payload FROM chat_telegram_inbound WHERE telegram_update_id = 1001");
  assert.equal(stored.status, "done");
  assert.equal(stored.payload.message.from.first_name, "Bad\uFFFDName");

  // a photo with a caption containing NUL in a private chat: answered as unsupported
  const photo = await s.post(s.privateMessage(1002, 501, { caption: "cap\u0000tion", photo: [{ file_id: "f" }] }));
  assert.equal(photo.statusCode, 200);
  assert.equal(s.sent.filter((m) => m.chatId === 501).length, 2);

  // the support group: a staff reply by a member whose name has NUL, and a captioned photo
  const sessionId = await s.humanSession(55);
  const reply = await s.post(s.topicMessage(1003, 55, { from: { id: 9, is_bot: false, first_name: "Staff\u0000" }, text: "Staff reply" }));
  assert.equal(reply.statusCode, 200);
  const { rows } = await s.pool.query("SELECT content FROM chat_messages WHERE session_id = $1 AND role = 'agent'", [sessionId]);
  assert.deepEqual(rows.map((r) => r.content), ["Staff reply"]);
  const groupPhoto = await s.post(s.topicMessage(1004, 55, { caption: "x\u0000", photo: [{ file_id: "f" }] }));
  assert.equal(groupPhoto.statusCode, 200);
  assert.equal(s.sent.at(-1)?.text, TELEGRAM_NOTICES.en.humanNonText);
});

test("item 2: the first message and a concurrent retry of it in another process create one session and one AI answer", { skip: !dbUrl, timeout: 20_000 }, async (t) => {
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
  const other = await s.start(s.newPool());
  const update = s.privateMessage(2001, 601, { text: "first" });
  const first = s.post(update);
  await started.promise;
  // the first handling's lease runs out while it waits for the model: another process takes the update
  await s.pool.query("UPDATE chat_telegram_inbound SET locked_until = now() - interval '1 second', next_attempt_at = now()");
  const retry = other.post(update);
  await new Promise((resolve) => setTimeout(resolve, 200));
  release.resolve();
  assert.equal((await first).statusCode, 200);
  assert.equal((await retry).statusCode, 200);
  const { rows } = await s.pool.query("SELECT session_id FROM chat_telegram_customers WHERE telegram_chat_id = 601");
  assert.equal(rows.length, 1);
  assert.equal(llmCalls, 1);
  assert.deepEqual(s.sent.filter((m) => m.chatId === 601).map((m) => m.text), ["AI(first)"]);
});

test("item 3: /close queued behind a reopening reply closes the reopened handoff", { skip: !dbUrl }, async (t) => {
  const s = await setup(t);
  const sessionId = await s.humanSession(56);
  // the first /close waits for the session (busy elsewhere) while the next two updates arrive
  const holder = await s.pool.connect();
  await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`n2n-chat:${sessionId}`]);
  const pending = [];
  for (const [id, text] of [[3001, "/close"], [3002, "One more thing"], [3003, "/close"]] as const) {
    pending.push(s.post(s.topicMessage(id, 56, { text })));
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await holder.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`n2n-chat:${sessionId}`]);
  holder.release();
  const results = await Promise.all(pending);
  assert.deepEqual(results.map((r) => r.statusCode), [200, 200, 200]);
  assert.equal(await s.modeOf(sessionId), "ai", "the second /close closes the handoff the reply reopened");
  const notices = s.sent.filter((m) => m.chatId === String(SUPPORT)).map((m) => m.text);
  assert.deepEqual(notices, [TELEGRAM_NOTICES.en.closed, TELEGRAM_NOTICES.en.reopenedTelegram, TELEGRAM_NOTICES.en.closed]);
});

test("item 3: /close waiting for the session while another process closes and reopens it closes the current handoff", { skip: !dbUrl }, async (t) => {
  const s = await setup(t);
  const sessionId = await s.humanSession(57);
  // another process holds the session's lock while it closes and reopens the handoff
  const holder = await s.pool.connect();
  await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`n2n-chat:${sessionId}`]);
  const close = s.post(s.topicMessage(3101, 57, { text: "/close" }));
  await new Promise((resolve) => setTimeout(resolve, 200));
  await holder.query("UPDATE chat_sessions SET human_since = now() + interval '1 second' WHERE id = $1", [sessionId]);
  await holder.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`n2n-chat:${sessionId}`]);
  holder.release();
  assert.equal((await close).statusCode, 200);
  assert.equal(await s.modeOf(sessionId), "ai");
  assert.equal(s.sent.at(-1)?.text, TELEGRAM_NOTICES.en.closed);
});

test("item 3: /close of a session already with the AI records nothing, so it does not count as a close", { skip: !dbUrl }, async (t) => {
  const s = await setup(t);
  const sessionId = await s.humanSession(58);
  await s.pool.query("UPDATE chat_sessions SET mode = 'ai', human_since = NULL WHERE id = $1", [sessionId]);
  assert.equal((await s.post(s.topicMessage(3201, 58, { text: "/close" }))).statusCode, 200);
  const { rows } = await s.pool.query("SELECT 1 FROM chat_telegram_closes WHERE session_id = $1", [sessionId]);
  assert.equal(rows.length, 0);
  assert.equal(s.sent.length, 0);
});

test("item 4: a private reply refused with 429 is retried after Telegram's retry_after", { skip: !dbUrl }, async (t) => {
  let limited = true;
  const s = await setup(t, {
    respond: (method) => limited && method === "sendMessage"
      ? new Response(JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 40 } }), { status: 429 })
      : undefined,
  });
  assert.equal((await s.post(s.privateMessage(4001, 641, { text: "/start" }))).statusCode, 200);
  const { rows: [row] } = await s.pool.query<{ wait_s: number; status: string }>(
    "SELECT extract(epoch from next_attempt_at - now())::float8 AS wait_s, status FROM chat_telegram_inbound WHERE telegram_update_id = 4001",
  );
  assert.equal(row.status, "pending");
  assert.ok(row.wait_s > 35 && row.wait_s <= 40, `waits retry_after (40 s), got ${row.wait_s}`);
  limited = false;
});

test("item 5a: region locales use the built-in en and zh texts and match Telegram language codes", { skip: !dbUrl }, async (t) => {
  const s = await setup(t, { locales: ["en-US", "zh-CN"] });
  await s.post(s.privateMessage(5001, 651, { from: { id: 651, is_bot: false, language_code: "zh-hans" }, text: "/start" }));
  await s.post(s.privateMessage(5002, 652, { from: { id: 652, is_bot: false, language_code: "zh" }, text: "/start" }));
  await s.post(s.privateMessage(5003, 653, { from: { id: 653, is_bot: false, language_code: "en" }, text: "/start" }));
  await s.post(s.privateMessage(5004, 654, { from: { id: 654, is_bot: false, language_code: "de" }, text: "/start" }));
  assert.deepEqual(s.sent.map((m) => m.text), [
    TELEGRAM_BOT_TEXTS.welcome.zh, TELEGRAM_BOT_TEXTS.welcome.zh, TELEGRAM_BOT_TEXTS.welcome.en, TELEGRAM_BOT_TEXTS.welcome.en,
  ]);
  const { rows } = await s.pool.query("SELECT locale FROM chat_sessions ORDER BY locale");
  assert.deepEqual(rows.map((r) => r.locale), ["en-US", "en-US", "zh-CN", "zh-CN"]);
});

test("item 5b: a session whose stored locale the site no longer has answers /start in the site's first language", { skip: !dbUrl }, async (t) => {
  const s = await setup(t);
  const id = randomUUID();
  await s.pool.query("INSERT INTO chat_sessions (id, channel, locale) VALUES ($1, 'telegram', 'fr')", [id]);
  await s.pool.query("INSERT INTO chat_telegram_customers (session_id, telegram_chat_id) VALUES ($1, 661)", [id]);
  assert.equal((await s.post(s.privateMessage(5101, 661, { text: "/start" }))).statusCode, 200);
  assert.deepEqual(s.sent.map((m) => m.text), [TELEGRAM_BOT_TEXTS.welcome.en]);
  assert.deepEqual(s.errors, []);
});

test("item 5c: without an agent, /human answers the configurable noHuman text, other locales falling back to the first", { skip: !dbUrl }, async (t) => {
  const km = { welcome: { km: "w" }, unsupported: { km: "u" }, unavailable: { km: "unavailable km" }, humanActive: { km: "h" }, myLocation: { km: "l" } };
  const s = await setup(t, { agent: false, locales: ["en", "km"], customerTexts: { ...km, noHuman: { en: "No staff here." } } });
  await s.post(s.privateMessage(5201, 671, { text: "/human" }));
  await s.post(s.privateMessage(5202, 672, { from: { id: 672, is_bot: false, language_code: "km" }, text: "/human" }));
  assert.deepEqual(s.sent.map((m) => m.text), ["No staff here.", "No staff here."]);
  assert.equal(TELEGRAM_BOT_TEXTS.noHuman.zh, "当前暂未开启人工客服。");
});

test("item 6: service messages in a topic (title change, pin, topic closed or reopened) post no notice", { skip: !dbUrl }, async (t) => {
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

test("item 8: the same chat registered on a new Fastify instance mounts the webhook there too", { skip: !dbUrl }, async (t) => {
  const s = await setup(t);
  await s.app.close();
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

test("item 8: telegramAgent trims supportChatId", { skip: !dbUrl }, async (t) => {
  const s = await setup(t, { customer: false });
  const bot = createTelegramBot({ token: "t", chatId: String(SUPPORT) });
  const webhook = telegramWebhook({ bot, secret: SECRET });
  const chat = createChat({
    db: s.pool, llm: { model: "none", stream: async () => (async function* () {})(), json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }) },
    turn: turnPlugin(["en"]), handoff: handoffPlugin, agent: telegramAgent({ bot, supportChatId: ` ${SUPPORT} `, webhook }),
  });
  const app = Fastify();
  s.apps.push(app);
  await app.register(chat.fastify);
  await app.ready();
  const sessionId = await s.humanSession(81);
  const res = await app.inject({
    method: "POST", url: "/telegram/webhook", headers: { "x-telegram-bot-api-secret-token": SECRET },
    payload: s.topicMessage(8101, 81, { text: "Reply in a trimmed group" }),
  });
  assert.equal(res.statusCode, 200);
  const { rows } = await s.pool.query("SELECT content FROM chat_messages WHERE session_id = $1 AND role = 'agent'", [sessionId]);
  assert.deepEqual(rows.map((r) => r.content), ["Reply in a trimmed group"]);
});

test("item 9: the webhook answers 401 to a missing or wrong secret and stores nothing", { skip: !dbUrl }, async (t) => {
  const s = await setup(t);
  const update = s.privateMessage(9001, 901, { text: "/start" });
  assert.equal((await s.post(update, "wrong-secret")).statusCode, 401);
  const missing = await s.app.inject({ method: "POST", url: "/telegram/webhook", payload: update });
  assert.equal(missing.statusCode, 401);
  const { rows } = await s.pool.query("SELECT 1 FROM chat_telegram_inbound");
  assert.equal(rows.length, 0);
  assert.deepEqual(s.sent, []);
});

test("item 9: an anonymous admin's reply is stored with a reminder; other sender_chat posts and bots are ignored", { skip: !dbUrl }, async (t) => {
  const s = await setup(t);
  const sessionId = await s.humanSession(91);
  const anonymous = { from: { id: 1087968824, is_bot: true, username: "GroupAnonymousBot" }, sender_chat: { id: SUPPORT, type: "supergroup" } };
  assert.equal((await s.post(s.topicMessage(9101, 91, { ...anonymous, text: "Anonymous reply" }))).statusCode, 200);
  assert.equal((await s.post(s.topicMessage(9102, 91, { from: { id: 136817688, is_bot: true, username: "Channel_Bot" }, sender_chat: { id: -100123, type: "channel" }, text: "From a channel" }))).statusCode, 200);
  assert.equal((await s.post(s.topicMessage(9103, 91, { from: { id: 77, is_bot: true, username: "other_bot" }, text: "From a bot" }))).statusCode, 200);
  const { rows } = await s.pool.query("SELECT content FROM chat_messages WHERE session_id = $1 AND role = 'agent'", [sessionId]);
  assert.deepEqual(rows.map((r) => r.content), ["Anonymous reply"]);
  assert.deepEqual(s.sent.filter((m) => m.chatId === String(SUPPORT)).map((m) => m.text), [TELEGRAM_NOTICES.en.anonymousAdminReminder]);
});

test("item 9: onReady starts the retry sweep and onClose stops it", { skip: !dbUrl }, async (t) => {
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
    (await s.pool.query<{ status: string }>("SELECT status FROM chat_telegram_inbound WHERE telegram_update_id = $1", [id])).rows[0].status;
  await s.post(s.privateMessage(9201, 921, { text: "/start" }));
  assert.equal(await status(9201), "pending");
  await s.pool.query("UPDATE chat_telegram_inbound SET next_attempt_at = now()");
  t.mock.timers.tick(5_000);
  await pause();
  assert.equal(await status(9201), "done", "the sweep retried the update while the app is up");
  assert.deepEqual(s.sent.map((m) => m.text), [TELEGRAM_BOT_TEXTS.welcome.en]);

  await s.post(s.privateMessage(9202, 922, { text: "/start" }));
  assert.equal(await status(9202), "pending");
  await s.app.close();
  await s.pool.query("UPDATE chat_telegram_inbound SET next_attempt_at = now()");
  t.mock.timers.tick(15_000);
  await pause();
  assert.equal(await status(9202), "pending", "no sweep after the app closed");
});

test("item 9: finishInbound and failInbound of an expired lease leave a newer attempt alone", { skip: !dbUrl }, async (t) => {
  const s = await setup(t);
  const { createTelegramStore } = await import("../dist/store.js");
  const store = createTelegramStore(s.pool, { bumpSessionEpoch: () => 1, emit: () => {} });
  await store.storeInbound(9301, { update_id: 9301 });
  assert.equal((await store.claimInbound(9301, 5, false))?.attempts, 1);
  await s.pool.query("UPDATE chat_telegram_inbound SET locked_until = now() - interval '1 second'");
  assert.equal((await store.claimInbound(9301, 5, false))?.attempts, 2);
  await store.finishInbound(9301, 1);
  assert.equal(await store.failInbound(9301, "stale", 1), false);
  const { rows: [row] } = await s.pool.query("SELECT status, last_error, locked_until > now() AS locked FROM chat_telegram_inbound");
  assert.deepEqual(row, { status: "pending", last_error: null, locked: true });
  await store.finishInbound(9301, 2);
  const { rows: [done] } = await s.pool.query("SELECT status FROM chat_telegram_inbound");
  assert.equal(done.status, "done");
});

test("item 9: a chat with only the customer role ignores support-group messages", { skip: !dbUrl }, async (t) => {
  const s = await setup(t, { agent: false });
  const sessionId = await s.humanSession(95);
  assert.equal((await s.post(s.topicMessage(9501, 95, { text: "Staff reply" }))).statusCode, 200);
  assert.equal((await s.post(s.topicMessage(9502, 95, { text: "/close" }))).statusCode, 200);
  assert.equal((await s.post(s.topicMessage(9503, 95, { photo: [{ file_id: "f" }] }))).statusCode, 200);
  const { rows } = await s.pool.query("SELECT 1 FROM chat_messages WHERE session_id = $1", [sessionId]);
  assert.equal(rows.length, 0);
  assert.equal(await s.modeOf(sessionId), "human");
  assert.deepEqual(s.sent, []);
});
