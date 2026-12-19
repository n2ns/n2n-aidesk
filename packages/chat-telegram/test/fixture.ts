// Test-only compatibility layer: one Chat per test process whose dependencies delegate to a swappable fixture,
// plus the global-style Telegram settings the tests were written against.
import { createChat } from "@n2ns/chat-core";
import { chatContext } from "@n2ns/chat-core/internal";
import { WEB_INTERNALS, webChannel } from "@n2ns/chat-web";
import type { ChatDb } from "@n2ns/chat-core/types";
import { telegramChannel as createTelegramChannel, TELEGRAM_AGENT } from "../dist/channel.js";
import { resolveTelegramSettings, type ResolvedTelegramChatSettings, type TelegramChatSettings } from "../dist/settings.js";
import { createTelegramStore } from "../dist/store.js";
import { telegramWebhook as createTelegramWebhook } from "../dist/webhook.js";

type Runtime = { db?: any; redis?: any; llm?: any; turn?: any; handoff?: any; channel?: any };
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
const db = {
  query: (text: string, values?: unknown[]) => runtimeFixture.db.query(text, values),
  connect: () => runtimeFixture.db.connect(),
} as ChatDb;

export const chat = createChat({
  db,
  redis: delegate("redis") as any,
  llm: delegate("llm") as any,
  turn: delegate("turn") as any,
  handoff: delegate("handoff") as any,
  agent: () => delegate("channel") as any,
  customers: [webChannel()],
});
export const ctx = chatContext(chat);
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
  await app.register(createTelegramWebhook(chat, registered));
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

const storeFor = (target: any) => createTelegramStore(target, { bumpSessionEpoch: ctx.queue.bumpSessionEpoch, emit: ctx.emit });
export const addAgentMessage = (...args: Parameters<ReturnType<typeof createTelegramStore>["addAgentMessage"]>) =>
  storeFor(db).addAgentMessage(...args);
export const purgeTelegramUpdates = (target: any = db) => storeFor(target).purgeTelegramUpdates(365);
