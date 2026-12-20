import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import Fastify from "fastify";
import { createChat } from "@n2ns/aidesk-core";
import { chatContext } from "@n2ns/aidesk-core/internal";
import type { CustomerChannel, HandoffPlugin, TurnPlugin } from "@n2ns/aidesk-core/types";
import { telegramAgent } from "../dist/agent.js";
import { telegramAlert } from "../dist/alert.js";
import { createTelegramBot } from "../dist/bot.js";
import { telegramCustomer } from "../dist/customer.js";
import { TELEGRAM_MIGRATIONS } from "../dist/migrations.js";
import { TELEGRAM_BOT_TEXTS, TELEGRAM_NOTICES } from "../dist/texts.js";
import { telegramWebhook } from "../dist/webhook.js";

// A temporary directory for the SQLite files of one test, removed when the test ends.
function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "n2n-aidesk-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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

test("telegramAgent and telegramCustomer share one webhook, use built-in zh texts, and let the plugin decide whether a location counts", async (t) => {
  const dir = tempDir(t);
  const sent: { chatId: unknown; text: string }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/getMe")) return Response.json({ ok: true, result: { username: "DeskBot" } });
    const body = JSON.parse(String(init?.body ?? "{}"));
    sent.push({ chatId: body.chat_id, text: body.text });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1, message_thread_id: 9 } }), { status: 200 });
  });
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
      databasePath: join(dir, "chat.db"), migrations: [TELEGRAM_MIGRATIONS], llm, turn: turnPlugin(["zh"], (input) => !input.place), handoff: handoffPlugin,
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
    const s = chatContext(chat).db.get<{ handoff_thread: string }>("SELECT handoff_thread FROM chat_sessions WHERE channel = 'telegram'")!;
    assert.equal((await post(app, { update_id: 8, message: { chat: { id: -100700, type: "supergroup" }, message_thread_id: Number(s.handoff_thread.split(":")[1]), from: { id: 9, is_bot: false } } })).statusCode, 200);
    assert.equal(sent.at(-1)?.text, TELEGRAM_NOTICES.zh.humanNonText);

    const command = (update_id: number, text: string) => post(app, {
      update_id, message: { chat: { id: -100700, type: "supergroup" }, message_thread_id: 9, from: { id: 9, is_bot: false }, text },
    });
    await command(901, "/CLOSE");
    assert.equal(chatContext(chat).db.get("SELECT mode FROM chat_sessions")?.mode, "ai");
    await command(902, "/other");
    assert.equal(sent.at(-1)?.text, TELEGRAM_NOTICES.zh.unknownCommand);
    assert.equal(chatContext(chat).db.get("SELECT 1 FROM chat_messages WHERE role = 'agent'"), undefined);

    // only the agent role: private updates are acknowledged and ignored
    const agentOnly = createChat({ databasePath: join(dir, "agent-only.db"), migrations: [TELEGRAM_MIGRATIONS], llm, turn: turnPlugin(["zh"], () => true), handoff: handoffPlugin, agent: telegramAgent({ bot, supportChatId: "-100700", webhook: telegramWebhook({ bot, secret: "roles-secret" }) }) });
    const app2 = Fastify();
    apps.push(app2);
    await app2.register(agentOnly.fastify);
    const before = sent.length;
    assert.equal((await post(app2, { update_id: 20, message: { chat: { id: 777, type: "private" }, from: { id: 777, is_bot: false }, text: "/start" } })).statusCode, 200);
    assert.equal(sent.length, before);

    // a site locale without bot texts fails when the chat is created
    assert.throws(() => createChat({ databasePath: join(dir, "km.db"), migrations: [TELEGRAM_MIGRATIONS], llm, turn: turnPlugin(["km"], () => true), customers: [telegramCustomer({ bot, webhook })] }), /locale "km"/);
    // the alert sender posts to its chat
    await telegramAlert({ bot, chatId: "-100999" })("disk almost full");
    assert.deepEqual(sent.at(-1), { chatId: "-100999", text: "disk almost full" });
  } finally {
    for (const app of apps) await app.close();
  }
});

test("createChat applies the core and Telegram migration files once, in order", async (t) => {
  const dir = tempDir(t);
  // the directory of the database file is created when missing
  const databasePath = join(dir, "data", "chat.db");
  const bot = createTelegramBot({ token: "t", chatId: "-1" });
  const llm = { model: "none", stream: async () => (async function* () {})(), json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }) };
  const make = () => {
    const webhook = telegramWebhook({ bot, secret: "s" });
    return createChat({
      databasePath, migrations: [TELEGRAM_MIGRATIONS], llm, turn: turnPlugin(["en"], () => true), handoff: handoffPlugin,
      agent: telegramAgent({ bot, supportChatId: "-1", webhook }), customers: [telegramCustomer({ bot, webhook })],
    });
  };
  const first = make();
  const db = chatContext(first).db;
  // 0001-0003 of the core, 0004-0005 of Telegram (whose tables reference the core's), then the core's 0006-0011
  assert.equal(db.get<{ user_version: number }>("PRAGMA user_version")!.user_version, 11);
  const tables = () => chatContext(first).db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'chat_%' ORDER BY name").map((r) => r.name);
  assert.deepEqual(tables(), [
    "chat_deliveries", "chat_messages", "chat_sessions", "chat_site_events", "chat_telegram_agent_updates", "chat_telegram_closes", "chat_telegram_customer_updates",
    "chat_telegram_customers", "chat_telegram_inbound", "chat_telegram_rejections", "chat_tool_results",
  ]);
  const id = randomUUID();
  db.run("INSERT INTO chat_sessions (id, channel, locale) VALUES (?, 'telegram', 'en')", id);
  await first.stop();
  // a chat created again on the same file applies nothing (a file applied twice would fail on its existing tables)
  const second = make();
  try {
    const again = chatContext(second).db;
    assert.equal(again.get<{ user_version: number }>("PRAGMA user_version")!.user_version, 11);
    assert.deepEqual({ ...again.get<{ id: string }>("SELECT id FROM chat_sessions")! }, { id });
  } finally {
    await second.stop();
  }
});

test("H6: Telegram /close calls presence.handedBack for web sessions", async (t) => {
  const dir = tempDir(t);
  t.mock.method(globalThis, "fetch", async (url: string) => Response.json({ ok: true, result: String(url).endsWith("/getMe") ? { username: "DeskBot" } : { message_id: 1 } }));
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
    databasePath: join(dir, "chat.db"), migrations: [TELEGRAM_MIGRATIONS], llm, turn: turnPlugin(["en"], () => true), handoff: handoffPlugin,
    agent: telegramAgent({ bot, supportChatId: "-100700", webhook }),
    customers: [() => spyWeb],
  });
  const app = Fastify();
  await app.register(chat.fastify);
  await app.ready();
  try {
    const webId = randomUUID();
    chatContext(chat).db.run(
      "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES (?, 'web', 'en', 'human', '-100700:55', ?)",
      webId, Date.now(),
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
  }
});

test("M4 & M5 & L2: askedForPlace keeps session locale only for Latin place names, countsTowardDailyLimit receives channel, and /human without agent answers cleanly", async (t) => {
  const dir = tempDir(t);
  const sent: { chatId: unknown; text: string }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/getMe")) return Response.json({ ok: true, result: { username: "DeskBot" } });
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
    databasePath: join(dir, "chat.db"), migrations: [TELEGRAM_MIGRATIONS], llm, turn,
    customers: [telegramCustomer({ bot, webhook })],
    logger: { error: (e) => { errors.push(e); }, warn: () => {} },
  });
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
  }
});

test("review-fix 6: handlePrivateCustomer forwards session lock AbortSignal to runAiTurn", { timeout: 5_000 }, async (t) => {
  const dir = tempDir(t);
  t.mock.method(globalThis, "fetch", async (url: string) => Response.json({ ok: true, result: String(url).endsWith("/getMe") ? { username: "DeskBot" } : { message_id: 1 } }));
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
    databasePath: join(dir, "chat.db"), migrations: [TELEGRAM_MIGRATIONS], llm,
    turn: { ...turnPlugin(["en"], () => true), settings: async () => ({ ipDaily: 50, sessionDaily: 50, messageMinute: 50, handoffMinute: 50, idleMinutes: 30 }) },
    customers: [telegramCustomer({ bot, webhook })],
    sessionLockTimeoutMs: 120,
    logger: { error: () => {}, warn: () => {} },
  });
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
  }
});

test("the shared webhook caches getMe at startup and ignores commands for other bots in both roles", async (t) => {
  let lookups = 0;
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/getMe")) {
      lookups++;
      return Response.json({ ok: true, result: { username: "DeskBot" } });
    }
    sent.push(JSON.parse(String(init?.body)).text);
    return Response.json({ ok: true, result: { message_id: 1, message_thread_id: 9 } });
  });
  const bot = createTelegramBot({ token: "t", chatId: "-100700" });
  const webhook = telegramWebhook({ bot, secret: "s" });
  const chat = createChat({
    databasePath: ":memory:", migrations: [TELEGRAM_MIGRATIONS],
    llm: { model: "none", stream: async () => (async function* () {})(), json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }) },
    turn: turnPlugin(["zh"], () => true), handoff: handoffPlugin,
    agent: telegramAgent({ bot, supportChatId: "-100700", webhook, language: "zh" }),
    customers: [telegramCustomer({ bot, webhook })],
  });
  const app = Fastify();
  t.after(() => app.close());
  await app.register(chat.fastify);
  await app.ready();
  const startupLookups = lookups;
  let updateId = 0;
  async function command(text: string, staff = false) {
    const result = await app.inject({
      method: "POST", url: "/telegram/webhook", headers: { "x-telegram-bot-api-secret-token": "s" },
      payload: { update_id: ++updateId, message: {
        ...(staff ? { chat: { id: -100700, type: "supergroup" }, message_thread_id: 9 } : { chat: { id: 501, type: "private" } }),
        from: { id: staff ? 9 : 501, is_bot: false }, text,
      } },
    });
    assert.equal(result.statusCode, 200);
  }
  await command("/start@OtherBot payload");
  await command("/human@OtherBot help");
  assert.deepEqual(sent, []);
  await command("/human@dEsKbOt");
  const db = chatContext(chat).db;
  assert.equal(db.get("SELECT mode FROM chat_sessions")?.mode, "human");
  sent.length = 0;
  await command("/other@OtherBot help", true);
  await command("/close@OtherBot", true);
  assert.equal(db.get("SELECT mode FROM chat_sessions")?.mode, "human");
  assert.deepEqual(sent, []);
  assert.equal(db.get("SELECT 1 FROM chat_messages WHERE role = 'agent'"), undefined);
  await command("/other@DeskBot", true);
  assert.deepEqual(sent, [TELEGRAM_NOTICES.zh.unknownCommand]);
  await command("/CLOSE@deskbot", true);
  assert.equal(db.get("SELECT mode FROM chat_sessions")?.mode, "ai");
  assert.equal(startupLookups, 1);
  assert.equal(lookups, 1);
});
