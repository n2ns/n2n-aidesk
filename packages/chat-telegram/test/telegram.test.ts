import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { setChatRuntime } from "@n2ns/chat-core/runtime";
import type { ChatRuntime } from "@n2ns/chat-core/types";
import { createTelegramBot } from "../dist/bot.js";
import { telegramChannel } from "../dist/channel.js";
import { DEFAULT_TELEGRAM_NOTICES, setTelegramChat, telegramChat, type TelegramBotTexts } from "../dist/settings.js";
import { purgeTelegramUpdates } from "../dist/store.js";
import { resetWebhookReminders, telegramWebhook } from "../dist/webhook.js";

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

  await bot.sendLocationToTopic(77, 48.8566, 2.3522, 50);
  await bot.sendLocationToTopic(77, 48.8566, 2.3522, 2000);
  assert.equal(calls[3].body.horizontal_accuracy, 50);
  assert.equal("horizontal_accuracy" in calls[4].body, false);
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

  setTelegramChat({
    bot: fakeBot,
    webhookSecret: "secret-123",
    supportChatId: "-100999",
    botTexts: customBotTexts,
  });
  assert.deepEqual(telegramChat().notices, DEFAULT_TELEGRAM_NOTICES);
  assert.deepEqual(telegramChat().botTexts, customBotTexts);
  for (const text of Object.values(DEFAULT_TELEGRAM_NOTICES)) {
    assert.equal(/[\u4e00-\u9fff\u1780-\u17ff]/.test(text), false, `default notice must be neutral English: ${text}`);
  }
  assert.equal(await telegramChannel.openThread("Topic"), "42");
  await telegramChannel.post("42", "Hello");
  assert.deepEqual(sentToTopic, [{ threadId: 42, text: "Hello" }]);

  resetWebhookReminders();
  setTelegramChat({
    bot: fakeBot,
    webhookSecret: "secret-123",
    supportChatId: "-100999",
    botTexts: customBotTexts,
    notices: { mainAreaReminder: "Custom reminder: reply inside the topic." },
  });
  assert.equal(telegramChat().notices.mainAreaReminder, "Custom reminder: reply inside the topic.");
  assert.equal(telegramChat().notices.closed, DEFAULT_TELEGRAM_NOTICES.closed);
  assert.equal(telegramChat().botTexts.welcome.en, "Welcome from custom Telegram settings!");
  assert.equal(telegramChat().botTexts.unsupported.fr, "Text or location only (fr).");

  setChatRuntime({
    db: {
      async query(sql: string) {
        if (sql.includes("FROM chat_sessions s JOIN chat_telegram_customers")) {
          return { rows: [], rowCount: 0, command: "", oid: 0, fields: [] };
        }
        if (sql.includes("UPDATE chat_sessions s")) {
          return { rows: [], rowCount: 0, command: "", oid: 0, fields: [] };
        }
        if (sql.includes("INSERT INTO chat_sessions")) {
          return {
            rows: [{
              id: "11111111-1111-4111-8111-111111111111",
              channel: "telegram",
              locale: "en",
              mode: "ai",
              handoff_thread: null,
              telegram_chat_id: 777,
              shared_location: null,
              draft_version: null,
              customer_contact: null,
              pending_handoff: null,
              last_message_at: new Date(),
            }],
            rowCount: 1,
            command: "",
            oid: 0,
            fields: [],
          };
        }
        if (sql.includes("INSERT INTO chat_telegram_customer_updates")) {
          return { rows: [], rowCount: 1, command: "", oid: 0, fields: [] };
        }
        return { rows: [], rowCount: 0, command: "", oid: 0, fields: [] };
      },
    },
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
  }
});

test("a first private /start picks the site language that matches the Telegram language code", async () => {
  const sent: { chatId: number | string; text: string }[] = [];
  const bot = { ...createTelegramBot({ token: "t", chatId: "-1" }), sendToChat: async (chatId: number | string, text: string) => { sent.push({ chatId, text }); } };
  const texts = { en: "Hello", fr: "Hi (fr)" };
  setTelegramChat({
    bot, webhookSecret: "secret-fr", supportChatId: "-1",
    botTexts: { welcome: texts, unsupported: texts, unavailable: texts, humanActive: texts, myLocation: texts },
  });
  const empty = { rows: [], rowCount: 0, command: "", oid: 0, fields: [] };
  setChatRuntime({
    db: {
      async query(sql: string) {
        if (sql.includes("INSERT INTO chat_sessions")) {
          return { ...empty, rowCount: 1, rows: [{ id: "22222222-2222-4222-8222-222222222222", channel: "telegram", locale: "fr", mode: "ai",
            handoff_thread: null, telegram_chat_id: 888, shared_location: null, draft_version: null, customer_contact: null,
            pending_handoff: null, last_message_at: new Date() }] };
        }
        if (sql.includes("INSERT INTO chat_telegram_customer_updates")) return { ...empty, rowCount: 1 };
        return empty;
      },
    },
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
  }
});

test("telegram store reads the shared @n2ns/chat-core runtime singleton", async () => {
  const queries: string[] = [];
  setChatRuntime({
    db: {
      async query(text: string) {
        queries.push(text);
        return { rows: [], rowCount: 0, command: "", oid: 0, fields: [] };
      },
    },
  } as unknown as ChatRuntime);

  await purgeTelegramUpdates();
  assert.equal(queries.length, 1);
  assert.match(queries[0], /chat_telegram_customer_updates/);
});
