// Test-only compatibility layer: one Chat per test process whose dependencies delegate to a swappable fixture,
// plus the global-style Telegram settings the tests were written against.
import { createChat } from "@n2ns/chat-core";
import { chatContext } from "@n2ns/chat-core/internal";
import { webChannel } from "@n2ns/chat-web";

// chat-web keeps its internals under this symbol for tests; it is not part of the public exports
const WEB_INTERNALS = Symbol.for("n2n-chat.web-internals");
import type { ChatDb } from "@n2ns/chat-core/types";
import { telegramChannel as createTelegramChannel, telegramCustomerChannel, TELEGRAM_AGENT } from "../dist/channel.js";
import { resolveTelegramSettings, type ResolvedTelegramChatSettings, type TelegramChatSettings } from "../dist/settings.js";
import { purgeTelegramRecords } from "../dist/purge.js";
import { TELEGRAM_WEBHOOK_RETRY, webhookFor as createTelegramWebhook } from "../dist/webhook-plugin.js";

type Runtime = { db?: any; redis?: any; llm?: any; turn?: any; handoff?: any; channel?: any };
const runtimeFixture: Runtime = {};

export function useChatRuntime(runtime: Runtime) {
  for (const key of Object.keys(runtimeFixture) as (keyof Runtime)[]) delete runtimeFixture[key];
  Object.assign(runtimeFixture, runtime);
  if (runtime.db && typeof runtime.db.connect !== "function") runtimeFixture.db = withMemoryInbound(runtime.db);
}

// Fake databases of the unit tests know nothing of chat_telegram_inbound: keep its rows in memory.
function withMemoryInbound(fake: { query(text: string, values?: unknown[]): Promise<any> }) {
  const rows = new Map<number, { payload: unknown; status: string; attempts: number; locked: boolean }>();
  return {
    ...fake,
    async query(text: string, values: unknown[] = []) {
      if (!text.includes("chat_telegram_inbound") || text.startsWith("DELETE")) return fake.query(text, values);
      const id = Number(values[0]);
      if (text.startsWith("INSERT INTO chat_telegram_inbound")) {
        if (!rows.has(id)) rows.set(id, { payload: JSON.parse(String(values[1])), status: "pending", attempts: 0, locked: false });
        return { rows: [], rowCount: 1 };
      }
      const row = rows.get(id);
      if (text.includes("SET attempts = attempts + 1")) {
        if (!row || row.status !== "pending" || row.locked) return { rows: [], rowCount: 0 };
        row.attempts++;
        row.locked = true;
        return { rows: [{ payload: row.payload, attempts: row.attempts, age_ms: 0 }], rowCount: 1 };
      }
      if (text.includes("SET status = 'done'") && row) row.status = "done";
      if (text.includes("SET status = 'failed'") && row) row.status = "failed";
      if (row) row.locked = false;
      return { rows: [], rowCount: row ? 1 : 0 };
    },
  };
}

const delegate = (key: keyof Runtime) => new Proxy({}, {
  get: (_target, prop) => {
    const value = (runtimeFixture[key] as any)?.[prop];
    return typeof value === "function" ? value.bind(runtimeFixture[key]) : value;
  },
});
const db = {
  query: (text: string, values?: unknown[]) => runtimeFixture.db.query(text, values),
  connect: () => connectTo(runtimeFixture.db),
} as ChatDb;

// what the shared chat reported through onEvent
export const chatEvents: { type: string; [key: string]: unknown }[] = [];

// Fake databases of the unit tests have no connect(): hand out a client that runs on them and holds no real lock.
function connectTo(target: any) {
  if (typeof target?.connect === "function") return target.connect();
  return Promise.resolve({
    query: async (text: string, values?: unknown[]) =>
      /pg_(try_)?advisory_(un)?lock/.test(text) ? { rows: [{ ok: true, unlocked: true }], rowCount: 1 } : target.query(text, values),
    release() {},
  });
}

export const chat = createChat({
  db,
  redis: delegate("redis") as any,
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

// Sends the staff replies waiting in the outbox now (rows whose retry is not due yet stay).
export async function deliverNow() {
  ctx.outbox.start();
  await ctx.outbox.drained();
  await ctx.outbox.stop();
}

// Makes every pending outbox row due and sends it.
export async function deliverDue() {
  await ctx.db.query("UPDATE chat_deliveries SET next_attempt_at = now() WHERE status = 'pending'");
  await deliverNow();
}

let lastWebhook: any;
// Retries the stored webhook updates whose handling failed, as the sweeper does when their backoff is over.
export async function retryStoredUpdates() {
  await ctx.db.query("UPDATE chat_telegram_inbound SET next_attempt_at = now() WHERE status = 'pending'");
  await lastWebhook?.[TELEGRAM_WEBHOOK_RETRY]();
}
const web = (ctx.customers.get("web") as any)[WEB_INTERNALS] as { presence: any };
export const { subscribe } = ctx.live;
export const { handoff } = ctx.handoffs;
export const { streamClosed, streamOpened } = web.presence;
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
  lastWebhook = createTelegramWebhook(chat, registered);
  await app.register(lastWebhook);
};

// The support-group channel bound to the registered bot, looked up on every call.
const channelFor = () => createTelegramChannel({ bot: telegramChat().bot })(chat);
export const telegramChannel = {
  [TELEGRAM_AGENT]: true,
  maxTitleLength: 128,
  openThread: (title: string) => channelFor().openThread(title),
  renameThread: (thread: string, title: string) => channelFor().renameThread(thread, title),
  post: (thread: string, text: string) => channelFor().post(thread, text),
  postLocation: (thread: string, place: any) => channelFor().postLocation(thread, place),
};

export const purgeTelegramUpdates = (target: any = db) => purgeTelegramRecords(target, 365);
