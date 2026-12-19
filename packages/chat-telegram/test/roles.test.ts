import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import Fastify from "fastify";
import pg from "pg";
import { createChat } from "@n2ns/chat-core";
import type { CustomerChannel, HandoffPlugin, TurnPlugin } from "@n2ns/chat-core/types";
import { telegramAgent } from "../dist/agent.js";
import { telegramAlert } from "../dist/alert.js";
import { createTelegramBot } from "../dist/bot.js";
import { telegramCustomer } from "../dist/customer.js";
import { createTelegramStore } from "../dist/store.js";
import { TELEGRAM_BOT_TEXTS, TELEGRAM_NOTICES } from "../dist/texts.js";
import { telegramWebhook } from "../dist/webhook.js";

const dbUrl = process.env.CHAT_TELEGRAM_TEST_DATABASE_URL;

function turnPlugin(locales: string[], counts: (input: { place?: unknown }) => boolean): TurnPlugin {
  return {
    locales,
    settings: async () => ({ ipDaily: 1, sessionDaily: 1, messageMinute: 50, handoffMinute: 50, idleMinutes: 30 }),
    languageOf: (_text, siteLocale) => siteLocale,
    askedForPlace: () => false,
    formatStored: (content) => content,
    text: { connecting: { zh: "正在为你转接。", en: "Connecting." }, askContact: { zh: "电话？", en: "Phone?" }, withoutHandoffAnnouncement: (t) => t },
    rateLimit: { prefix: `roles-${randomUUID()}:`, timezoneOffsetMs: 0 },
    limitNotice: () => ({ code: "chat_rate_limit", message: "今日次数已用完" }),
    contact: {},
    countsTowardDailyLimit: counts,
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
    languageName: { zh: "中文" }, historyLine: (r: string, c: string) => `${r}: ${c}`, client: () => "Telegram", heading: () => "Support",
    source: { button: "Button", system: "System", customerRequest: "Request" }, replyHint: "Reply", contact: (c: string) => c,
    label: (l: string) => l, noteHasLabel: () => false, history: "History", noHistory: "None", customer: (t: string) => t,
    customerLocation: () => "Location", presence: { left: "Left", back: "Back", notThere: "Offline", idle: (m: number) => `Idle ${m}` },
  },
} as unknown as HandoffPlugin;

test("telegramAgent and telegramCustomer share one webhook, use built-in zh texts, and let the plugin decide whether a location counts", { skip: !dbUrl }, async (t) => {
  const schema = `tg_roles_${Date.now()}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  const sent: { chatId: unknown; text: string }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    sent.push({ chatId: body.chat_id, text: body.text });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1, message_thread_id: 9 } }), { status: 200 });
  });
  const core = (name: string) => readFileSync(new URL(`../../chat-core/migrations/${name}`, import.meta.url), "utf8");
  const own = (name: string) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8");
  await pool.query(core("0001_core.sql") + core("0002_forward_rejected.sql") + core("0003_deliveries.sql") + core("0004_web_streams.sql") + own("0001_telegram.sql") + own("0002_inbound_outbox.sql") + own("0003_drop_agent_delivery_columns.sql"));
  const bot = createTelegramBot({ token: "t", chatId: "-100700" });
  const webhook = telegramWebhook({ bot, secret: "roles-secret" });
  const llm = {
    model: "fake",
    async stream() { return (async function* () { yield { type: "text" as const, text: "AI 回复" }; })(); },
    async json() { return { content: "{}", promptTokens: 0, completionTokens: 0 }; },
  };
  const post = (app: ReturnType<typeof Fastify>, payload: object) => app.inject({
    method: "POST", url: "/telegram/webhook", headers: { "x-telegram-bot-api-secret-token": "roles-secret" }, payload,
  });
  const apps: ReturnType<typeof Fastify>[] = [];
  try {
    // both roles: one route, zh texts, a location that the plugin keeps out of the daily limit (ipDaily is 1)
    const chat = createChat({
      db: pool, llm, turn: turnPlugin(["zh"], (input) => !input.place), handoff: handoffPlugin,
      agent: telegramAgent({ bot, supportChatId: "-100700", webhook, language: "zh" }),
      customers: [telegramCustomer({ bot, webhook, texts: { unsupported: { zh: "只收文字和位置。" } } })],
    });
    const app = Fastify();
    apps.push(app);
    await app.register(chat.fastify);
    await app.ready();
    assert.equal(app.printRoutes().match(/webhook/g)?.length, 1, "the webhook is mounted once");
    assert.equal((await post(app, { update_id: 1, message: { chat: { id: 501, type: "private" }, from: { id: 501, is_bot: false }, text: "/start" } })).statusCode, 200);
    assert.deepEqual(sent.at(-1), { chatId: 501, text: TELEGRAM_BOT_TEXTS.welcome.zh });
    assert.equal((await post(app, { update_id: 2, message: { chat: { id: 501, type: "private" }, from: { id: 501, is_bot: false } } })).statusCode, 200);
    assert.deepEqual(sent.at(-1), { chatId: 501, text: "只收文字和位置。" });
    for (const [id, location] of [[3, true], [4, true], [5, false], [6, false]] as const) {
      await post(app, { update_id: id, message: { chat: { id: 501, type: "private" }, from: { id: 501, is_bot: false }, ...(location ? { location: { latitude: 1, longitude: 2 } } : { text: "你好" }) } });
    }
    // two locations and the first text are answered; the second text hits the daily limit of 1
    assert.deepEqual(sent.slice(-4).map((m) => m.text), ["AI 回复", "AI 回复", "AI 回复", "今日次数已用完"]);
    // the agent role posts zh notices: a non-text message in a topic of a handed-over customer
    assert.equal((await post(app, { update_id: 7, message: { chat: { id: 501, type: "private" }, from: { id: 501, is_bot: false }, text: "/human" } })).statusCode, 200);
    const { rows: [s] } = await pool.query("SELECT handoff_thread FROM chat_sessions WHERE channel = 'telegram'");
    assert.equal((await post(app, { update_id: 8, message: { chat: { id: -100700, type: "supergroup" }, message_thread_id: Number(s.handoff_thread), from: { id: 9, is_bot: false } } })).statusCode, 200);
    assert.equal(sent.at(-1)?.text, TELEGRAM_NOTICES.zh.humanNonText);

    // only the agent role: private updates are acknowledged and ignored
    const agentOnly = createChat({ db: pool, llm, turn: turnPlugin(["zh"], () => true), handoff: handoffPlugin, agent: telegramAgent({ bot, supportChatId: "-100700", webhook: telegramWebhook({ bot, secret: "roles-secret" }) }) });
    const app2 = Fastify();
    apps.push(app2);
    await app2.register(agentOnly.fastify);
    const before = sent.length;
    assert.equal((await post(app2, { update_id: 20, message: { chat: { id: 777, type: "private" }, from: { id: 777, is_bot: false }, text: "/start" } })).statusCode, 200);
    assert.equal(sent.length, before);

    // a site locale without bot texts fails when the chat is created
    assert.throws(() => createChat({ db: pool, llm, turn: turnPlugin(["km"], () => true), customers: [telegramCustomer({ bot, webhook })] }), /locale "km"/);
    // the alert sender posts to its chat
    await telegramAlert({ bot, chatId: "-100999" })("disk almost full");
    assert.deepEqual(sent.at(-1), { chatId: "-100999", text: "disk almost full" });
  } finally {
    for (const app of apps) await app.close();
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end();
  }
});

test("chat.migrate() applies the core and Telegram files once, in order, also when two processes start together", { skip: !dbUrl }, async () => {
  const schema = `tg_migrate_runner_${Date.now()}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pools = [0, 1].map(() => new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` }));
  const bot = createTelegramBot({ token: "t", chatId: "-1" });
  const llm = { model: "none", stream: async () => (async function* () {})(), json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }) };
  const make = (pool: pg.Pool) => {
    const webhook = telegramWebhook({ bot, secret: "s" });
    return createChat({
      db: pool, llm, turn: turnPlugin(["en"], () => true), handoff: handoffPlugin,
      agent: telegramAgent({ bot, supportChatId: "-1", webhook }), customers: [telegramCustomer({ bot, webhook })],
    });
  };
  try {
    const [first, second] = await Promise.all(pools.map((pool) => make(pool).migrate()));
    const all = [
      "@n2ns/chat-core/0001_core.sql", "@n2ns/chat-core/0002_forward_rejected.sql", "@n2ns/chat-core/0003_deliveries.sql",
      "@n2ns/chat-core/0004_web_streams.sql", "@n2ns/chat-telegram/0001_telegram.sql", "@n2ns/chat-telegram/0002_inbound_outbox.sql",
      "@n2ns/chat-telegram/0003_drop_agent_delivery_columns.sql",
    ];
    assert.deepEqual([...first, ...second], all, "each file once, the core's before the Telegram ones");
    assert.deepEqual(await make(pools[0]).migrate(), []);
    const { rows } = await pools[0].query("SELECT package || '/' || name AS file FROM n2n_chat_migrations ORDER BY applied_at, package, name");
    assert.deepEqual(rows.map((r) => r.file), all);
    const { rows: tables } = await pools[0].query("SELECT to_regclass('chat_telegram_inbound') IS NOT NULL AS inbound, to_regclass('chat_web_streams') IS NOT NULL AS streams");
    assert.deepEqual(tables[0], { inbound: true, streams: true });
  } finally {
    for (const pool of pools) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end();
  }
});

test("H6: Telegram /close calls presence.handedBack for web sessions", { skip: !dbUrl }, async (t) => {
  const schema = `tg_h6_${Date.now()}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }));
  const handedBackIds: string[] = [];
  const spyWeb: CustomerChannel = {
    id: "web",
    capabilities: { presence: true, asksContactBeforeHandoff: true },
    deliver: async () => {},
    presence: {
      handedOver: () => {},
      agentReplied: async () => {},
      handedBack: async (id) => { handedBackIds.push(id); },
    },
  };
  const bot = createTelegramBot({ token: "t", chatId: "-100700" });
  const webhook = telegramWebhook({ bot, secret: "h6-secret" });
  const llm = { model: "fake", stream: async () => (async function* () {})(), json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }) };
  const chat = createChat({
    db: pool, llm, turn: turnPlugin(["en"], () => true), handoff: handoffPlugin,
    agent: telegramAgent({ bot, supportChatId: "-100700", webhook }),
    customers: [() => spyWeb],
  });
  await chat.migrate();
  const app = Fastify();
  await app.register(chat.fastify);
  await app.ready();
  try {
    const webId = randomUUID();
    await pool.query(
      "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES ($1, 'web', 'en', 'human', '55', now())",
      [webId],
    );
    const res = await app.inject({
      method: "POST", url: "/telegram/webhook", headers: { "x-telegram-bot-api-secret-token": "h6-secret" },
      payload: { update_id: 6001, message: { chat: { id: -100700, type: "supergroup" }, message_thread_id: 55, from: { id: 9, is_bot: false }, text: "/close" } },
    });
    assert.equal(res.statusCode, 200);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(handedBackIds, [webId], "/close must invoke presence.handedBack(sessionId)");
  } finally {
    await app.close();
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end();
  }
});

test("M3: retryInbound checks attempts so an expired lease cannot clear a newer process's locked_until", { skip: !dbUrl }, async () => {
  const schema = `tg_m3_${Date.now()}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  const core = (name: string) => readFileSync(new URL(`../../chat-core/migrations/${name}`, import.meta.url), "utf8");
  const own = (name: string) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8");
  try {
    await pool.query(core("0001_core.sql") + core("0002_forward_rejected.sql") + core("0003_deliveries.sql") + core("0004_web_streams.sql") + own("0001_telegram.sql") + own("0002_inbound_outbox.sql") + own("0003_drop_agent_delivery_columns.sql"));
    const tgStore = createTelegramStore(pool, { bumpSessionEpoch: () => 1, emit: () => {} });
    await tgStore.storeInbound(7001, { update_id: 7001 });
    const c1 = await tgStore.claimInbound(7001, 5, false);
    assert.equal(c1?.attempts, 1);
    // Lease expires and process B claims attempt 2
    await pool.query("UPDATE chat_telegram_inbound SET locked_until = now() - interval '1 second' WHERE telegram_update_id = 7001");
    const c2 = await tgStore.claimInbound(7001, 5, false);
    assert.equal(c2?.attempts, 2);
    // Stale process A (attempts = 1) calls retryInbound: must NOT clear process B's active locked_until
    await (tgStore.retryInbound as any)(7001, 2, "stale error", 1);
    const { rows: [row] } = await pool.query<{ locked_ms: number | null; last_error: string | null }>(
      "SELECT (extract(epoch from locked_until - now()) * 1000)::float8 AS locked_ms, last_error FROM chat_telegram_inbound WHERE telegram_update_id = 7001",
    );
    assert.ok(row.locked_ms !== null && row.locked_ms > 60_000, "stale attempt 1 must not clear attempt 2's locked_until");
    assert.equal(row.last_error, null, "stale attempt 1 must not overwrite last_error");
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end();
  }
});

test("M4 & M5 & L2: askedForPlace keeps session locale only for Latin place names, countsTowardDailyLimit receives channel, and /human without agent answers cleanly", { skip: !dbUrl }, async (t) => {
  const schema = `tg_m45l2_${Date.now()}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  const sent: { chatId: unknown; text: string }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    sent.push({ chatId: body.chat_id, text: body.text });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
  });
  const errors: unknown[] = [];
  const seenDailyInputs: Array<{ channel?: string; place?: unknown }> = [];
  const seenReplyLanguages: string[] = [];
  const bot = createTelegramBot({ token: "t" });
  const webhook = telegramWebhook({ bot, secret: "m4-secret" });
  const llm = {
    model: "fake",
    stream: async () => (async function* () { yield { type: "text" as const, text: "Where is your address?" }; })(),
    json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }),
  };
  const turn: TurnPlugin = {
    ...turnPlugin(["en", "zh"], () => true),
    settings: async () => ({ ipDaily: 50, sessionDaily: 50, messageMinute: 50, handoffMinute: 50, idleMinutes: 30 }),
    languageOf: (text, siteLocale) => (/[\u4e00-\u9fff]/.test(text) ? "zh" : /[A-Za-z]/.test(text) ? "en" : siteLocale),
    askedForPlace: (reply) => Boolean(reply?.includes("address")),
    countsTowardDailyLimit: (input: any) => {
      seenDailyInputs.push({ channel: input.channel, place: input.place });
      return !input.place;
    },
    finalize: async (tInput, _state, draft) => {
      seenReplyLanguages.push(tInput.language);
      return { text: draft.text, status: "complete", handoff: false };
    },
  };
  const chat = createChat({
    db: pool, llm, turn,
    customers: [telegramCustomer({ bot, webhook })],
    logger: { error: (e) => { errors.push(e); }, warn: () => {} },
  });
  await chat.migrate();
  const app = Fastify();
  await app.register(chat.fastify);
  await app.ready();
  const post = (payload: object) => app.inject({
    method: "POST", url: "/telegram/webhook", headers: { "x-telegram-bot-api-secret-token": "m4-secret" }, payload,
  });
  try {
    // M4a: zh session asked for address replies with Latin-only place name ("Toul Kork") -> keeps zh
    await post({ update_id: 8001, message: { chat: { id: 801, type: "private" }, from: { id: 801, is_bot: false, language_code: "zh" }, text: "多少钱" } });
    await post({ update_id: 8002, message: { chat: { id: 801, type: "private" }, from: { id: 801, is_bot: false }, text: "Toul Kork" } });
    assert.equal(seenReplyLanguages.at(-1), "zh", "Latin-only place answer keeps zh session locale");

    // M4b: en session asked for address replies in Chinese ("中央大街路口") -> switches to zh
    await post({ update_id: 8003, message: { chat: { id: 802, type: "private" }, from: { id: 802, is_bot: false, language_code: "en" }, text: "Price?" } });
    await post({ update_id: 8004, message: { chat: { id: 802, type: "private" }, from: { id: 802, is_bot: false }, text: "中央大街路口" } });
    assert.equal(seenReplyLanguages.at(-1), "zh", "non-Latin reply after place prompt must switch session locale to zh");

    // M5: countsTowardDailyLimit receives channel === "telegram" for both text and location
    await post({ update_id: 8005, message: { chat: { id: 802, type: "private" }, from: { id: 802, is_bot: false }, location: { latitude: 11.55, longitude: 104.92 } } });
    assert.ok(seenDailyInputs.length >= 3);
    assert.ok(seenDailyInputs.every((i) => i.channel === "telegram"), `expected channel='telegram' on all calls, got: ${JSON.stringify(seenDailyInputs)}`);

    // L2: customer-only chat without agent handles /human cleanly without throwing TypeError
    errors.length = 0;
    sent.length = 0;
    const humanRes = await post({ update_id: 8006, message: { chat: { id: 802, type: "private" }, from: { id: 802, is_bot: false }, text: "/human" } });
    assert.equal(humanRes.statusCode, 200);
    assert.deepEqual(errors, [], `must not log TypeError on /human without agent: ${errors.map(String).join("; ")}`);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].text.length > 0);
  } finally {
    await app.close();
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end();
  }
});

test("review-fix 6: handlePrivateCustomer forwards session lock AbortSignal to runAiTurn", { skip: !dbUrl, timeout: 5_000 }, async (t) => {
  const schema = `tg_rf6_${Date.now()}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }));
  let llmSignal: AbortSignal | undefined;
  let turnNum = 0;
  const bot = createTelegramBot({ token: "t" });
  const webhook = telegramWebhook({ bot, secret: "rf6-secret" });
  const llm = {
    model: "fake",
    async stream(_req: unknown, signal: AbortSignal) {
      turnNum++;
      if (turnNum === 2) {
        llmSignal = signal;
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
          setTimeout(resolve, 1_000);
        });
      }
      return (async function* () { yield { type: "text" as const, text: "ok" }; })();
    },
    json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }),
  };
  const chat = createChat({
    db: pool, llm,
    turn: { ...turnPlugin(["en"], () => true), settings: async () => ({ ipDaily: 50, sessionDaily: 50, messageMinute: 50, handoffMinute: 50, idleMinutes: 30 }) },
    customers: [telegramCustomer({ bot, webhook })],
    sessionLockTimeoutMs: 120,
    logger: { error: () => {}, warn: () => {} },
  });
  await chat.migrate();
  const app = Fastify();
  await app.register(chat.fastify);
  await app.ready();
  const post = (payload: object) => app.inject({
    method: "POST", url: "/telegram/webhook", headers: { "x-telegram-bot-api-secret-token": "rf6-secret" }, payload,
  });
  try {
    // First message creates the Telegram session
    await post({ update_id: 9001, message: { chat: { id: 901, type: "private" }, from: { id: 901, is_bot: false }, text: "hi" } });
    // Second message runs inside runSerially with sessionLockTimeoutMs=120 -> llmSignal must abort
    await post({ update_id: 9002, message: { chat: { id: 901, type: "private" }, from: { id: 901, is_bot: false }, text: "hang" } });
    assert.ok(llmSignal?.aborted, "LLM stream signal must abort when session lock times out");
  } finally {
    await app.close();
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end();
  }
});
