// Test-only compatibility layer: one Chat per test process whose dependencies delegate to a swappable fixture,
// plus the global-style Telegram settings the tests were written against. The chat stores its data in a temporary
// SQLite file that is removed when the test file ends.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, type TestContext } from "node:test";
import { createChat } from "@n2ns/aidesk-core";
import { chatContext } from "@n2ns/aidesk-core/internal";
import { webChannel } from "@n2ns/aidesk-web";

type SqlParam = Parameters<ReturnType<typeof chatContext>["db"]["run"]>[1];

// aidesk-web keeps its internals under this symbol for tests; it is not part of the public exports
const WEB_INTERNALS = Symbol.for("n2n-aidesk.web-internals");
import { telegramChannel as createTelegramChannel, telegramCustomerChannel, TELEGRAM_AGENT } from "../dist/channel.js";
import { TELEGRAM_MIGRATIONS } from "../dist/migrations.js";
import { resolveTelegramSettings, type ResolvedTelegramChatSettings, type TelegramChatSettings } from "../dist/settings.js";
import { purgeTelegramRecords } from "../dist/purge.js";
import { TELEGRAM_WEBHOOK_RETRY, webhookFor as createTelegramWebhook } from "../dist/webhook-plugin.js";

type Runtime = { llm?: any; turn?: any; handoff?: any; channel?: any };
const runtimeFixture: Runtime = {};

export function useChatRuntime(runtime: Runtime) {
  for (const key of Object.keys(runtimeFixture) as (keyof Runtime)[]) delete runtimeFixture[key];
  Object.assign(runtimeFixture, runtime);
}

const delegate = (key: keyof Runtime) => new Proxy({}, {
  get: (_target, prop) => {
    const value = (runtimeFixture[key] as any)?.[prop];
    return typeof value === "function" ? value.bind(runtimeFixture[key]) : value;
  },
});

// what the shared chat reported through onEvent
export const chatEvents: { type: string; [key: string]: unknown }[] = [];

const databaseDir = mkdtempSync(join(tmpdir(), "n2n-aidesk-test-"));

export const chat = createChat({
  databasePath: join(databaseDir, "chat.db"),
  migrations: [TELEGRAM_MIGRATIONS],
  llm: delegate("llm") as any,
  turn: delegate("turn") as any,
  handoff: delegate("handoff") as any,
  agent: () => delegate("channel") as any,
  onEvent: (event) => { chatEvents.push(event); },
  customers: [
    webChannel(),
    telegramCustomerChannel({ bot: { sendToChat: (...args: any[]) => (telegramChat().bot.sendToChat as any)(...args) } }),
  ],
});
export const ctx = chatContext(chat);

after(async () => {
  await chat.stop();
  rmSync(databaseDir, { recursive: true, force: true });
});

// Empties every table, for the tests that relied on a fresh schema.
export function resetDatabase() {
  ctx.db.transaction(() => {
    for (const table of [
      "chat_telegram_inbound", "chat_telegram_customer_updates", "chat_telegram_agent_updates", "chat_telegram_closes",
      "chat_telegram_rejections", "chat_telegram_customers", "chat_deliveries", "chat_messages", "chat_sessions",
    ]) ctx.db.run(`DELETE FROM ${table}`);
    ctx.db.run("DELETE FROM sqlite_sequence");
  });
}

// The test's own SQL on the chat's database; rows are plain objects so they compare with assert.deepEqual.
export const sql = {
  all: <R = Record<string, any>>(query: string, ...params: SqlParam[]) => ctx.db.all<R>(query, ...params).map((row) => ({ ...row }) as R),
  get: <R = Record<string, any>>(query: string, ...params: SqlParam[]) => {
    const row = ctx.db.get<R>(query, ...params);
    return row && ({ ...row } as R);
  },
  run: (query: string, ...params: SqlParam[]) => ctx.db.run(query, ...params),
};

// Calls check before every statement the chat runs during the test; a check that throws makes that statement fail.
export function interceptStatements(t: TestContext, check: (query: string, params: SqlParam[]) => void) {
  for (const method of ["all", "get", "run"] as const) {
    const original = ctx.db[method].bind(ctx.db) as (query: string, ...params: SqlParam[]) => any;
    t.mock.method(ctx.db, method, (query: string, ...params: SqlParam[]) => {
      check(query, params);
      return original(query, ...params);
    });
  }
}

// Sends the staff replies waiting in the outbox now (rows whose retry is not due yet stay).
export async function deliverNow() {
  ctx.outbox.start();
  await ctx.outbox.drained();
  await ctx.outbox.stop();
}

// Makes every pending outbox row due and sends it.
export async function deliverDue() {
  ctx.db.run("UPDATE chat_deliveries SET next_attempt_at = ? WHERE status = 'pending'", Date.now());
  await deliverNow();
}

let lastWebhook: any;
// Retries the stored webhook updates whose handling failed, as the sweeper does when their backoff is over.
export async function retryStoredUpdates() {
  ctx.db.run("UPDATE chat_telegram_inbound SET next_attempt_at = ? WHERE status = 'pending'", Date.now());
  await lastWebhook?.[TELEGRAM_WEBHOOK_RETRY]();
}
const web = (ctx.customers.get("web") as any)[WEB_INTERNALS] as { presence: any };
export const { subscribe } = ctx.live;
export const { handoff } = ctx.handoffs;
export const { agentReplied, streamClosed, streamOpened } = web.presence;
export async function stopPresence() {
  await web.presence.stop();
  await ctx.idle.stop();
}
export const { sessionEpoch } = ctx.queue;

let registered: TelegramChatSettings | undefined;
let resolved: ResolvedTelegramChatSettings | undefined;

// Validates like the old registration: against the chat's locales when they are known, otherwise when the webhook starts.
export function setTelegramChat(settings: TelegramChatSettings) {
  if (registered !== undefined) {
    if (settings === registered) return;
    throw new Error("Telegram chat settings are already registered");
  }
  const locales = runtimeFixture.turn?.locales;
  resolved = resolveTelegramSettings(settings, Array.isArray(locales) ? locales : Object.keys(settings.botTexts?.welcome ?? {}));
  registered = settings;
}

export function resetTelegramChat() {
  registered = undefined;
  resolved = undefined;
}

export function telegramChat(): ResolvedTelegramChatSettings {
  if (!resolved) throw new Error("The Telegram chat settings are not registered");
  return resolved;
}

export function resetWebhookReminders() {}

// The webhook of the shared chat with the settings registered when Fastify loads it.
export const telegramWebhook = async (app: any) => {
  if (!registered) throw new Error("The Telegram chat settings are not registered");
  const { bot } = registered;
  lastWebhook = createTelegramWebhook(chat, {
    ...registered,
    bot: { ...bot, call: async <T>(method: string, params: Record<string, unknown>, signal?: AbortSignal) =>
      method === "getMe" ? { username: "DeskBot" } as T : bot.call<T>(method, params, signal) },
  });
  await app.register(lastWebhook);
};

// The support-group channel bound to the registered bot, looked up on every call.
const channelFor = () => createTelegramChannel({ bot: telegramChat().bot, supportChatId: telegramChat().supportChatId! })(chat);
export const telegramChannel = {
  [TELEGRAM_AGENT]: true,
  maxTitleLength: 128,
  openThread: (title: string) => channelFor().openThread(title),
  renameThread: (thread: string, title: string) => channelFor().renameThread(thread, title),
  post: (thread: string, text: string) => channelFor().post(thread, text),
  postLocation: (thread: string, place: any) => channelFor().postLocation(thread, place),
};

export const purgeTelegramUpdates = () => purgeTelegramRecords(ctx.db, 365);
