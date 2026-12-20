import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import type { CoreChatSettings, HandoffPlugin, LlmClient, TurnPlugin } from "@n2ns/aidesk-core/types";
import { createTelegramBot, DEFAULT_TELEGRAM_TIMEOUT_MS } from "../dist/bot.js";
import { DEFAULT_TELEGRAM_NOTICES, type TelegramBotTexts } from "../dist/settings.js";
import { webhookFor as createTelegramWebhook } from "../dist/webhook-plugin.js";
import {
  agentReplied, chat, chatEvents, ctx, deliverDue, deliverNow, handoff, interceptStatements, purgeTelegramUpdates, resetDatabase, retryStoredUpdates,
  resetTelegramChat, resetWebhookReminders, sessionEpoch, setTelegramChat, sql, stopPresence, streamClosed, streamOpened, subscribe, telegramChannel,
  telegramChat, telegramWebhook, useChatRuntime,
} from "./fixture.ts";
type ChatRuntime = Parameters<typeof useChatRuntime>[0];
type ChatEvent = { type: string; [key: string]: unknown };

const BASE_BOT_TEXTS: TelegramBotTexts = {
  welcome: { en: "Welcome!", fr: "Welcome (fr)!" },
  unsupported: { en: "Text or location only.", fr: "Text or location only (fr)." },
  unavailable: { en: "Temporarily unavailable.", fr: "Temporarily unavailable (fr)." },
  humanActive: { en: "Connected to staff.", fr: "Connected to an adviser (fr)." },
  myLocation: { en: "My location", fr: "My location (fr)" },
};

test("createTelegramBot splits long messages and omits rough location accuracy", async (t) => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url: String(url), body });
    const result = String(url).endsWith("/createForumTopic") ? { message_thread_id: 77 } : { message_id: 1 };
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  });

  const bot = createTelegramBot({ token: "test-token", chatId: "-100123456" });
  assert.equal(await bot.createTopic("A".repeat(150)), 77);
  assert.equal((calls[0].body.name as string).length, 128);

  await bot.sendToTopic(77, `${"x".repeat(3000)}\n${"y".repeat(2000)}`);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].body.text, "x".repeat(3000));
  assert.equal(calls[2].body.text, "y".repeat(2000));

  const partProgress: number[] = [];
  await bot.sendToChat(88, `${"a".repeat(3000)}\n${"b".repeat(3000)}\n${"c".repeat(2000)}`, {
    skipParts: 1,
    onPartSent: (count) => { partProgress.push(count); },
  });
  assert.deepEqual(partProgress, [2, 3]);
  assert.equal(calls.length, 5);
  assert.equal(calls[3].body.text, "b".repeat(3000));
  assert.equal(calls[4].body.text, "c".repeat(2000));

  await assert.rejects(() => bot.sendToChat(88, "hi", { skipParts: -1 }), RangeError);
  await assert.rejects(() => bot.sendToChat(88, "hi", { skipParts: 1.5 }), RangeError);
  await assert.rejects(() => bot.sendToTopic(77, "hi", { skipParts: Number.NaN }), RangeError);

  await bot.sendLocationToTopic(77, 48.8566, 2.3522, 50);
  await bot.sendLocationToTopic(77, 48.8566, 2.3522, 2000);
  assert.equal(calls[5].body.horizontal_accuracy, 50);
  assert.equal("horizontal_accuracy" in calls[6].body, false);
});

test("telegramChannel marks a post as not delivered only when Telegram answered the first call with a 4xx error", async (t) => {
  const answers: Array<() => Response> = [];
  t.mock.method(globalThis, "fetch", async () => {
    const answer = answers.shift();
    if (!answer) throw new TypeError("fetch failed");
    return answer();
  });
  const ok = () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
  const rejected = () => new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request" }), { status: 400 });
  resetTelegramChat();
  useChatRuntime({ turn: { locales: ["en", "fr"] } } as unknown as ChatRuntime);
  setTelegramChat({
    bot: createTelegramBot({ token: "test-token", chatId: "-100123456" }),
    webhookSecret: "secret-delivery",
    supportChatId: "-100123456",
    botTexts: BASE_BOT_TEXTS,
  });
  const notDelivered = (err: unknown) => (err as { notDelivered?: unknown }).notDelivered === true;
  try {
    answers.push(rejected);
    await assert.rejects(telegramChannel.post("-100123456:7", "hi"), (err) => notDelivered(err));
    answers.push(rejected);
    await assert.rejects(telegramChannel.postLocation("-100123456:7", { latitude: 1, longitude: 2 }), (err) => notDelivered(err));
    answers.push(() => new Response("Bad Gateway", { status: 502 }));
    await assert.rejects(telegramChannel.post("-100123456:7", "hi"), (err) => !notDelivered(err));
    answers.push(() => new Response(JSON.stringify({ ok: false, error_code: 500, description: "Internal" }), { status: 500 }));
    await assert.rejects(telegramChannel.post("-100123456:7", "hi"), (err) => !notDelivered(err));
    answers.push(ok, rejected);
    await assert.rejects(telegramChannel.post("-100123456:7", `${"x".repeat(3000)}\n${"y".repeat(2000)}`), (err) => !notDelivered(err));
    await assert.rejects(telegramChannel.post("-100123456:7", "hi"), (err) => !notDelivered(err));
  } finally {
    resetTelegramChat();
  }
});

test("createTelegramBot enforces call timeout and validates timeoutMs", async (t) => {
  assert.equal(DEFAULT_TELEGRAM_TIMEOUT_MS, 10_000);
  assert.throws(() => createTelegramBot({ token: "t", chatId: "-1", timeoutMs: 0 }), RangeError);
  assert.throws(() => createTelegramBot({ token: "t", chatId: "-1", timeoutMs: -5 }), RangeError);
  assert.throws(() => createTelegramBot({ token: "t", chatId: "-1", timeoutMs: 1.5 }), RangeError);
  assert.throws(() => createTelegramBot({ token: "t", chatId: "-1", timeoutMs: 2_147_483_648 }), RangeError);
  assert.throws(() => createTelegramBot({ token: "t", chatId: "-1", timeoutMs: Number.NaN }), RangeError);
  assert.ok(createTelegramBot({ token: "t", chatId: "-1", timeoutMs: 2_147_483_647 }));

  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    return await new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });

  const fastBot = createTelegramBot({ token: "test-token", chatId: "-100123456", timeoutMs: 30 });
  await assert.rejects(() => fastBot.sendToChat(123, "Hello"), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.equal(err.name, "TimeoutError");
    return true;
  });

  const slowBot = createTelegramBot({ token: "test-token", chatId: "-100123456", timeoutMs: 5_000 });
  const caller = new AbortController();
  setTimeout(() => caller.abort(new Error("caller-aborted")), 20);
  await assert.rejects(() => slowBot.call("sendMessage", { chat_id: 1, text: "hi" }, caller.signal), /caller-aborted/);
});

test("setTelegramChat validates bot methods, webhookSecret, supportChatId, and botTexts locale coverage", async () => {
  resetTelegramChat();
  const bot = createTelegramBot({ token: "t", chatId: "-1001" });
  assert.throws(
    () => setTelegramChat({ bot: {} as typeof bot, webhookSecret: "secret", supportChatId: "-1001", botTexts: BASE_BOT_TEXTS }),
    /bot\.call/,
  );
  assert.throws(
    () => setTelegramChat({
      bot: { ...bot, sendToChat: undefined } as unknown as typeof bot,
      webhookSecret: "secret",
      supportChatId: "-1001",
      botTexts: BASE_BOT_TEXTS,
    }),
    /bot\.sendToChat/,
  );
  assert.throws(
    () => setTelegramChat({ bot, webhookSecret: "", supportChatId: "-1001", botTexts: BASE_BOT_TEXTS }),
    /webhookSecret/,
  );
  assert.throws(
    () => setTelegramChat({ bot, webhookSecret: "   ", supportChatId: "-1001", botTexts: BASE_BOT_TEXTS }),
    /webhookSecret/,
  );
  assert.throws(
    () => setTelegramChat({ bot, webhookSecret: "secret", supportChatId: "", botTexts: BASE_BOT_TEXTS }),
    /supportChatId/,
  );
  assert.throws(
    () => setTelegramChat({ bot, webhookSecret: "secret", supportChatId: "  ", botTexts: BASE_BOT_TEXTS }),
    /supportChatId/,
  );
  assert.throws(
    () => setTelegramChat({
      bot,
      webhookSecret: "secret",
      supportChatId: "-1001",
      botTexts: { ...BASE_BOT_TEXTS, welcome: {} },
    }),
    /botTexts\.welcome/,
  );
  assert.throws(
    () => setTelegramChat({
      bot,
      webhookSecret: "secret",
      supportChatId: "-1001",
      botTexts: { ...BASE_BOT_TEXTS, unavailable: { en: "   " } },
    }),
    /botTexts\.unavailable\.en/,
  );

  // When runtime is already registered, setTelegramChat validates botTexts against turn.locales immediately.
  useChatRuntime({
    turn: { locales: ["en", "fr", "es"] },
  } as unknown as ChatRuntime);
  assert.throws(
    () => setTelegramChat({ bot, webhookSecret: "secret", supportChatId: "-1001", botTexts: BASE_BOT_TEXTS }),
    /locale "es"/,
  );

  // When Telegram is configured and registered before core runtime (with a missing locale), app.ready() throws immediately.
  useChatRuntime({
    turn: { locales: ["en", "fr"] },
  } as unknown as ChatRuntime);
  const validConfig = { bot, webhookSecret: "secret-check", supportChatId: "-1001", botTexts: BASE_BOT_TEXTS };
  setTelegramChat(validConfig);
  // Passing the exact same object again is an idempotent no-op.
  setTelegramChat(validConfig);
  // Passing a different object throws without overwriting the registered settings.
  assert.throws(
    () => setTelegramChat({ ...validConfig, webhookSecret: "different-secret" }),
    /already registered/,
  );
  assert.equal(telegramChat().webhookSecret, "secret-check");

  // The webhook checks the bot texts against the chat's locales when it is created.
  useChatRuntime({
    turn: { locales: ["en", "fr", "de"] },
  } as unknown as ChatRuntime);
  try {
    assert.throws(() => createTelegramWebhook(chat, validConfig), /locale "de"/);
  } finally {
    resetTelegramChat();
    useChatRuntime({ turn: { locales: ["en", "fr"] } } as unknown as ChatRuntime);
  }
});

test("webhook acknowledges malformed update payloads with 200, logs a warning, and performs no side effects", async (t) => {
  resetTelegramChat();
  let botCalls = 0;
  let dbCalls = 0;
  const bot = {
    call: async <T,>() => { botCalls++; return {} as T; },
    createTopic: async () => { botCalls++; return 1; },
    editTopic: async () => { botCalls++; },
    sendToTopic: async () => { botCalls++; },
    sendToChat: async () => { botCalls++; },
    sendLocationToTopic: async () => { botCalls++; },
  };
  useChatRuntime({
    turn: { locales: ["en", "fr"] },
    handoff: {},
  } as unknown as ChatRuntime);
  interceptStatements(t, () => { dbCalls++; });
  const transaction = ctx.db.transaction.bind(ctx.db);
  t.mock.method(ctx.db, "transaction", <T,>(fn: () => T) => { dbCalls++; return transaction(fn); });
  setTelegramChat({ bot, webhookSecret: "malformed-secret", supportChatId: "-100999", botTexts: BASE_BOT_TEXTS });

  const warnings: unknown[][] = [];
  const app = Fastify();
  t.mock.method(app.log, "warn", (...args: unknown[]) => {
    warnings.push(args);
  });
  await app.register(telegramWebhook);
  try {
    const malformedPayloads: unknown[] = [
      { message: {} },
      { message: "str" },
      { update_id: "bad", message: { chat: { id: 1, type: "private" }, text: "hi" } },
      { update_id: 1, message: { chat: { id: "not-int", type: "private" }, text: "hi" } },
      { update_id: 2, message: { chat: { id: 1, type: "private" }, text: 123 } },
      { update_id: 3, message: { chat: { id: 1, type: "private" }, location: "bad" } },
      { update_id: 4, message: { chat: { id: 1, type: "private" }, from: "bad" } },
      { update_id: 5, message: { chat: { id: 1, type: "private" }, sender_chat: "bad" } },
      { update_id: 6, message: { chat: { id: -100999, type: "supergroup" }, message_thread_id: "bad" } },
    ];
    for (const payload of malformedPayloads) {
      const res = await app.inject({
        method: "POST",
        url: "/telegram/webhook",
        headers: { "x-telegram-bot-api-secret-token": "malformed-secret" },
        payload: payload as Record<string, unknown>,
      });
      assert.equal(res.statusCode, 200, `expected 200 for malformed payload ${JSON.stringify(payload)}`);
    }
    assert.equal(warnings.length, malformedPayloads.length);

    // A valid non-message update (e.g. callback_query / edited_message) returns 200 quietly without warning.
    const nonMsg = await app.inject({
      method: "POST",
      url: "/telegram/webhook",
      headers: { "x-telegram-bot-api-secret-token": "malformed-secret" },
      payload: { update_id: 99 },
    });
    assert.equal(nonMsg.statusCode, 200);
    assert.equal(warnings.length, malformedPayloads.length);
    assert.equal(botCalls, 0);
    assert.equal(dbCalls, 0);
  } finally {
    await app.close();
    resetTelegramChat();
    useChatRuntime({ turn: { locales: ["en", "fr"] } } as unknown as ChatRuntime);
  }
});

test("setTelegramChat merges custom notices and webhook uses overridden notice text", async () => {
  const sentToChat: Array<{ chatId: number | string; text: string }> = [];
  const sentToTopic: Array<{ threadId: number; text: string }> = [];
  const fakeBot = {
    call: async () => { throw new Error("not used"); },
    createTopic: async () => 42,
    editTopic: async () => {},
    sendToTopic: async (threadId: number, text: string) => { sentToTopic.push({ threadId, text }); },
    sendToChat: async (chatId: number | string, text: string) => { sentToChat.push({ chatId, text }); },
    sendLocationToTopic: async () => {},
  };

  const customBotTexts: TelegramBotTexts = {
    welcome: { en: "Welcome from custom Telegram settings!", fr: "Welcome (fr)!" },
    unsupported: { en: "Text or location only.", fr: "Text or location only (fr)." },
    unavailable: { en: "Temporarily unavailable.", fr: "Temporarily unavailable (fr)." },
    humanActive: { en: "Connected to staff.", fr: "Connected to an adviser (fr)." },
    myLocation: { en: "My location", fr: "My location (fr)" },
  };

  resetTelegramChat();
  setTelegramChat({
    bot: fakeBot,
    webhookSecret: "secret-123",
    supportChatId: "-100999",
    botTexts: customBotTexts,
  });
  assert.deepEqual(telegramChat().notices, DEFAULT_TELEGRAM_NOTICES);
  // noHuman is filled in for every locale (built-in en; fr falls back to the first locale's)
  const noHuman = "Human support is not available in this chat.";
  assert.deepEqual(telegramChat().botTexts, { ...customBotTexts, noHuman: { en: noHuman, fr: noHuman } });
  for (const text of Object.values(DEFAULT_TELEGRAM_NOTICES)) {
    assert.equal(/[^\x20-\x7e]/.test(text), false, `default notice must be plain ASCII English: ${text}`);
  }
  assert.equal(await telegramChannel.openThread("Topic"), "-100999:42");
  await telegramChannel.post("-100999:42", "Hello");
  assert.deepEqual(sentToTopic, [{ threadId: 42, text: "Hello" }]);

  resetWebhookReminders();
  resetTelegramChat();
  setTelegramChat({
    bot: fakeBot,
    webhookSecret: "secret-123",
    supportChatId: "-100999",
    botTexts: customBotTexts,
    notices: { mainAreaReminder: "Custom reminder: reply inside the topic." },
  });
  assert.equal(telegramChat().notices.mainAreaReminder, "Custom reminder: reply inside the topic.");
  assert.equal(telegramChat().notices.closed, DEFAULT_TELEGRAM_NOTICES.closed);
  assert.equal(telegramChat().botTexts!.welcome.en, "Welcome from custom Telegram settings!");
  assert.equal(telegramChat().botTexts!.unsupported.fr, "Text or location only (fr).");

  resetDatabase();
  useChatRuntime({
    turn: {
      locales: ["en", "fr"],
      languageOf: (_t: string, locale: string) => locale,
      settings: async () => ({ ipDaily: 20, sessionDaily: 20, messageMinute: 10, handoffMinute: 5, idleMinutes: 30 }),
    },
    handoff: {},
  } as unknown as ChatRuntime);

  const app = Fastify();
  await app.register(telegramWebhook);
  try {
    const res = await app.inject({
      method: "POST",
      url: "/telegram/webhook",
      headers: { "x-telegram-bot-api-secret-token": "secret-123" },
      payload: {
        update_id: 1001,
        message: {
          chat: { id: -100999, type: "supergroup" },
          from: { id: 55, is_bot: false },
          text: "Anyone there?",
        },
      },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(sentToChat, [{ chatId: "-100999", text: "Custom reminder: reply inside the topic." }]);

    const startRes = await app.inject({
      method: "POST",
      url: "/telegram/webhook",
      headers: { "x-telegram-bot-api-secret-token": "secret-123" },
      payload: {
        update_id: 1002,
        message: {
          chat: { id: 777, type: "private" },
          from: { id: 777, is_bot: false, language_code: "en" },
          text: "/start",
        },
      },
    });
    assert.equal(startRes.statusCode, 200);
    assert.deepEqual(sentToChat[1], { chatId: 777, text: "Welcome from custom Telegram settings!" });

    const unsupportedRes = await app.inject({
      method: "POST",
      url: "/telegram/webhook",
      headers: { "x-telegram-bot-api-secret-token": "secret-123" },
      payload: {
        update_id: 1003,
        message: {
          chat: { id: 777, type: "private" },
          from: { id: 777, is_bot: false, language_code: "en" },
        },
      },
    });
    assert.equal(unsupportedRes.statusCode, 200);
    assert.deepEqual(sentToChat[2], { chatId: 777, text: "Text or location only." });
  } finally {
    await app.close();
    resetTelegramChat();
    useChatRuntime({ turn: { locales: ["en", "fr"] } } as unknown as ChatRuntime);
  }
});

test("a first private /start picks the site language that matches the Telegram language code", async () => {
  resetTelegramChat();
  const sent: { chatId: number | string; text: string }[] = [];
  const bot = { ...createTelegramBot({ token: "t", chatId: "-1" }), sendToChat: async (chatId: number | string, text: string) => { sent.push({ chatId, text }); } };
  const texts = { en: "Hello", fr: "Hi (fr)" };
  setTelegramChat({
    bot, webhookSecret: "secret-fr", supportChatId: "-1",
    botTexts: { welcome: texts, unsupported: texts, unavailable: texts, humanActive: texts, myLocation: texts },
  });
  resetDatabase();
  useChatRuntime({
    turn: {
      locales: ["en", "fr"],
      languageOf: (_t: string, locale: string) => locale,
      settings: async () => ({ ipDaily: 20, sessionDaily: 20, messageMinute: 10, handoffMinute: 5, idleMinutes: 30 }),
    },
    handoff: {},
  } as unknown as ChatRuntime);
  const app = Fastify();
  await app.register(telegramWebhook);
  try {
    const start = (updateId: number, chatId: number, code?: string) => app.inject({
      method: "POST", url: "/telegram/webhook", headers: { "x-telegram-bot-api-secret-token": "secret-fr" },
      payload: { update_id: updateId, message: { chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false, language_code: code }, text: "/start" } },
    });
    await start(2001, 888, "fr-FR");
    await start(2002, 889, "de");
    await start(2003, 890);
    assert.deepEqual(sent.map((m) => m.text), ["Hi (fr)", "Hello", "Hello"]);
  } finally {
    await app.close();
    resetTelegramChat();
    useChatRuntime({ turn: { locales: ["en", "fr"] } } as unknown as ChatRuntime);
  }
});

test("the webhook answers 500 only when the update could not be stored, and 200 when its handling fails", async (t) => {
  resetTelegramChat();
  let failStore = true;
  let failHandling = true;
  const bot = {
    call: async <T,>() => ({}) as T,
    createTopic: async () => 1,
    editTopic: async () => {},
    sendToTopic: async () => {},
    sendToChat: async () => { if (failHandling) throw new Error("network down"); },
    sendLocationToTopic: async () => {},
  };
  resetDatabase();
  useChatRuntime({
    turn: { locales: ["en"] },
  } as unknown as ChatRuntime);
  interceptStatements(t, (query) => {
    if (failStore && query.startsWith("INSERT INTO chat_telegram_inbound")) throw new Error("database down");
  });
  setTelegramChat({ bot, webhookSecret: "store-secret", supportChatId: "-100321", botTexts: { welcome: { en: "Hi" }, unsupported: { en: "U" }, unavailable: { en: "N" }, humanActive: { en: "H" }, myLocation: { en: "L" } } });
  const app = Fastify();
  await app.register(telegramWebhook);
  const post = () => app.inject({
    method: "POST",
    url: "/telegram/webhook",
    headers: { "x-telegram-bot-api-secret-token": "store-secret" },
    payload: { update_id: 77, message: { chat: { id: -100321, type: "supergroup" }, from: { id: 5, is_bot: false }, text: "hello" } },
  });
  try {
    assert.equal((await post()).statusCode, 500, "an update that was not stored makes Telegram redeliver it");
    failStore = false;
    assert.equal((await post()).statusCode, 200, "a stored update answers 200 even when its handling fails");
  } finally {
    await app.close();
    resetTelegramChat();
    useChatRuntime({ turn: { locales: ["en", "fr"] } } as unknown as ChatRuntime);
  }
});

test("the Telegram purge deletes the chat's own Telegram records older than the retention horizon", async (t) => {
  resetDatabase();
  const old = Date.now() - 366 * 86_400_000;
  const recent = Date.now() - 364 * 86_400_000;
  const sessionId = "66666666-6666-4666-8666-666666666666";
  sql.run("INSERT INTO chat_sessions (id, channel, locale) VALUES (?, 'telegram', 'en')", sessionId);
  sql.run("INSERT INTO chat_telegram_customer_updates (telegram_update_id, session_id, created_at) VALUES (1, ?, ?), (2, ?, ?)", sessionId, old, sessionId, recent);
  sql.run("INSERT INTO chat_telegram_inbound (telegram_update_id, payload, created_at) VALUES (1, '{}', ?), (2, '{}', ?)", old, recent);
  const queries: string[] = [];
  interceptStatements(t, (query) => { queries.push(query); });

  await purgeTelegramUpdates();
  assert.equal(queries.length, 2);
  assert.match(queries[0], /chat_telegram_customer_updates/);
  assert.match(queries[1], /chat_telegram_inbound/);
  assert.deepEqual(sql.all("SELECT telegram_update_id AS id FROM chat_telegram_customer_updates"), [{ id: 2 }]);
  assert.deepEqual(sql.all("SELECT telegram_update_id AS id FROM chat_telegram_inbound"), [{ id: 2 }]);
});

function makeInboundDue(updateId: number) {
  const result = sql.run(
    "UPDATE chat_telegram_inbound SET next_attempt_at = ? WHERE telegram_update_id = ? AND status = 'pending'",
    Date.now(), updateId,
  );
  assert.equal(result.changes, 1);
}

test("private delivery retries, mid-processing recovery, concurrent duplicates, and agent idempotency against the SQLite schema", async (t) => {
  const coreSettings: CoreChatSettings = {
    ipDaily: 20,
    sessionDaily: 20,
    messageMinute: 10,
    handoffMinute: 5,
    idleMinutes: 30,
  };

  let failNextChatSend = false;
  let failNextTopicSend = false;
  let failNextReplySave = false;
  let failNextUserMessageInsert = false;
  let rateLimited = false;
  let rateLimitChecks = 0;
  let llmCalls = 0;
  let nextTopicId = 500;
  let failNextTopicOpen = false;
  let releaseSlowLlm: (() => void) | null = null;
  let slowLlmStarted: (() => void) | null = null;
  const sentToChat: Array<{ chatId: number | string; text: string }> = [];
  const sentToTopic: Array<{ threadId: number; text: string }> = [];

  interceptStatements(t, (query, params) => {
    if (failNextReplySave && query.includes("UPDATE chat_telegram_customer_updates") && query.includes("SET reply =")) {
      failNextReplySave = false;
      throw new Error("Simulated saveCustomerTelegramReply failure");
    }
    if (failNextUserMessageInsert && query.includes("INSERT INTO chat_messages") && (query.includes("'user'") || params[1] === "user")) {
      failNextUserMessageInsert = false;
      throw new Error("Simulated addMessage failure");
    }
  });

  const fakeBot = {
    call: async () => { throw new Error("not used"); },
    createTopic: async () => {
      if (failNextTopicOpen) {
        failNextTopicOpen = false;
        throw new Error("Simulated createTopic failure");
      }
      return nextTopicId++;
    },
    editTopic: async () => {},
    sendToTopic: async (threadId: number, text: string) => {
      if (failNextTopicSend) {
        failNextTopicSend = false;
        throw new Error("Simulated sendToTopic failure");
      }
      sentToTopic.push({ threadId, text });
    },
    sendToChat: async (chatId: number | string, text: string) => {
      if (failNextChatSend) {
        failNextChatSend = false;
        throw new Error("Simulated Telegram sendMessage failure");
      }
      sentToChat.push({ chatId, text });
    },
    sendLocationToTopic: async () => {},
  };

  const capturedLlmMessages: Array<Array<{ role: string; content: string }>> = [];
  const fakeLlm: LlmClient = {
    model: "fake-llm",
    async stream(request) {
      llmCalls++;
      capturedLlmMessages.push(request.messages);
      const last = request.messages.at(-1)?.content ?? "";
      return (async function* () {
        if (last === "slow-question") {
          slowLlmStarted?.();
          await new Promise<void>((resolve) => { releaseSlowLlm = resolve; });
        }
        yield { type: "text", text: `Answer(${last})` };
        yield { type: "usage", prompt: 10, completion: 5 };
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };

  const minimalTurn: TurnPlugin = {
    locales: ["en", "fr"],
    async settings() { return coreSettings; },
    languageOf(_text, siteLocale) { return siteLocale; },
    askedForPlace() { return false; },
    formatStored(content, place) {
      return place ? `${content}\nhttps://www.google.com/maps?q=${place.latitude},${place.longitude}` : content;
    },
    historyContent(content, role) {
      return role === "user" ? content.replace(/\nhttps:\/\/www\.google\.com\/maps\?q=[^\n]+$/, "") : content;
    },
    text: {
      connecting: { en: "Connecting you to support.", fr: "Connecting (fr)." },
      askContact: { en: "Please share your phone.", fr: "Phone (fr)." },
      withoutHandoffAnnouncement: (text) => text,
    },
    rateLimit: { prefix: "tg-test", timezoneOffsetMs: 0 },
    limitNotice: () => ({ code: "chat_rate_limit", message: "Slow down" }),
    contact: {},
    async beforeModel() { return { state: {} }; },
    keepsPendingAction() { return false; },
    async modelRequest() { return { system: "Be concise.", tools: [] }; },
    selectCalls(_state, calls) { return calls; },
    async finalize(_turn, _state, draft) {
      return { text: draft.text, status: "complete", handoff: false };
    },
    failureNote: () => "Turn failed",
  };

  const minimalHandoff: HandoffPlugin = {
    async handoffLabel() { return null; },
    staff: {
      languageName: { en: "English", fr: "French" },
      historyLine: (role, content) => `${role}: ${content}`,
      client: (channel) => channel ?? "web",
      heading: () => "Support handoff",
      source: { button: "Button", system: "System", customerRequest: "Customer request" },
      replyHint: "Reply in this topic.",
      contact: (contact) => `Contact: ${contact}`,
      label: (label) => `Label: ${label}`,
      noteHasLabel: () => false,
      history: "History",
      noHistory: "(empty)",
      customer: (text) => `Customer: ${text}`,
      customerLocation: (place) => `Location: ${place.latitude},${place.longitude}`,
      presence: { left: "Left", back: "Back", notThere: "Offline", idle: (m) => `Idle ${m}m` },
    },
  };

  const app = Fastify();
  try {
    resetDatabase();

    // counts the chat's rate-limit checks; rateLimited makes them refuse
    t.mock.method(ctx.rateLimit, "admit", async () => {
      rateLimitChecks++;
      return rateLimited ? { window: "minute" as const, retryAfter: 60 } : null;
    });
    useChatRuntime({
      llm: fakeLlm,
      turn: minimalTurn,
      handoff: minimalHandoff,
      channel: telegramChannel,
    });
    resetTelegramChat();
    setTelegramChat({
      bot: fakeBot,
      webhookSecret: "pg-secret",
      supportChatId: "-100555",
      botTexts: BASE_BOT_TEXTS,
    });
    await app.register(telegramWebhook);

    const postUpdate = (payload: Record<string, unknown>) => app.inject({
      method: "POST",
      url: "/telegram/webhook",
      headers: { "x-telegram-bot-api-secret-token": "pg-secret" },
      payload,
    });

    // 1. /start fails on first send -> 200 -> redelivery resends saved welcome -> 200 -> 3rd delivery is done no-op.
    failNextChatSend = true;
    const startFail = await postUpdate({
      update_id: 3001,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false, language_code: "en" }, text: "/start" },
    });
    assert.equal(startFail.statusCode, 200);
    assert.equal(sentToChat.length, 0);

    const startPending = sql.get<{ status: string; reply: string | null }>(
      "SELECT status, reply FROM chat_telegram_customer_updates WHERE telegram_update_id = 3001",
    )!;
    assert.deepEqual(startPending, { status: "processing", reply: "Welcome!" });

    makeInboundDue(3001);
    const startRetry = await postUpdate({
      update_id: 3001,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false, language_code: "en" }, text: "/start" },
    });
    assert.equal(startRetry.statusCode, 200);
    assert.deepEqual(sentToChat, [{ chatId: 1001, text: "Welcome!" }]);

    const startDone = await postUpdate({
      update_id: 3001,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false, language_code: "en" }, text: "/start" },
    });
    assert.equal(startDone.statusCode, 200);
    assert.equal(sentToChat.length, 1);

    // 2. AI turn fails on first send -> 200 -> retry resends saved reply without re-running LLM or duplicating messages -> 200 -> done retry is no-op.
    failNextChatSend = true;
    const aiFail = await postUpdate({
      update_id: 3002,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "Hello AI" },
    });
    assert.equal(aiFail.statusCode, 200);
    assert.equal(llmCalls, 1);
    assert.equal(sentToChat.length, 1);

    makeInboundDue(3002);
    const aiRetry = await postUpdate({
      update_id: 3002,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "Hello AI" },
    });
    assert.equal(aiRetry.statusCode, 200);
    assert.equal(llmCalls, 1, "retry must not re-run the LLM");
    assert.deepEqual(sentToChat.at(-1), { chatId: 1001, text: "Answer(Hello AI)" });

    const aiDone = await postUpdate({
      update_id: 3002,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "Hello AI" },
    });
    assert.equal(aiDone.statusCode, 200);
    assert.equal(llmCalls, 1);
    assert.equal(sentToChat.length, 2);

    const aiMsgs = sql.all<{ role: string; content: string }>(
      `SELECT m.role, m.content FROM chat_messages m
       JOIN chat_telegram_customers tc ON tc.session_id = m.session_id
       WHERE tc.telegram_chat_id = 1001 ORDER BY m.id`,
    );
    assert.deepEqual(aiMsgs, [
      { role: "user", content: "Hello AI" },
      { role: "assistant", content: "Answer(Hello AI)" },
    ]);

    // 3. Concurrent duplicate deliveries of the same update_id execute once and send once.
    const started = new Promise<void>((resolve) => { slowLlmStarted = resolve; });
    const req1 = postUpdate({
      update_id: 3003,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "slow-question" },
    });
    await started;
    const req2 = postUpdate({
      update_id: 3003,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "slow-question" },
    });
    (releaseSlowLlm as (() => void) | null)?.();
    const [res1, res2] = await Promise.all([req1, req2]);
    assert.equal(res1.statusCode, 200);
    assert.equal(res2.statusCode, 200);
    assert.equal(llmCalls, 2);
    assert.equal(sentToChat.filter((m) => m.text === "Answer(slow-question)").length, 1);

    // 3b. Repro #1: Update A finishes LLM but saving reply fails -> Update B completes normally ->
    //     redelivering A MUST NOT infer B's reply or re-run LLM; it sends botTexts.unavailable and marks done.
    failNextReplySave = true;
    const turnAFail = await postUpdate({
      update_id: 3010,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "Question A" },
    });
    assert.equal(turnAFail.statusCode, 200);
    const llmAfterA = llmCalls;

    const turnBOk = await postUpdate({
      update_id: 3011,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "Question B" },
    });
    assert.equal(turnBOk.statusCode, 200);
    assert.deepEqual(sentToChat.at(-1), { chatId: 1001, text: "Answer(Question B)" });
    const llmAfterB = llmCalls;
    assert.equal(llmAfterB, llmAfterA + 1);

    makeInboundDue(3010);
    const turnARetry = await postUpdate({
      update_id: 3010,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "Question A" },
    });
    assert.equal(turnARetry.statusCode, 200);
    assert.equal(llmCalls, llmAfterB, "redelivering A must not re-run the LLM");
    assert.deepEqual(sentToChat.at(-1), { chatId: 1001, text: "Temporarily unavailable." });
    const rowA = sql.get<{ status: string }>(
      "SELECT status FROM chat_telegram_customer_updates WHERE telegram_update_id = 3010",
    )!;
    assert.equal(rowA.status, "done");

    // 3c. Repro: AI update fails saving reply (kind='ai'), then session switches to human -> redelivery still follows kind='ai' (sends unavailable, does not forward to staff or re-run LLM).
    failNextReplySave = true;
    const aiBeforeHumanFail = await postUpdate({
      update_id: 3015,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "AI then human" },
    });
    assert.equal(aiBeforeHumanFail.statusCode, 200);
    const row3015Pending = sql.get<{ status: string; kind: string | null; reply: string | null }>(
      "SELECT status, kind, reply FROM chat_telegram_customer_updates WHERE telegram_update_id = 3015",
    )!;
    assert.deepEqual(row3015Pending, { status: "processing", kind: "ai", reply: null });

    // 3d. Repro #2: Saved reply with failed send -> session switches to human -> redelivery still sends the saved reply and marks done.
    failNextChatSend = true;
    const preHandoffFail = await postUpdate({
      update_id: 3012,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "Before handoff" },
    });
    assert.equal(preHandoffFail.statusCode, 200);

    const sessionRow = sql.get<{ session_id: string }>(
      "SELECT session_id FROM chat_telegram_customers WHERE telegram_chat_id = 1001",
    )!;

    // 4. Mid-processing failure with processing + reply=null and recorded user_message_id reuses the user message on retry without duplicating it.
    const insertedUser = sql.get<{ id: number }>(
      "INSERT INTO chat_messages (session_id, role, content) VALUES (?, 'user', 'Need a human') RETURNING id", sessionRow.session_id
    )!;
    sql.run(
      "INSERT INTO chat_telegram_customer_updates (telegram_update_id, session_id, status, reply, user_message_id) VALUES (3004, ?, 'processing', NULL, ?)", sessionRow.session_id, insertedUser.id
    );

    const recoverHandoff = await postUpdate({
      update_id: 3004,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "/human Need a human" },
    });
    assert.equal(recoverHandoff.statusCode, 200);
    assert.deepEqual(sentToChat.at(-1), { chatId: 1001, text: "Connecting you to support." });

    const needHumanRows = sql.all(
      "SELECT id FROM chat_messages WHERE session_id = ? AND role = 'user' AND content = 'Need a human'", sessionRow.session_id
    );
    assert.equal(needHumanRows.length, 1, "reprocessing must reuse the existing user message id");

    // Now session is in human mode; redeliver 3015 (kind='ai', reply=null): must NOT forward to staff or re-run LLM; sends unavailable and marks done.
    const topicCountBefore3015 = sentToTopic.length;
    const llmBefore3015Retry = llmCalls;
    makeInboundDue(3015);
    const aiAfterHumanRetry = await postUpdate({
      update_id: 3015,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "AI then human" },
    });
    assert.equal(aiAfterHumanRetry.statusCode, 200);
    assert.equal(sentToTopic.length, topicCountBefore3015, "kind='ai' recovery must not forward to staff");
    assert.equal(llmCalls, llmBefore3015Retry, "kind='ai' recovery must not re-run LLM");
    assert.deepEqual(sentToChat.at(-1), { chatId: 1001, text: "Temporarily unavailable." });
    const row3015Done = sql.get<{ status: string }>(
      "SELECT status FROM chat_telegram_customer_updates WHERE telegram_update_id = 3015",
    )!;
    assert.equal(row3015Done.status, "done");

    // Now session is in human mode; redeliver 3012 and confirm its saved AI reply is still delivered and marked done.
    makeInboundDue(3012);
    const preHandoffRetry = await postUpdate({
      update_id: 3012,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "Before handoff" },
    });
    assert.equal(preHandoffRetry.statusCode, 200);
    assert.deepEqual(sentToChat.at(-1), { chatId: 1001, text: "Answer(Before handoff)" });
    const row3012 = sql.get<{ status: string }>(
      "SELECT status FROM chat_telegram_customer_updates WHERE telegram_update_id = 3012",
    )!;
    assert.equal(row3012.status, "done");

    // 4b. Repro: Human-mode forwarding fails, then rate limit kicks in -> redelivery bypasses rate limit and completes forwarding.
    const chatCountBeforeHuman = sentToChat.length;
    failNextTopicSend = true;
    const forwardFail = await postUpdate({
      update_id: 3013,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "Human msg 1" },
    });
    assert.equal(forwardFail.statusCode, 200);
    assert.equal(sentToChat.length, chatCountBeforeHuman, "must not send unavailable on forwarding failure");
    const row3013Pending = sql.get<{ status: string; kind: string | null; reply: string | null }>(
      "SELECT status, kind, reply FROM chat_telegram_customer_updates WHERE telegram_update_id = 3013",
    )!;
    assert.deepEqual(row3013Pending, { status: "processing", kind: "forward", reply: null });

    rateLimited = true;
    const checksBeforeRetry = rateLimitChecks;
    makeInboundDue(3013);
    const forwardRetry = await postUpdate({
      update_id: 3013,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "Human msg 1" },
    });
    rateLimited = false;
    assert.equal(forwardRetry.statusCode, 200);
    assert.equal(rateLimitChecks, checksBeforeRetry, "recovery retry must not check or consume rate limit");
    assert.equal(sentToChat.length, chatCountBeforeHuman, "recovery retry must not send rate-limit rejection");
    assert.ok(sentToTopic.some((m) => m.text === "Customer: Human msg 1"));
    const row3013Done = sql.get<{ status: string }>(
      "SELECT status FROM chat_telegram_customer_updates WHERE telegram_update_id = 3013",
    )!;
    assert.equal(row3013Done.status, "done");

    const topicCountBefore3014 = sentToTopic.filter((m) => m.text === "Customer: Human msg 2").length;
    failNextUserMessageInsert = true;
    const dbFailAfterForward = await postUpdate({
      update_id: 3014,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "Human msg 2" },
    });
    assert.equal(dbFailAfterForward.statusCode, 200);
    assert.equal(
      sentToTopic.filter((m) => m.text === "Customer: Human msg 2").length,
      topicCountBefore3014,
      "must not forward to staff group before storing the user message succeeds",
    );
    const row3014Pending = sql.get<{ status: string; kind: string | null }>(
      "SELECT status, kind FROM chat_telegram_customer_updates WHERE telegram_update_id = 3014",
    )!;
    assert.deepEqual(row3014Pending, { status: "processing", kind: "forward" });

    makeInboundDue(3014);
    const dbRetryAfterForward = await postUpdate({
      update_id: 3014,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "Human msg 2" },
    });
    assert.equal(dbRetryAfterForward.statusCode, 200);
    assert.equal(
      sentToTopic.filter((m) => m.text === "Customer: Human msg 2").length,
      topicCountBefore3014 + 1,
      "retry after storage failure must forward exactly once",
    );
    const row3014Done = sql.get<{ status: string }>(
      "SELECT status FROM chat_telegram_customer_updates WHERE telegram_update_id = 3014",
    )!;
    assert.equal(row3014Done.status, "done");
    const msg1Rows = sql.all("SELECT id FROM chat_messages WHERE session_id = ? AND content = 'Human msg 1'", sessionRow.session_id);
    assert.equal(msg1Rows.length, 1, "forwarding retry must not duplicate the already-stored user message");

    // 4c. Repro: Human-mode forwarding fails (kind='forward'), then session switches back to AI -> redelivery still forwards to staff without running LLM.
    failNextTopicSend = true;
    const forwardBeforeAiFail = await postUpdate({
      update_id: 3016,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "Human then AI" },
    });
    assert.equal(forwardBeforeAiFail.statusCode, 200);

    sql.run("UPDATE chat_sessions SET mode = 'ai' WHERE id = ?", sessionRow.session_id);
    const llmBefore3016Retry = llmCalls;
    makeInboundDue(3016);
    const forwardAfterAiRetry = await postUpdate({
      update_id: 3016,
      message: { chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "Human then AI" },
    });
    assert.equal(forwardAfterAiRetry.statusCode, 200);
    assert.equal(llmCalls, llmBefore3016Retry, "kind='forward' recovery must not run LLM after session returns to AI");
    assert.ok(sentToTopic.some((m) => m.text === "Customer: Human then AI"));
    const row3016Done = sql.get<{ status: string }>(
      "SELECT status FROM chat_telegram_customer_updates WHERE telegram_update_id = 3016",
    )!;
    assert.equal(row3016Done.status, "done");
    sql.run("UPDATE chat_sessions SET mode = 'human' WHERE id = ?", sessionRow.session_id);

    // 5. Support group agent reply redelivery is idempotent even when outbound send fails.
    const threadRow = sql.get<{ handoff_thread: string }>(
      "SELECT handoff_thread FROM chat_sessions WHERE id = ?", sessionRow.session_id
    )!;
    const threadId = Number(threadRow.handoff_thread.split(":")[1]);
    failNextChatSend = true;
    const agentFirst = await postUpdate({
      update_id: 4001,
      message: {
        chat: { id: -100555, type: "supergroup" },
        message_thread_id: threadId,
        from: { id: 99, is_bot: false },
        text: "Staff reply one",
      },
    });
    // the reply is stored with its delivery row; the failed send waits in the outbox for its retry
    assert.equal(agentFirst.statusCode, 200);
    await deliverNow();
    assert.ok(!sentToChat.some((m) => m.text === "Staff reply one"));

    const agentRetry = await postUpdate({
      update_id: 4001,
      message: {
        chat: { id: -100555, type: "supergroup" },
        message_thread_id: threadId,
        from: { id: 99, is_bot: false },
        text: "Staff reply one",
      },
    });
    assert.equal(agentRetry.statusCode, 200);
    await deliverDue();
    assert.deepEqual(sentToChat.at(-1), { chatId: 1001, text: "Staff reply one" });
    assert.equal(sentToChat.filter((m) => m.text === "Staff reply one").length, 1);

    // 6. Private Telegram history passes through turn.historyContent so stored map links do not re-enter the model
    // through the customer's earlier messages (the fake model echoes its input, so its own replies may hold them).
    capturedLlmMessages.length = 0;
    const locRes = await postUpdate({
      update_id: 5001,
      message: {
        chat: { id: 2002, type: "private" },
        from: { id: 2002, is_bot: false },
        location: { latitude: 11.5564, longitude: 104.9282, horizontal_accuracy: 30 },
      },
    });
    assert.equal(locRes.statusCode, 200);
    const followRes = await postUpdate({
      update_id: 5002,
      message: {
        chat: { id: 2002, type: "private" },
        from: { id: 2002, is_bot: false },
        text: "How much is 100M?",
      },
    });
    assert.equal(followRes.statusCode, 200);
    const followMsgs = capturedLlmMessages.at(-1)!;
    assert.ok(
      !JSON.stringify(followMsgs.filter((m: { role: string }) => m.role === "user")).includes("maps?q="),
      `Telegram history leaked map URL: ${JSON.stringify(followMsgs)}`,
    );
    assert.ok(followMsgs.some((m) => m.role === "user" && m.content === "My location"));
    assert.equal(followMsgs.at(-1)?.content, "How much is 100M?");
    const agentMsgs = sql.all(
      "SELECT id FROM chat_messages WHERE session_id = ? AND role = 'agent' AND content = 'Staff reply one'", sessionRow.session_id
    );
    assert.equal(agentMsgs.length, 1, "redelivered staff update must not insert duplicate agent message");

    // 7. Staff replies support bigint chat_messages.id values exceeding 32-bit INT4 max.
    sql.run("UPDATE sqlite_sequence SET seq = 2999999999 WHERE name = 'chat_messages'");
    const bigReply = await chat.agentReply(threadRow.handoff_thread, "Bigint reply", "telegram:4002");
    assert.deepEqual(bigReply, { kind: "stored", sessionId: sessionRow.session_id, messageId: 3_000_000_000, reopened: false });
  } finally {
    await app.close();
    resetTelegramChat();
  }
});

test("multi-part long replies and forwards persist sent_parts so retries deliver only remaining parts", async (t) => {
  const part1 = "a".repeat(3000);
  const part2 = "b".repeat(3000);
  const part3 = "c".repeat(2000);
  const longReply = `${part1}\n${part2}\n${part3}`;
  const fwdPart1 = "d".repeat(3000);
  const fwdPart2 = "e".repeat(2000);
  const longUserText = `${fwdPart1}\n${fwdPart2}`;

  const sentPartsToChat: string[] = [];
  const sentPartsToTopic: string[] = [];
  let failOnCallText: string | null = null;

  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { chat_id?: number | string; message_thread_id?: number; text?: string };
    if (String(url).endsWith("/createForumTopic")) {
      return new Response(JSON.stringify({ ok: true, result: { message_thread_id: 700 } }), { status: 200 });
    }
    const text = String(body.text ?? "");
    if (failOnCallText !== null && text === failOnCallText) {
      failOnCallText = null;
      return new Response(JSON.stringify({ ok: false, description: "Simulated mid-split failure" }), { status: 500 });
    }
    if (body.message_thread_id !== undefined) {
      sentPartsToTopic.push(text);
    } else {
      sentPartsToChat.push(text);
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
  });

  const realBot = createTelegramBot({ token: "test-token", chatId: "-100700" });
  const app = Fastify();
  try {
    resetDatabase();

    const turnPlugin: TurnPlugin = {
      locales: ["en"],
      async settings() { return { ipDaily: 20, sessionDaily: 20, messageMinute: 10, handoffMinute: 5, idleMinutes: 30 }; },
      languageOf(_text, siteLocale) { return siteLocale; },
      askedForPlace() { return false; },
      formatStored(content) { return content; },
      text: {
        connecting: { en: "Connecting..." },
        askContact: { en: "Phone?" },
        withoutHandoffAnnouncement: (text) => text,
      },
      rateLimit: { prefix: "tg-parts-test", timezoneOffsetMs: 0 },
      limitNotice: () => ({ code: "chat_rate_limit", message: "Slow down" }),
      contact: {},
      async beforeModel() { return { state: {} }; },
      keepsPendingAction() { return false; },
      async modelRequest() { return { system: "Test", tools: [] }; },
      selectCalls(_state, calls) { return calls; },
      async finalize(_turn, _state, draft) { return { text: draft.text, status: "complete", handoff: false }; },
      failureNote: () => "Failed",
    };

    const handoffPlugin: HandoffPlugin = {
      async handoffLabel() { return null; },
      staff: {
        languageName: { en: "English" },
        historyLine: (role, content) => `${role}: ${content}`,
        client: (channel) => channel ?? "web",
        heading: () => "Support handoff",
        source: { button: "Button", system: "System", customerRequest: "Customer request" },
        replyHint: "Reply here.",
        contact: (c) => `Contact: ${c}`,
        label: (l) => `Label: ${l}`,
        noteHasLabel: () => false,
        history: "History",
        noHistory: "(empty)",
        customer: (text) => `Customer: ${text}`,
        customerLocation: (p) => `Location: ${p.latitude},${p.longitude}`,
        presence: { left: "Left", back: "Back", notThere: "Offline", idle: (m) => `Idle ${m}m` },
      },
    };

    const fakeLlm: LlmClient = {
      model: "fake-llm",
      async stream() {
        return (async function* () {
          yield { type: "text", text: longReply };
          yield { type: "usage", prompt: 10, completion: 10 };
        })();
      },
      async json() { return { content: "{}", promptTokens: 0, completionTokens: 0 }; },
    };

    useChatRuntime({
      llm: fakeLlm,
      turn: turnPlugin,
      handoff: handoffPlugin,
      channel: telegramChannel,
    });
    resetTelegramChat();
    setTelegramChat({
      bot: realBot,
      webhookSecret: "parts-secret",
      supportChatId: "-100700",
      botTexts: {
        welcome: { en: "Welcome" },
        unsupported: { en: "Unsupported" },
        unavailable: { en: "Unavailable" },
        humanActive: { en: "Human active" },
        myLocation: { en: "My location" },
      },
    });
    await app.register(telegramWebhook);

    const post = (payload: Record<string, unknown>) => app.inject({
      method: "POST",
      url: "/telegram/webhook",
      headers: { "x-telegram-bot-api-secret-token": "parts-secret" },
      payload,
    });

    // 1. Long 3-part AI reply fails on part 2 -> retry sends only parts 2 and 3 (never resends part 1).
    failOnCallText = part2;
    const r1 = await post({
      update_id: 6001,
      message: { chat: { id: 3001, type: "private" }, from: { id: 3001, is_bot: false }, text: "Give long answer" },
    });
    assert.equal(r1.statusCode, 200);
    assert.deepEqual(sentPartsToChat, [part1]);
    const row6001Mid = sql.get<{ status: string; sent_parts: number }>(
      "SELECT status, sent_parts FROM chat_telegram_customer_updates WHERE telegram_update_id = 6001",
    )!;
    assert.deepEqual(row6001Mid, { status: "processing", sent_parts: 1 });

    makeInboundDue(6001);
    const r1Retry = await post({
      update_id: 6001,
      message: { chat: { id: 3001, type: "private" }, from: { id: 3001, is_bot: false }, text: "Give long answer" },
    });
    assert.equal(r1Retry.statusCode, 200);
    assert.deepEqual(sentPartsToChat, [part1, part2, part3]);
    const row6001Done = sql.get<{ status: string; sent_parts: number }>(
      "SELECT status, sent_parts FROM chat_telegram_customer_updates WHERE telegram_update_id = 6001",
    )!;
    assert.deepEqual(row6001Done, { status: "done", sent_parts: 3 });

    // 2. Switch to human mode; long 2-part forwarded message fails on part 2 -> retry sends only part 2.
    const handoffRes = await post({
      update_id: 6002,
      message: { chat: { id: 3001, type: "private" }, from: { id: 3001, is_bot: false }, text: "/human" },
    });
    assert.equal(handoffRes.statusCode, 200);
    sentPartsToTopic.length = 0;

    failOnCallText = fwdPart2;
    const f1 = await post({
      update_id: 6003,
      message: { chat: { id: 3001, type: "private" }, from: { id: 3001, is_bot: false }, text: longUserText },
    });
    assert.equal(f1.statusCode, 200);
    assert.deepEqual(sentPartsToTopic, [`Customer: ${fwdPart1}`]);
    const row6003Mid = sql.get<{ status: string; sent_parts: number }>(
      "SELECT status, sent_parts FROM chat_telegram_customer_updates WHERE telegram_update_id = 6003",
    )!;
    assert.deepEqual(row6003Mid, { status: "processing", sent_parts: 1 });

    makeInboundDue(6003);
    const f1Retry = await post({
      update_id: 6003,
      message: { chat: { id: 3001, type: "private" }, from: { id: 3001, is_bot: false }, text: longUserText },
    });
    assert.equal(f1Retry.statusCode, 200);
    assert.deepEqual(sentPartsToTopic, [`Customer: ${fwdPart1}`, fwdPart2]);
    const row6003Done = sql.get<{ status: string; sent_parts: number }>(
      "SELECT status, sent_parts FROM chat_telegram_customer_updates WHERE telegram_update_id = 6003",
    )!;
    assert.deepEqual(row6003Done, { status: "done", sent_parts: 2 });
  } finally {
    await app.close();
    resetTelegramChat();
  }
});

test("defect 4: createTelegramBot split never emits empty parts and preserves surrogate pairs", async (t) => {
  const sentTexts: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
    sentTexts.push(String(body.text ?? ""));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
  });

  const bot = createTelegramBot({ token: "test-token", chatId: "-100123456" });

  // Case 1: 4096 chars + trailing newline must produce 1 non-empty part, not [4096, 0].
  sentTexts.length = 0;
  const exactPlusNewline = `${"a".repeat(4096)}\n`;
  await bot.sendToChat(88, exactPlusNewline);
  assert.deepEqual(sentTexts, ["a".repeat(4096)], "4096 chars + newline must not emit an empty trailing part");

  // Case 2: 4095 ASCII + astral emoji (surrogate pair at boundary 4095..4096) must not split the surrogate pair.
  sentTexts.length = 0;
  const emoji = String.fromCodePoint(0x1f600);
  const boundaryEmoji = `${"b".repeat(4095)}${emoji}`;
  await bot.sendToTopic(77, boundaryEmoji);
  assert.equal(sentTexts.length, 2);
  for (const part of sentTexts) {
    assert.ok(part.length > 0, "split must never emit empty parts");
    assert.equal(part.isWellFormed(), true, "every split part must be well-formed UTF-16 without broken surrogate pairs");
  }
  assert.equal(sentTexts.join(""), boundaryEmoji);

  sentTexts.length = 0;
  const progress: number[] = [];
  await bot.sendToChat(88, "a".repeat(4096) + " ".repeat(4096) + "last", {
    onPartSent: count => { progress.push(count); },
  });
  assert.deepEqual(sentTexts.map(part => part.trim().length), [4096, 4]);
  assert.deepEqual(progress, [1, 2]);
});

test("defect 3: webhook rejects out-of-range coordinates and NUL characters in text before dispatch", async (t) => {
  resetTelegramChat();
  let botCalls = 0;
  let dbCalls = 0;
  const bot = {
    call: async <T,>() => { botCalls++; return {} as T; },
    createTopic: async () => { botCalls++; return 1; },
    editTopic: async () => { botCalls++; },
    sendToTopic: async () => { botCalls++; },
    sendToChat: async () => { botCalls++; },
    sendLocationToTopic: async () => { botCalls++; },
  };
  useChatRuntime({
    turn: { locales: ["en", "fr"] },
    handoff: {},
  } as unknown as ChatRuntime);
  interceptStatements(t, () => { dbCalls++; });
  const transaction = ctx.db.transaction.bind(ctx.db);
  t.mock.method(ctx.db, "transaction", <T,>(fn: () => T) => { dbCalls++; return transaction(fn); });
  setTelegramChat({ bot, webhookSecret: "validate-secret", supportChatId: "-100999", botTexts: BASE_BOT_TEXTS });

  const warnings: unknown[][] = [];
  const app = Fastify();
  t.mock.method(app.log, "warn", (...args: unknown[]) => {
    warnings.push(args);
  });
  await app.register(telegramWebhook);
  try {
    const invalidPayloads: unknown[] = [
      { update_id: 9001, message: { chat: { id: 1, type: "private" }, from: { id: 1, is_bot: false }, location: { latitude: 91, longitude: 0 } } },
      { update_id: 9002, message: { chat: { id: 1, type: "private" }, from: { id: 1, is_bot: false }, location: { latitude: -91, longitude: 0 } } },
      { update_id: 9003, message: { chat: { id: 1, type: "private" }, from: { id: 1, is_bot: false }, location: { latitude: 0, longitude: 181 } } },
      { update_id: 9004, message: { chat: { id: 1, type: "private" }, from: { id: 1, is_bot: false }, location: { latitude: 0, longitude: -181 } } },
      { update_id: 9005, message: { chat: { id: 1, type: "private" }, from: { id: 1, is_bot: false }, location: { latitude: 10, longitude: 10, horizontal_accuracy: -1 } } },
      { update_id: 9006, message: { chat: { id: 1, type: "private" }, from: { id: 1, is_bot: false }, text: "hello\u0000world" } },
    ];
    for (const payload of invalidPayloads) {
      const res = await app.inject({
        method: "POST",
        url: "/telegram/webhook",
        headers: { "x-telegram-bot-api-secret-token": "validate-secret" },
        payload: payload as Record<string, unknown>,
      });
      assert.equal(res.statusCode, 200);
    }
    assert.equal(warnings.length, invalidPayloads.length, "every invalid coordinate or NUL text payload must be rejected by validator");
    assert.equal(dbCalls, 0, "rejected payloads must not touch the database");
    assert.equal(botCalls, 0, "rejected payloads must not send any Telegram message");
  } finally {
    await app.close();
    resetTelegramChat();
    useChatRuntime({ turn: { locales: ["en", "fr"] } } as unknown as ChatRuntime);
  }
});

test("defects 1, 2, and 5: atomic user message binding, /human handoff stage recovery, and recoverable staff-to-customer delivery", async (t) => {
  let failNextUserBinding = false;
  let failNextReplySave = false;
  let failNextChatText: string | null = null;
  let nextTopicId = 800;
  const sentToChat: Array<{ chatId: number | string; text: string }> = [];
  const sentToTopic: Array<{ threadId: number; text: string }> = [];

  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { chat_id?: number | string; message_thread_id?: number; text?: string };
    if (String(url).endsWith("/createForumTopic")) {
      return new Response(JSON.stringify({ ok: true, result: { message_thread_id: nextTopicId++ } }), { status: 200 });
    }
    const text = String(body.text ?? "");
    if (body.message_thread_id === undefined && failNextChatText !== null && text === failNextChatText) {
      failNextChatText = null;
      return new Response(JSON.stringify({ ok: false, description: "Simulated staff delivery failure" }), { status: 500 });
    }
    if (body.message_thread_id !== undefined) {
      sentToTopic.push({ threadId: body.message_thread_id, text });
    } else {
      sentToChat.push({ chatId: body.chat_id!, text });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
  });

  interceptStatements(t, (query) => {
    if (failNextUserBinding && query.includes("SET user_message_id =")) {
      failNextUserBinding = false;
      throw new Error("Simulated user_message_id binding failure");
    }
    if (failNextReplySave && query.includes("UPDATE chat_telegram_customer_updates") && query.includes("SET reply =")) {
      failNextReplySave = false;
      throw new Error("Simulated saveCustomerTelegramReply failure");
    }
  });

  const realBot = createTelegramBot({ token: "test-token", chatId: "-100800" });
  const app = Fastify();
  try {
    resetDatabase();

    const turnPlugin: TurnPlugin = {
      locales: ["en"],
      async settings() { return { ipDaily: 20, sessionDaily: 20, messageMinute: 10, handoffMinute: 5, idleMinutes: 30 }; },
      languageOf(_text, siteLocale) { return siteLocale; },
      askedForPlace() { return false; },
      formatStored(content) { return content; },
      text: {
        connecting: { en: "Connecting you to support." },
        askContact: { en: "Phone?" },
        withoutHandoffAnnouncement: (text) => text,
      },
      rateLimit: { prefix: "tg-audit-test", timezoneOffsetMs: 0 },
      limitNotice: () => ({ code: "chat_rate_limit", message: "Slow down" }),
      contact: {},
      async beforeModel() { return { state: {} }; },
      keepsPendingAction() { return false; },
      async modelRequest() { return { system: "Test", tools: [] }; },
      selectCalls(_state, calls) { return calls; },
      async finalize(_turn, _state, draft) { return { text: draft.text, status: "complete", handoff: false }; },
      failureNote: () => "Failed",
    };

    const handoffPlugin: HandoffPlugin = {
      async handoffLabel() { return null; },
      staff: {
        languageName: { en: "English" },
        historyLine: (role, content) => `${role}: ${content}`,
        client: (channel) => channel ?? "web",
        heading: () => "Support handoff",
        source: { button: "Button", system: "System", customerRequest: "Customer request" },
        replyHint: "Reply here.",
        contact: (c) => `Contact: ${c}`,
        label: (l) => `Label: ${l}`,
        noteHasLabel: () => false,
        history: "History",
        noHistory: "(empty)",
        customer: (text) => `Customer: ${text}`,
        customerLocation: (p) => `Location: ${p.latitude},${p.longitude}`,
        presence: { left: "Left", back: "Back", notThere: "Offline", idle: (m) => `Idle ${m}m` },
      },
    };

    useChatRuntime({
      llm: {
        model: "fake-llm",
        async stream() {
          return (async function* () {
            yield { type: "text", text: "AI reply" };
            yield { type: "usage", prompt: 5, completion: 5 };
          })();
        },
        async json() { return { content: "{}", promptTokens: 0, completionTokens: 0 }; },
      },
      turn: turnPlugin,
      handoff: handoffPlugin,
      channel: telegramChannel,
    });
    resetTelegramChat();
    setTelegramChat({
      bot: realBot,
      webhookSecret: "audit-secret",
      supportChatId: "-100800",
      botTexts: {
        welcome: { en: "Welcome" },
        unsupported: { en: "Unsupported" },
        unavailable: { en: "Unavailable" },
        humanActive: { en: "Human active" },
        myLocation: { en: "My location" },
      },
    });
    await app.register(telegramWebhook);

    const post = (payload: Record<string, unknown>) => app.inject({
      method: "POST",
      url: "/telegram/webhook",
      headers: { "x-telegram-bot-api-secret-token": "audit-secret" },
      payload,
    });

    // Defect 2: In AI mode, "/human help" succeeds in handoff (posts summary + switches to human),
    // then saving reply fails. Redelivery must NOT forward "help" a second time to staff.
    await t.test("defect 2: redelivered /human with note after handoff does not forward note twice", async () => {
      sentToChat.length = 0;
      sentToTopic.length = 0;
      failNextReplySave = true;
      const first = await post({
        update_id: 7101,
        message: { chat: { id: 4001, type: "private" }, from: { id: 4001, is_bot: false }, text: "/human help" },
      });
      assert.equal(first.statusCode, 200);
      assert.equal(sentToTopic.length, 1, "handoff summary should have been posted once");
      assert.match(sentToTopic[0].text, /user: help/);

      makeInboundDue(7101);
      const retry = await post({
        update_id: 7101,
        message: { chat: { id: 4001, type: "private" }, from: { id: 4001, is_bot: false }, text: "/human help" },
      });
      assert.equal(retry.statusCode, 200);
      assert.equal(sentToTopic.length, 1, "redelivery after successful handoff must not forward help a second time");
      assert.deepEqual(sentToChat, [{ chatId: 4001, text: "Connecting you to support." }]);
      const helpRows = sql.all(
        `SELECT m.id FROM chat_messages m
         JOIN chat_telegram_customers tc ON tc.session_id = m.session_id
         WHERE tc.telegram_chat_id = 4001 AND m.content = 'help'`,
      );
      assert.equal(helpRows.length, 1);
    });

    // Defect 1: In human mode, user message insert + user_message_id binding must be atomic.
    await t.test("defect 1: human-mode user message insert and update binding are atomic", async () => {
      sentToTopic.length = 0;
      failNextUserBinding = true;
      const failRes = await post({
        update_id: 7102,
        message: { chat: { id: 4001, type: "private" }, from: { id: 4001, is_bot: false }, text: "Atomic human msg" },
      });
      assert.equal(failRes.statusCode, 200);
      assert.equal(sentToTopic.length, 0);
      const midRows = sql.all(
        `SELECT m.id FROM chat_messages m
         JOIN chat_telegram_customers tc ON tc.session_id = m.session_id
         WHERE tc.telegram_chat_id = 4001 AND m.content = 'Atomic human msg'`,
      );
      assert.equal(midRows.length, 0, "failed binding must not leave an unbound user message row in chat_messages");

      makeInboundDue(7102);
      const retryRes = await post({
        update_id: 7102,
        message: { chat: { id: 4001, type: "private" }, from: { id: 4001, is_bot: false }, text: "Atomic human msg" },
      });
      assert.equal(retryRes.statusCode, 200);
      assert.deepEqual(sentToTopic.map((m) => m.text), ["Customer: Atomic human msg"]);
      const afterRows = sql.all(
        `SELECT m.id FROM chat_messages m
         JOIN chat_telegram_customers tc ON tc.session_id = m.session_id
         WHERE tc.telegram_chat_id = 4001 AND m.content = 'Atomic human msg'`,
      );
      assert.equal(afterRows.length, 1, "redelivery must store the user message exactly once");
    });

    // Defect 5: Staff-to-customer delivery recovers after crash between addAgentMessage commit and sendToChat,
    // resumes multi-part delivery without duplicating sent parts, and never sends twice once delivered.
    await t.test("defect 5: staff-to-customer delivery recovers after crash and never sends twice once delivered", async () => {
      const sess = sql.get<{ id: string; handoff_thread: string }>(
        `SELECT s.id, s.handoff_thread FROM chat_sessions s
         JOIN chat_telegram_customers tc ON tc.session_id = s.id
         WHERE tc.telegram_chat_id = 4001`,
      )!;
      const threadId = Number(sess.handoff_thread.split(":")[1]);
      sentToChat.length = 0;

      // The reply of update 7201 is stored (as if the process stopped right after); the outbox delivers it once.
      const committed = await chat.agentReply(sess.handoff_thread, "Recovered staff reply", "telegram:7201");
      assert.equal(committed.kind, "stored");
      await deliverNow();

      // Redelivery of update 7201 stores and sends nothing more.
      const redeliver1 = await post({
        update_id: 7201,
        message: {
          chat: { id: -100800, type: "supergroup" },
          message_thread_id: threadId,
          from: { id: 99, is_bot: false },
          text: "Recovered staff reply",
        },
      });
      assert.equal(redeliver1.statusCode, 200);
      assert.deepEqual(sentToChat, [{ chatId: 4001, text: "Recovered staff reply" }]);

      // Second redelivery after successful delivery must be a no-op (never send twice).
      const redeliver2 = await post({
        update_id: 7201,
        message: {
          chat: { id: -100800, type: "supergroup" },
          message_thread_id: threadId,
          from: { id: 99, is_bot: false },
          text: "Recovered staff reply",
        },
      });
      assert.equal(redeliver2.statusCode, 200);
      assert.equal(sentToChat.length, 1, "already-delivered staff reply must not be sent a second time");
      const agentRows = sql.all(
        "SELECT id FROM chat_messages WHERE session_id = ? AND role = 'agent' AND content = 'Recovered staff reply'", sess.id
      );
      assert.equal(agentRows.length, 1);

      // Multi-part staff reply failing on part 2 resumes from part 2 on redelivery and never duplicates part 1.
      const p1 = "m".repeat(3000);
      const p2 = "n".repeat(2000);
      const longStaffText = `${p1}\n${p2}`;
      sentToChat.length = 0;
      sentToTopic.length = 0;
      failNextChatText = p2;
      const partFail = await post({
        update_id: 7202,
        message: {
          chat: { id: -100800, type: "supergroup" },
          message_thread_id: threadId,
          from: { id: 99, is_bot: false },
          text: longStaffText,
        },
      });
      assert.equal(partFail.statusCode, 200);
      await deliverNow();
      assert.deepEqual(sentToChat, [{ chatId: 4001, text: p1 }]);
      assert.equal(sentToTopic.length, 0, "a transient failure tells staff nothing");

      const partRetry = await post({
        update_id: 7202,
        message: {
          chat: { id: -100800, type: "supergroup" },
          message_thread_id: threadId,
          from: { id: 99, is_bot: false },
          text: longStaffText,
        },
      });
      assert.equal(partRetry.statusCode, 200);
      await deliverDue();
      assert.deepEqual(sentToChat, [{ chatId: 4001, text: p1 }, { chatId: 4001, text: p2 }]);

      const partDone = await post({
        update_id: 7202,
        message: {
          chat: { id: -100800, type: "supergroup" },
          message_thread_id: threadId,
          from: { id: 99, is_bot: false },
          text: longStaffText,
        },
      });
      assert.equal(partDone.statusCode, 200);
      await deliverDue();
      assert.equal(sentToChat.length, 2);
    });
  } finally {
    await app.close();
    resetTelegramChat();
  }
});

test("re-review defects 1-4: handoff completion, lost note delivery, web recovery mode, and non-2xx staff retry", async (t) => {
  let failNextReplySave = false;
  let failNextInboundFinish = false;
  let failChatTextRemaining = 0;
  let failChatTextTarget: string | null = null;
  let nextTopicId = 850;
  const sentToChat: Array<{ chatId: number | string; text: string }> = [];
  const sentToTopic: Array<{ threadId: number; text: string }> = [];

  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { chat_id?: number | string; message_thread_id?: number; text?: string };
    if (String(url).endsWith("/createForumTopic")) {
      return new Response(JSON.stringify({ ok: true, result: { message_thread_id: nextTopicId++ } }), { status: 200 });
    }
    const text = String(body.text ?? "");
    if (body.message_thread_id === undefined && failChatTextRemaining > 0 && text === failChatTextTarget) {
      failChatTextRemaining--;
      return new Response(JSON.stringify({ ok: false, description: "Simulated Telegram send failure" }), { status: 500 });
    }
    if (body.message_thread_id !== undefined) {
      sentToTopic.push({ threadId: body.message_thread_id, text });
    } else {
      sentToChat.push({ chatId: body.chat_id!, text });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
  });

  interceptStatements(t, (query) => {
    if (failNextReplySave && query.includes("UPDATE chat_telegram_customer_updates") && query.includes("SET reply =")) {
      failNextReplySave = false;
      throw new Error("Simulated saveCustomerTelegramReply failure");
    }
    // the last step of handling an update, after the staff reply is stored: the update stays pending, so a redelivery handles it again
    if (failNextInboundFinish && query.includes("UPDATE chat_telegram_inbound SET status = 'done'")) {
      failNextInboundFinish = false;
      throw new Error("Simulated finishInbound failure");
    }
  });

  const realBot = createTelegramBot({ token: "test-token", chatId: "-100850" });
  const app = Fastify();
  try {
    resetDatabase();

    const turnPlugin: TurnPlugin = {
      locales: ["en"],
      async settings() { return { ipDaily: 20, sessionDaily: 20, messageMinute: 10, handoffMinute: 5, idleMinutes: 30 }; },
      languageOf(_text, siteLocale) { return siteLocale; },
      askedForPlace() { return false; },
      formatStored(content) { return content; },
      text: {
        connecting: { en: "Connecting you to support." },
        askContact: { en: "Phone?" },
        withoutHandoffAnnouncement: (text) => text,
      },
      rateLimit: { prefix: "tg-rereview-test", timezoneOffsetMs: 0 },
      limitNotice: () => ({ code: "chat_rate_limit", message: "Slow down" }),
      contact: {},
      async beforeModel() { return { state: {} }; },
      keepsPendingAction() { return false; },
      async modelRequest() { return { system: "Test", tools: [] }; },
      selectCalls(_state, calls) { return calls; },
      async finalize(_turn, _state, draft) { return { text: draft.text, status: "complete", handoff: false }; },
      failureNote: () => "Failed",
    };

    const handoffPlugin: HandoffPlugin = {
      async handoffLabel() { return null; },
      staff: {
        languageName: { en: "English" },
        historyLine: (role, content) => `${role}: ${content}`,
        client: (channel) => channel ?? "web",
        heading: () => "Support handoff",
        source: { button: "Button", system: "System", customerRequest: "Customer request" },
        replyHint: "Reply here.",
        contact: (c) => `Contact: ${c}`,
        label: (l) => `Label: ${l}`,
        noteHasLabel: () => false,
        history: "History",
        noHistory: "(empty)",
        customer: (text) => `Customer: ${text}`,
        customerLocation: (p) => `Location: ${p.latitude},${p.longitude}`,
        presence: { left: "Left", back: "Back", notThere: "Offline", idle: (m) => `Idle ${m}m` },
      },
    };

    useChatRuntime({
      llm: {
        model: "fake-llm",
        async stream() {
          return (async function* () {
            yield { type: "text", text: "AI reply" };
            yield { type: "usage", prompt: 5, completion: 5 };
          })();
        },
        async json() { return { content: "{}", promptTokens: 0, completionTokens: 0 }; },
      },
      turn: turnPlugin,
      handoff: handoffPlugin,
      channel: telegramChannel,
    });
    resetTelegramChat();
    setTelegramChat({
      bot: realBot,
      webhookSecret: "rereview-secret",
      supportChatId: "-100850",
      botTexts: {
        welcome: { en: "Welcome" },
        unsupported: { en: "Unsupported" },
        unavailable: { en: "Unavailable" },
        humanActive: { en: "Human active" },
        myLocation: { en: "My location" },
      },
    });
    await app.register(telegramWebhook);

    const post = (payload: Record<string, unknown>) => app.inject({
      method: "POST",
      url: "/telegram/webhook",
      headers: { "x-telegram-bot-api-secret-token": "rereview-secret" },
      payload,
    });

    let tgSessionId = "";
    let tgThreadId = 0;

    // Re-review defect 1: AI receives "/human again", handoff succeeds, saving reply fails,
    // staff runs /close, then old command is redelivered -> must NOT repost summary or reopen session.
    await t.test("re-review defect 1: redelivered /human after handoff and /close does not repost summary or reopen session", async () => {
      sentToChat.length = 0;
      sentToTopic.length = 0;
      failNextReplySave = true;
      const first = await post({
        update_id: 8101,
        message: { chat: { id: 5001, type: "private" }, from: { id: 5001, is_bot: false }, text: "/human again" },
      });
      assert.equal(first.statusCode, 200);
      assert.equal(sentToTopic.length, 1);
      assert.match(sentToTopic[0].text, /user: again/);

      const sess = sql.get<{ id: string; handoff_thread: string; mode: string }>(
        `SELECT s.id, s.handoff_thread, s.mode FROM chat_sessions s
         JOIN chat_telegram_customers tc ON tc.session_id = s.id
         WHERE tc.telegram_chat_id = 5001`,
      )!;
      tgSessionId = sess.id;
      tgThreadId = Number(sess.handoff_thread.split(":")[1]);
      assert.equal(sess.mode, "human");

      // Staff closes the session back to AI before Telegram redelivers update 8101.
      const closeRes = await post({
        update_id: 8102,
        message: {
          chat: { id: -100850, type: "supergroup" },
          message_thread_id: tgThreadId,
          from: { id: 99, is_bot: false },
          text: "/close",
        },
      });
      assert.equal(closeRes.statusCode, 200);
      const topicCountAfterClose = sentToTopic.length;
      const closedSess = sql.get<{ mode: string }>(
        "SELECT mode FROM chat_sessions WHERE id = ?", tgSessionId
      )!;
      assert.equal(closedSess.mode, "ai");

      // Redeliver old "/human again" command: must NOT post a second summary and must NOT reopen to human.
      makeInboundDue(8101);
      const retry = await post({
        update_id: 8101,
        message: { chat: { id: 5001, type: "private" }, from: { id: 5001, is_bot: false }, text: "/human again" },
      });
      assert.equal(retry.statusCode, 200);
      assert.equal(sentToTopic.length, topicCountAfterClose, "redelivered /human after /close must not post another summary");
      const afterRetrySess = sql.get<{ mode: string }>(
        "SELECT mode FROM chat_sessions WHERE id = ?", tgSessionId
      )!;
      assert.equal(afterRetrySess.mode, "ai", "redelivered /human after /close must not reopen the session");
      assert.deepEqual(sentToChat, [{ chatId: 5001, text: "Connecting you to support." }]);
    });

    // Re-review defect 2: SET kind='handoff' committed, then crash before note is posted; session already has a thread;
    // staff reply switches it to human; redelivery of "/human lostNote" must deliver lostNote to the thread.
    await t.test("re-review defect 2: redelivered /human with note delivers note even if staff switched session to human", async () => {
      sentToChat.length = 0;
      sentToTopic.length = 0;

      // Simulate crash right after SET kind='handoff' committed (before storing/posting lostNote).
      sql.run(
        "INSERT INTO chat_telegram_customer_updates (telegram_update_id, session_id, status, kind) VALUES (8103, ?, 'processing', 'handoff')", tgSessionId
      );

      // Staff sends a reply in the existing topic, switching session from ai -> human.
      const staffReopen = await post({
        update_id: 8104,
        message: {
          chat: { id: -100850, type: "supergroup" },
          message_thread_id: tgThreadId,
          from: { id: 99, is_bot: false },
          text: "Staff reopened",
        },
      });
      assert.equal(staffReopen.statusCode, 200);
      await deliverNow();
      sentToChat.length = 0;
      sentToTopic.length = 0;

      // Redeliver "/human lostNote": must store lostNote AND post it to the support topic.
      const redeliver = await post({
        update_id: 8103,
        message: { chat: { id: 5001, type: "private" }, from: { id: 5001, is_bot: false }, text: "/human lostNote" },
      });
      assert.equal(redeliver.statusCode, 200);
      assert.deepEqual(
        sentToTopic.map((m) => m.text),
        ["Customer: lostNote"],
        "redelivered /human note must be posted to staff topic when handoff did not post a summary",
      );
      assert.deepEqual(sentToChat, [{ chatId: 5001, text: "Connecting you to support." }]);
      const noteRows = sql.all(
        "SELECT id FROM chat_messages WHERE session_id = ? AND role = 'user' AND content = 'lostNote'", tgSessionId
      );
      assert.equal(noteRows.length, 1);

      // Subsequent redelivery must be a no-op.
      const again = await post({
        update_id: 8103,
        message: { chat: { id: 5001, type: "private" }, from: { id: 5001, is_bot: false }, text: "/human lostNote" },
      });
      assert.equal(again.statusCode, 200);
      assert.equal(sentToTopic.length, 1);
      assert.equal(sentToChat.length, 1);
    });

    // Re-review defect 3: web session in AI mode, staff sends message, SSE published, finishInbound fails,
    // then /close; redelivery of the old staff reply must NOT replay stale mode=human event.
    await t.test("re-review defect 3: web staff reply recovery after /close never replays stale mode=human event", async () => {
      const webSessionId = "33333333-3333-4333-8333-333333333333";
      const webThreadId = 950;
      sql.run(
        "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread) VALUES (?, 'web', 'en', 'ai', ?)", webSessionId, `-100850:${webThreadId}`
      );

      const events: ChatEvent[] = [];
      const unsub = subscribe(webSessionId, (e) => events.push(e));
      try {
        failNextInboundFinish = true;
        const first = await post({
          update_id: 8201,
          message: {
            chat: { id: -100850, type: "supergroup" },
            message_thread_id: webThreadId,
            from: { id: 99, is_bot: false },
            text: "Web staff reply",
          },
        });
        assert.equal(first.statusCode, 200);
        assert.equal(sql.get("SELECT status FROM chat_telegram_inbound WHERE telegram_update_id = 8201")!.status, "pending");

        const closeRes = await post({
          update_id: 8202,
          message: {
            chat: { id: -100850, type: "supergroup" },
            message_thread_id: webThreadId,
            from: { id: 99, is_bot: false },
            text: "/close",
          },
        });
        assert.equal(closeRes.statusCode, 200);

        makeInboundDue(8201);
        const redeliver = await post({
          update_id: 8201,
          message: {
            chat: { id: -100850, type: "supergroup" },
            message_thread_id: webThreadId,
            from: { id: 99, is_bot: false },
            text: "Web staff reply",
          },
        });
        assert.equal(redeliver.statusCode, 200);

        const webSess = sql.get<{ mode: string }>(
          "SELECT mode FROM chat_sessions WHERE id = ?", webSessionId
        )!;
        assert.equal(webSess.mode, "ai");
        const modeEvents = events.filter((e) => e.type === "mode").map((e) => e.mode);
        assert.deepEqual(modeEvents, ["human", "ai"], "recovery after /close must not replay a stale mode=human event");
      } finally {
        unsub();
      }
    });

    // Re-review defect 4 (outbox): a multi-part staff message to a Telegram customer failing on part 2 is stored with
    // its delivery row (the webhook answers 200), waits in the outbox without telling staff, and resumes after part 1.
    await t.test("re-review defect 4: a staff reply failing on part 2 waits in the outbox and resumes after part 1", async () => {
      const p1 = "p".repeat(3000);
      const p2 = "q".repeat(2000);
      const longStaffText = `${p1}\n${p2}`;
      sentToChat.length = 0;
      sentToTopic.length = 0;
      failChatTextTarget = p2;
      failChatTextRemaining = 2;
      const update = {
        update_id: 8301,
        message: {
          chat: { id: -100850, type: "supergroup" },
          message_thread_id: tgThreadId,
          from: { id: 99, is_bot: false },
          text: longStaffText,
        },
      };

      assert.equal((await post(update)).statusCode, 200);
      await deliverNow();
      assert.deepEqual(sentToChat, [{ chatId: 5001, text: p1 }]);
      assert.equal(sentToTopic.length, 0, "a transient failure tells staff nothing");

      // A redelivered update stores nothing new; the outbox retry fails again and does not resend part 1.
      assert.equal((await post(update)).statusCode, 200);
      await deliverDue();
      assert.deepEqual(sentToChat, [{ chatId: 5001, text: p1 }], "retry must skip already-sent part 1");

      // The next retry sends only part 2.
      await deliverDue();
      assert.deepEqual(sentToChat, [{ chatId: 5001, text: p1 }, { chatId: 5001, text: p2 }]);
      const delivery = sql.get<{ status: string; sent_parts: number }>(
        `SELECT d.status, d.sent_parts FROM chat_deliveries d
         JOIN chat_telegram_agent_updates u ON u.message_id = d.message_id WHERE u.telegram_update_id = 8301`,
      )!;
      assert.deepEqual(delivery, { status: "sent", sent_parts: 2 });

      // A delivery after sent is a 200 no-op.
      assert.equal((await post(update)).statusCode, 200);
      await deliverDue();
      assert.equal(sentToChat.length, 2);
      const agentRows = sql.all("SELECT id FROM chat_messages WHERE role = 'agent' AND content = ?", longStaffText);
      assert.equal(agentRows.length, 1);
    });
  } finally {
    await app.close();
    resetTelegramChat();
  }
});

test("re-review round 2 defects 1-3: permanent vs transient errors, handoff dedup/stale thread, and failure notice accuracy", async (t) => {
  let nextTopicId = 900;
  let nextChatError: { status: number; error_code: number; description: string; parameters?: { retry_after?: number } } | null = null;
  let failNextTopicNotice = false;
  let failNextHandoffDone = false;
  let failNextInboundFinish = false;
  // runs once when the webhook next reads the rate-limit settings (after it read the session, before it stores anything)
  let onReadLimits: (() => Promise<void>) | null = null;
  // holds the next "not there" notice post in Telegram, so the session's later presence notices queue behind it
  let holdNotThereNotice: Promise<void> | null = null;
  let onNotThereNoticePaused: (() => void) | null = null;
  const sentToChat: Array<{ chatId: number | string; text: string }> = [];
  const sentToTopic: Array<{ threadId: number; text: string }> = [];

  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { chat_id?: number | string; message_thread_id?: number; text?: string };
    if (String(url).endsWith("/createForumTopic")) {
      return new Response(JSON.stringify({ ok: true, result: { message_thread_id: nextTopicId++ } }), { status: 200 });
    }
    const text = String(body.text ?? "");
    if (body.message_thread_id !== undefined) {
      if (holdNotThereNotice && text === "Offline") {
        const gate = holdNotThereNotice;
        holdNotThereNotice = null;
        onNotThereNoticePaused?.();
        onNotThereNoticePaused = null;
        await gate;
      }
      sentToTopic.push({ threadId: body.message_thread_id, text });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    if (nextChatError) {
      const err = nextChatError;
      nextChatError = null;
      return new Response(
        JSON.stringify({
          ok: false,
          error_code: err.error_code,
          description: err.description,
          ...(err.parameters ? { parameters: err.parameters } : {}),
        }),
        { status: err.status },
      );
    }
    sentToChat.push({ chatId: body.chat_id!, text });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
  });

  interceptStatements(t, (query) => {
    if (failNextHandoffDone && query.includes("SET kind = 'handoff_done'")) {
      failNextHandoffDone = false;
      throw new Error("Simulated markCustomerTelegramHandoffDone failure");
    }
    // the last step of handling an update, after the staff reply is stored: the update stays pending, so a redelivery handles it again
    if (failNextInboundFinish && query.includes("UPDATE chat_telegram_inbound SET status = 'done'")) {
      failNextInboundFinish = false;
      throw new Error("Simulated finishInbound failure");
    }
  });

  const realBot = createTelegramBot({ token: "test-token", chatId: "-100900" });
  const app = Fastify();
  try {
    resetDatabase();

    const turnPlugin: TurnPlugin = {
      locales: ["en"],
      async settings() {
        if (onReadLimits) {
          const hook = onReadLimits;
          onReadLimits = null;
          await hook();
        }
        return { ipDaily: 20, sessionDaily: 20, messageMinute: 10, handoffMinute: 5, idleMinutes: 30 };
      },
      languageOf(_text, siteLocale) { return siteLocale; },
      askedForPlace() { return false; },
      formatStored(content) { return content; },
      text: {
        connecting: { en: "Connecting you to support." },
        askContact: { en: "Phone?" },
        withoutHandoffAnnouncement: (text) => text,
      },
      rateLimit: { prefix: "tg-rereview2-test", timezoneOffsetMs: 0 },
      limitNotice: () => ({ code: "chat_rate_limit", message: "Slow down" }),
      contact: {},
      async beforeModel() { return { state: {} }; },
      keepsPendingAction() { return false; },
      async modelRequest() { return { system: "Test", tools: [] }; },
      selectCalls(_state, calls) { return calls; },
      async finalize(_turn, _state, draft) { return { text: draft.text, status: "complete", handoff: false }; },
      failureNote: () => "Failed",
    };

    const handoffPlugin: HandoffPlugin = {
      async handoffLabel() { return null; },
      staff: {
        languageName: { en: "English" },
        historyLine: (role, content) => `${role}: ${content}`,
        client: (channel) => channel ?? "web",
        heading: () => "Support handoff",
        source: { button: "Button", system: "System", customerRequest: "Customer request" },
        replyHint: "Reply here.",
        contact: (c) => `Contact: ${c}`,
        label: (l) => `Label: ${l}`,
        noteHasLabel: () => false,
        history: "History",
        noHistory: "(empty)",
        customer: (text) => `Customer: ${text}`,
        customerLocation: (p) => `Location: ${p.latitude},${p.longitude}`,
        presence: { left: "Left", back: "Back", notThere: "Offline", idle: (m) => `Idle ${m}m` },
      },
    };

    useChatRuntime({
      llm: {
        model: "fake-llm",
        async stream() {
          return (async function* () {
            yield { type: "text", text: "AI reply" };
            yield { type: "usage", prompt: 5, completion: 5 };
          })();
        },
        async json() { return { content: "{}", promptTokens: 0, completionTokens: 0 }; },
      },
      turn: turnPlugin,
      handoff: handoffPlugin,
      channel: telegramChannel,
    });
    resetTelegramChat();
    setTelegramChat({
      bot: realBot,
      webhookSecret: "rereview2-secret",
      supportChatId: "-100900",
      botTexts: {
        welcome: { en: "Welcome" },
        unsupported: { en: "Unsupported" },
        unavailable: { en: "Unavailable" },
        humanActive: { en: "Human active" },
        myLocation: { en: "My location" },
      },
    });
    await app.register(telegramWebhook);

    const post = (payload: Record<string, unknown>) => app.inject({
      method: "POST",
      url: "/telegram/webhook",
      headers: { "x-telegram-bot-api-secret-token": "rereview2-secret" },
      payload,
    });

    // Defect 1: a permanent Telegram error (403/400) ends a private reply or a staff delivery for good, with one staff
    // notice for the staff reply; a transient 429 waits for its retry_after in the outbox. The webhook always answers 200.
    await t.test("defect 1: permanent 403/400 errors are terminal while a transient 429 is retried by the outbox", async () => {
      // 1a. Private customer reply fails with permanent 400 chat not found -> terminal status, redelivery is no-op.
      sentToChat.length = 0;
      nextChatError = { status: 400, error_code: 400, description: "Bad Request: chat not found" };
      const privPerm = await post({
        update_id: 9101,
        message: { chat: { id: 6001, type: "private" }, from: { id: 6001, is_bot: false }, text: "/start" },
      });
      assert.equal(privPerm.statusCode, 200, "permanent 400 error on private reply must return 200");
      const privRow = sql.get<{ status: string }>(
        "SELECT status FROM chat_telegram_customer_updates WHERE telegram_update_id = 9101",
      )!;
      assert.equal(privRow.status, "failed");

      const privRedeliver = await post({
        update_id: 9101,
        message: { chat: { id: 6001, type: "private" }, from: { id: 6001, is_bot: false }, text: "/start" },
      });
      assert.equal(privRedeliver.statusCode, 200);
      assert.equal(sentToChat.length, 0, "redelivery of terminally failed private reply must not resend");

      // Switch 6001 to human so we can test staff-to-customer replies.
      const ho = await post({
        update_id: 9102,
        message: { chat: { id: 6001, type: "private" }, from: { id: 6001, is_bot: false }, text: "/human" },
      });
      assert.equal(ho.statusCode, 200);
      const sess = sql.get<{ id: string; handoff_thread: string }>(
        `SELECT s.id, s.handoff_thread FROM chat_sessions s
         JOIN chat_telegram_customers tc ON tc.session_id = s.id
         WHERE tc.telegram_chat_id = 6001`,
      )!;
      const threadId = Number(sess.handoff_thread.split(":")[1]);
      const staffUpdate = (id: number, text: string) => ({
        update_id: id,
        message: { chat: { id: -100900, type: "supergroup" }, message_thread_id: threadId, from: { id: 99, is_bot: false }, text },
      });
      const deliveryOf = async (text: string) => sql.get<{ status: string }>(
        "SELECT d.status FROM chat_deliveries d JOIN chat_messages m ON m.id = d.message_id WHERE m.content = ?", text
      )?.status;

      // 1b. Staff reply fails with permanent 403 bot blocked -> delivery failed, staff notified once.
      sentToChat.length = 0;
      sentToTopic.length = 0;
      nextChatError = { status: 403, error_code: 403, description: "Forbidden: bot was blocked by the user" };
      assert.equal((await post(staffUpdate(9103, "Blocked reply"))).statusCode, 200);
      await deliverNow();
      assert.equal(await deliveryOf("Blocked reply"), "failed");
      assert.deepEqual(sentToTopic.map((m) => m.text), ["The message was saved, but it could not be delivered to the customer."]);
      assert.equal((await post(staffUpdate(9103, "Blocked reply"))).statusCode, 200);
      await deliverDue();
      assert.equal(sentToChat.length, 0);
      assert.equal(sentToTopic.length, 1);

      // 1c. Transient 429 stays pending until its retry and is then delivered.
      sentToChat.length = 0;
      sentToTopic.length = 0;
      nextChatError = { status: 429, error_code: 429, description: "Too Many Requests: retry after 1", parameters: { retry_after: 1 } };
      assert.equal((await post(staffUpdate(9104, "Rate limited reply"))).statusCode, 200);
      await deliverNow();
      assert.equal(await deliveryOf("Rate limited reply"), "pending");
      const waiting = sql.get<{ waits: number }>(
        "SELECT d.next_attempt_at > ? AS waits FROM chat_deliveries d JOIN chat_messages m ON m.id = d.message_id WHERE m.content = 'Rate limited reply'",
        Date.now() + 500,
      )!;
      assert.equal(waiting.waits, 1, "a 429 waits for its retry_after");
      await deliverDue();
      assert.equal(await deliveryOf("Rate limited reply"), "sent");
      assert.deepEqual(sentToChat, [{ chatId: 6001, text: "Rate limited reply" }]);
      assert.equal(sentToTopic.length, 0);
    });

    // Defect 2a: handoff() posts summary with humanNote, then markCustomerTelegramHandoffDone fails ->
    // retry must recognize userMessageId was already covered in the summary and NOT forward the note again.
    await t.test("defect 2a: retry after markCustomerTelegramHandoffDone failure does not duplicate note already in handoff summary", async () => {
      sentToChat.length = 0;
      sentToTopic.length = 0;
      failNextHandoffDone = true;
      const first = await post({
        update_id: 9201,
        message: { chat: { id: 6002, type: "private" }, from: { id: 6002, is_bot: false }, text: "/human coveredNote" },
      });
      assert.equal(first.statusCode, 200);
      assert.equal(sentToTopic.length, 1);
      assert.match(sentToTopic[0].text, /user: coveredNote/);

      makeInboundDue(9201);
      const retry = await post({
        update_id: 9201,
        message: { chat: { id: 6002, type: "private" }, from: { id: 6002, is_bot: false }, text: "/human coveredNote" },
      });
      assert.equal(retry.statusCode, 200);
      assert.equal(sentToTopic.length, 1, "note already covered by handoff summary must not be forwarded a second time");
      assert.deepEqual(sentToChat, [{ chatId: 6002, text: "Connecting you to support." }]);
    });

    // Defect 2b: concurrent handoff() opens a new topic after session was initially read with handoff_thread=NULL
    // (before humanNote was stored) -> runHandoffCommand must re-read the live thread and forward humanNote cleanly.
    await t.test("defect 2b: concurrent handoff opening thread does not fail with stale null handoff_thread", async () => {
      sentToChat.length = 0;
      sentToTopic.length = 0;
      // the session was read with no thread; a concurrent handoff opens one before this update stores its note
      onReadLimits = async () => {
        const s = sql.get<{ session_id: string }>(
          "SELECT session_id FROM chat_telegram_customers WHERE telegram_chat_id = 6003",
        )!;
        await handoff(s.session_id);
      };

      const res = await post({
        update_id: 9202,
        message: { chat: { id: 6003, type: "private" }, from: { id: 6003, is_bot: false }, text: "/human concurrentNote" },
      });
      assert.equal(res.statusCode, 200, "must re-read handoff_thread opened by concurrent handoff instead of throwing");
      assert.equal(sentToTopic.length, 2, "expected concurrent summary plus forwarded concurrentNote");
      assert.equal(sentToTopic[1].text, "Customer: concurrentNote");
      assert.deepEqual(sentToChat, [{ chatId: 6003, text: "Connecting you to support." }]);
    });

    // Defect 4 (epoch): closeFromTelegram and addAgentMessage must bump sessionEpoch when closing or reopening
    // so an in-flight stale "Back" presence notice is aborted after /close + reopen, and pending redelivery does not bump again.
    await t.test("defect 4: closeFromTelegram and addAgentMessage bump sessionEpoch so stale Back notice is suppressed and redelivery does not re-bump", async () => {
      const webId = "44444444-4444-4444-8444-444444444444";
      const webThread = 960;
      sql.run(
        "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since, away_notice) VALUES (?, 'web', 'en', 'human', ?, ?, 'left')",
        webId, `-100900:${webThread}`, Date.now() - 5 * 60_000,
      );

      let releaseSelect!: () => void;
      holdNotThereNotice = new Promise<void>((r) => { releaseSelect = r; });
      const noticePaused = new Promise<void>((r) => { onNotThereNoticePaused = r; });
      sentToTopic.length = 0;

      try {
        const epochStart = sessionEpoch(webId);
        // the session's "not there" notice waits in Telegram, so the "Back" notice of this episode waits behind it
        void agentReplied(webId);
        await noticePaused;
        streamOpened(webId);

        // Staff closes the session via /close -> must bump sessionEpoch once.
        const closeRes = await post({
          update_id: 9401,
          message: {
            chat: { id: -100900, type: "supergroup" },
            message_thread_id: webThread,
            from: { id: 99, is_bot: false },
            text: "/close",
          },
        });
        assert.equal(closeRes.statusCode, 200);
        const epochAfterClose = sessionEpoch(webId);
        assert.ok(epochAfterClose > epochStart, "closeFromTelegram must bump sessionEpoch when closing");

        // Redelivering /close is a no-op and must not bump again.
        const closeRetry = await post({
          update_id: 9401,
          message: {
            chat: { id: -100900, type: "supergroup" },
            message_thread_id: webThread,
            from: { id: 99, is_bot: false },
            text: "/close",
          },
        });
        assert.equal(closeRetry.statusCode, 200);
        assert.equal(sessionEpoch(webId), epochAfterClose, "no-op closeFromTelegram must not bump sessionEpoch");

        // Staff reply reopens session (with finishInbound failing once so update stays pending) -> must bump once.
        failNextInboundFinish = true;
        const reopenFirst = await post({
          update_id: 9402,
          message: {
            chat: { id: -100900, type: "supergroup" },
            message_thread_id: webThread,
            from: { id: 99, is_bot: false },
            text: "Reopen web session",
          },
        });
        assert.equal(reopenFirst.statusCode, 200);
        assert.equal(sql.get("SELECT status FROM chat_telegram_inbound WHERE telegram_update_id = 9402")!.status, "pending");
        const epochAfterReopen = sessionEpoch(webId);
        assert.ok(epochAfterReopen > epochAfterClose, "addAgentMessage must bump sessionEpoch when reopening");

        // Redelivering the pending staff update must NOT bump sessionEpoch again.
        makeInboundDue(9402);
        const reopenRetry = await post({
          update_id: 9402,
          message: {
            chat: { id: -100900, type: "supergroup" },
            message_thread_id: webThread,
            from: { id: 99, is_bot: false },
            text: "Reopen web session",
          },
        });
        assert.equal(reopenRetry.statusCode, 200);
        assert.equal(sessionEpoch(webId), epochAfterReopen, "redelivered pending staff update must not bump sessionEpoch again");

        // Release the earlier "Back" SELECT: because epoch advanced, stale "Back" must NOT be posted.
        releaseSelect();
        await stopPresence();
        assert.equal(
          sentToTopic.some((m) => m.threadId === webThread && m.text === "Back"),
          false,
          "stale Back notice from prior episode must not be posted after /close + reopen",
        );
      } finally {
        releaseSelect();
        streamClosed(webId);
        await stopPresence();
      }
    });
  } finally {
    await app.close();
    resetTelegramChat();
  }
});

test("re-review round 3 defects 1-2: 401/404 retryability and concurrent failure notice deduplication", async (t) => {
  let nextTopicId = 970;
  const chatErrorQueue: Array<{ status: number; error_code: number; description: string }> = [];
  let holdNoticeGate: Promise<void> | null = null;
  let onNoticeStarted: (() => void) | null = null;
  const sentToChat: Array<{ chatId: number | string; text: string }> = [];
  const sentToTopic: Array<{ threadId: number; text: string }> = [];

  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { chat_id?: number | string; message_thread_id?: number; text?: string };
    if (String(url).endsWith("/createForumTopic")) {
      return new Response(JSON.stringify({ ok: true, result: { message_thread_id: nextTopicId++ } }), { status: 200 });
    }
    const text = String(body.text ?? "");
    if (body.message_thread_id !== undefined) {
      sentToTopic.push({ threadId: body.message_thread_id, text });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    const nextErr = chatErrorQueue.shift();
    if (nextErr) {
      return new Response(
        JSON.stringify({ ok: false, error_code: nextErr.error_code, description: nextErr.description }),
        { status: nextErr.status },
      );
    }
    sentToChat.push({ chatId: body.chat_id!, text });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
  });

  const realBot = createTelegramBot({ token: "test-token", chatId: "-100970" });
  const app = Fastify();
  try {
    resetDatabase();

    const turnPlugin: TurnPlugin = {
      locales: ["en"],
      async settings() { return { ipDaily: 20, sessionDaily: 20, messageMinute: 10, handoffMinute: 5, idleMinutes: 30 }; },
      languageOf(_text, siteLocale) { return siteLocale; },
      askedForPlace() { return false; },
      formatStored(content) { return content; },
      text: {
        connecting: { en: "Connecting you to support." },
        askContact: { en: "Phone?" },
        withoutHandoffAnnouncement: (text) => text,
      },
      rateLimit: { prefix: "tg-rereview3-test", timezoneOffsetMs: 0 },
      limitNotice: () => ({ code: "chat_rate_limit", message: "Slow down" }),
      contact: {},
      async beforeModel() { return { state: {} }; },
      keepsPendingAction() { return false; },
      async modelRequest() { return { system: "Test", tools: [] }; },
      selectCalls(_state, calls) { return calls; },
      async finalize(_turn, _state, draft) { return { text: draft.text, status: "complete", handoff: false }; },
      failureNote: () => "Failed",
    };

    const handoffPlugin: HandoffPlugin = {
      async handoffLabel() { return null; },
      staff: {
        languageName: { en: "English" },
        historyLine: (role, content) => `${role}: ${content}`,
        client: (channel) => channel ?? "web",
        heading: () => "Support handoff",
        source: { button: "Button", system: "System", customerRequest: "Customer request" },
        replyHint: "Reply here.",
        contact: (c) => `Contact: ${c}`,
        label: (l) => `Label: ${l}`,
        noteHasLabel: () => false,
        history: "History",
        noHistory: "(empty)",
        customer: (text) => `Customer: ${text}`,
        customerLocation: (p) => `Location: ${p.latitude},${p.longitude}`,
        presence: { left: "Left", back: "Back", notThere: "Offline", idle: (m) => `Idle ${m}m` },
      },
    };

    useChatRuntime({
      llm: {
        model: "fake-llm",
        async stream() {
          return (async function* () {
            yield { type: "text", text: "AI reply" };
            yield { type: "usage", prompt: 5, completion: 5 };
          })();
        },
        async json() { return { content: "{}", promptTokens: 0, completionTokens: 0 }; },
      },
      turn: turnPlugin,
      handoff: handoffPlugin,
      channel: telegramChannel,
    });
    resetTelegramChat();
    setTelegramChat({
      bot: realBot,
      webhookSecret: "rereview3-secret",
      supportChatId: "-100970",
      botTexts: {
        welcome: { en: "Welcome" },
        unsupported: { en: "Unsupported" },
        unavailable: { en: "Unavailable" },
        humanActive: { en: "Human active" },
        myLocation: { en: "My location" },
      },
    });
    await app.register(telegramWebhook);

    const post = (payload: Record<string, unknown>) => app.inject({
      method: "POST",
      url: "/telegram/webhook",
      headers: { "x-telegram-bot-api-secret-token": "rereview3-secret" },
      payload,
    });

    // Defect 1: 401/404 (wrong or rotated bot token) are retryable: the private update is retried from its stored copy
    // and the staff reply waits in the outbox, never dropped as failed.
    await t.test("round 3 defect 1: 401 and 404 bot token errors stay retryable instead of marking failed", async () => {
      sentToChat.length = 0;
      chatErrorQueue.push({ status: 401, error_code: 401, description: "Unauthorized" });
      const start = { update_id: 9501, message: { chat: { id: 7001, type: "private" }, from: { id: 7001, is_bot: false }, text: "/start" } };
      assert.equal((await post(start)).statusCode, 200, "a failed handling still answers 200");
      const privRow = sql.get<{ status: string }>(
        "SELECT status FROM chat_telegram_customer_updates WHERE telegram_update_id = 9501",
      )!;
      assert.equal(privRow.status, "processing", "401 must keep private update in processing, not failed");
      const stored = sql.get<{ status: string; last_error: string }>(
        "SELECT status, last_error FROM chat_telegram_inbound WHERE telegram_update_id = 9501",
      )!;
      assert.equal(stored.status, "pending");
      assert.match(stored.last_error, /Unauthorized/);

      await retryStoredUpdates();
      assert.deepEqual(sentToChat, [{ chatId: 7001, text: "Welcome" }]);
      const done = sql.get<{ status: string }>("SELECT status FROM chat_telegram_inbound WHERE telegram_update_id = 9501")!;
      assert.equal(done.status, "done");
      // the same update again (a late redelivery or a sweeper pass) is handled once only
      assert.equal((await post(start)).statusCode, 200);
      await retryStoredUpdates();
      assert.deepEqual(sentToChat, [{ chatId: 7001, text: "Welcome" }]);

      // an update that still fails after 24 h is given up, with an inbound_failed event
      chatErrorQueue.push({ status: 503, error_code: 503, description: "Service Unavailable" }, { status: 503, error_code: 503, description: "Service Unavailable" });
      const late = { update_id: 9599, message: { chat: { id: 7009, type: "private" }, from: { id: 7009, is_bot: false }, text: "/start" } };
      assert.equal((await post(late)).statusCode, 200);
      sql.run("UPDATE chat_telegram_inbound SET created_at = ? WHERE telegram_update_id = 9599", Date.now() - 25 * 3_600_000);
      await retryStoredUpdates();
      const gaveUp = sql.get<{ status: string }>("SELECT status FROM chat_telegram_inbound WHERE telegram_update_id = 9599")!;
      assert.equal(gaveUp.status, "failed");
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(chatEvents.some((e) => e.type === "inbound_failed" && e.updateId === "9599" && e.channel === "telegram"));
      sentToChat.length = 0;

      // Hand off 7001 to human so we can test staff-to-customer 404.
      assert.equal((await post({ update_id: 9502, message: { chat: { id: 7001, type: "private" }, from: { id: 7001, is_bot: false }, text: "/human" } })).statusCode, 200);
      const sess = sql.get<{ handoff_thread: string }>(
        `SELECT s.handoff_thread FROM chat_sessions s
         JOIN chat_telegram_customers tc ON tc.session_id = s.id
         WHERE tc.telegram_chat_id = 7001`,
      )!;
      const threadId = Number(sess.handoff_thread.split(":")[1]);

      sentToChat.length = 0;
      chatErrorQueue.push({ status: 404, error_code: 404, description: "Not Found" });
      const staff404 = await post({
        update_id: 9503,
        message: { chat: { id: -100970, type: "supergroup" }, message_thread_id: threadId, from: { id: 99, is_bot: false }, text: "Reply during token rotation" },
      });
      assert.equal(staff404.statusCode, 200);
      await deliverNow();
      const status = async () => sql.get<{ status: string }>(
        "SELECT d.status FROM chat_deliveries d JOIN chat_messages m ON m.id = d.message_id WHERE m.content = 'Reply during token rotation'",
      )!.status;
      assert.equal(await status(), "pending", "404 must keep the delivery pending, not failed");
      await deliverDue();
      assert.equal(await status(), "sent");
      assert.deepEqual(sentToChat, [{ chatId: 7001, text: "Reply during token rotation" }]);
    });

    // Defect 2: a customer that cannot be reached never holds up the support group: staff updates are stored and
    // answered 200 at once, the same update_id (concurrent or later) is handled once, and the replies go out in order
    // once the customer is reachable again.
    await t.test("round 3 defect 2: failing customer delivery never holds up the support group and duplicate updates are handled once", async () => {
      chatErrorQueue.length = 0;
      assert.equal((await post({ update_id: 9504, message: { chat: { id: 7002, type: "private" }, from: { id: 7002, is_bot: false }, text: "/human" } })).statusCode, 200);
      const sess = sql.get<{ handoff_thread: string }>(
        `SELECT s.handoff_thread FROM chat_sessions s
         JOIN chat_telegram_customers tc ON tc.session_id = s.id
         WHERE tc.telegram_chat_id = 7002`,
      )!;
      const threadId = Number(sess.handoff_thread.split(":")[1]);
      const staffUpdate = (id: number, text: string) => ({
        update_id: id,
        message: { chat: { id: -100970, type: "supergroup" }, message_thread_id: threadId, from: { id: 99, is_bot: false }, text },
      });
      sentToChat.length = 0;
      for (let i = 0; i < 20; i++) chatErrorQueue.push({ status: 503, error_code: 503, description: "Service Unavailable" });

      const [first, duplicate] = await Promise.all([post(staffUpdate(9505, "First reply")), post(staffUpdate(9505, "First reply"))]);
      assert.equal(first.statusCode, 200);
      assert.equal(duplicate.statusCode, 200);
      await deliverNow();
      const started = Date.now();
      const next = await post(staffUpdate(9506, "Second reply"));
      assert.equal(next.statusCode, 200);
      assert.ok(Date.now() - started < 2000, "the next support-group update is handled without waiting for the customer");
      assert.equal((await post(staffUpdate(9505, "First reply"))).statusCode, 200);

      const rows = sql.all(
        `SELECT m.content, d.status FROM chat_messages m JOIN chat_deliveries d ON d.message_id = m.id
         WHERE m.role = 'agent' AND m.content IN ('First reply', 'Second reply') ORDER BY m.id`,
      );
      assert.deepEqual(rows.map((r) => [r.content, r.status]), [["First reply", "pending"], ["Second reply", "pending"]]);
      assert.equal(sentToChat.length, 0);

      chatErrorQueue.length = 0;
      await deliverDue();
      await deliverDue();
      assert.deepEqual(sentToChat, [{ chatId: 7002, text: "First reply" }, { chatId: 7002, text: "Second reply" }]);
    });
  } finally {
    await app.close();
    resetTelegramChat();
  }
});
