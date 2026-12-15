import { chatRuntime } from "@n2ns/chat-core/runtime";
import type { TelegramBot } from "./bot.js";

// Operational notices sent inside the support group (forum topics and main area).
// Defaults are neutral English; host sites may override any subset via TelegramChatSettings.notices.
export type TelegramSupportNotices = {
  closed: string;
  humanNonText: string;
  closedNonText: string;
  reopenedWeb: string;
  reopenedTelegram: string;
  deliveryFailed: string;
  reopenedDeliveryFailed: string;
  anonymousAdminReminder: string;
  mainAreaReminder: string;
};

export const DEFAULT_TELEGRAM_NOTICES: Readonly<TelegramSupportNotices> = {
  closed: "Human support has ended. The AI assistant will handle future messages from this customer.",
  humanNonText: "Only text messages can be forwarded; the customer did not receive this message.",
  closedNonText: "Only text messages can be forwarded; the customer did not receive this message. Send a text reply to automatically reopen human support.",
  reopenedWeb: "Human support has been reopened. Your reply was saved and sent to the customer. Send /close to return to AI.",
  reopenedTelegram: "Human support has been reopened. Future messages will be handled by staff. Send /close to return to AI.",
  deliveryFailed: "The message was saved, but could not be delivered to the customer on Telegram (the customer may have blocked or stopped the bot).",
  reopenedDeliveryFailed: "Human support has been reopened (send /close to return to AI), and this message was saved, but it could not be delivered to the customer on Telegram (the customer may have blocked or stopped the bot).",
  anonymousAdminReminder: "This reply was sent as an anonymous admin and has been forwarded to the customer. Consider replying under your personal account so the team can see who is handling the conversation.",
  mainAreaReminder: "Please reply inside the customer's topic. Messages in the main group chat are not sent to customers.",
};

// Customer-facing texts sent by the private Telegram customer bot, keyed by locale.
export type TelegramBotTexts = Record<
  "welcome" | "unsupported" | "unavailable" | "humanActive" | "myLocation",
  Record<string, string>
>;

// The Telegram side of the chat: the bot, its support group id, the webhook secret, customer-facing private bot texts,
// and optional group notices, registered once at startup via setTelegramChat(), like the core runtime.
export type TelegramChatSettings = {
  bot: TelegramBot;
  webhookSecret: string;
  supportChatId: string;
  botTexts: TelegramBotTexts;
  notices?: Partial<TelegramSupportNotices>;
};

export type ResolvedTelegramChatSettings = Omit<TelegramChatSettings, "notices"> & {
  notices: TelegramSupportNotices;
};

function mergeNotices(overrides?: Partial<TelegramSupportNotices>): TelegramSupportNotices {
  if (!overrides) return { ...DEFAULT_TELEGRAM_NOTICES };
  const merged: TelegramSupportNotices = { ...DEFAULT_TELEGRAM_NOTICES };
  for (const key of Object.keys(DEFAULT_TELEGRAM_NOTICES) as (keyof TelegramSupportNotices)[]) {
    const value = overrides[key];
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

const BOT_TEXT_KEYS = ["welcome", "unsupported", "unavailable", "humanActive", "myLocation"] as const;
const REQUIRED_BOT_METHODS = [
  "call",
  "createTopic",
  "editTopic",
  "sendToTopic",
  "sendToChat",
  "sendLocationToTopic",
] as const;

function validateBot(bot: TelegramBot) {
  if (!bot || typeof bot !== "object") {
    throw new Error("Telegram bot must be provided");
  }
  for (const method of REQUIRED_BOT_METHODS) {
    if (typeof bot[method] !== "function") {
      throw new Error(`Telegram bot.${method} must be a function`);
    }
  }
}

function validateAndCloneBotTexts(texts: TelegramBotTexts): TelegramBotTexts {
  if (!texts || typeof texts !== "object") {
    throw new Error("Telegram botTexts must be provided");
  }
  const cloned = {} as TelegramBotTexts;
  for (const key of BOT_TEXT_KEYS) {
    const group = texts[key];
    if (!group || typeof group !== "object") {
      throw new Error(`Telegram botTexts.${key} must be a non-empty locale map`);
    }
    const entries = Object.entries(group);
    if (entries.length === 0) {
      throw new Error(`Telegram botTexts.${key} must define at least one locale`);
    }
    const copy: Record<string, string> = {};
    for (const [locale, value] of entries) {
      if (typeof value !== "string" || value.trim().length === 0) {
        throw new Error(`Telegram botTexts.${key}.${locale} must be a non-empty string`);
      }
      copy[locale] = value;
    }
    cloned[key] = copy;
  }
  return cloned;
}

function checkBotTextsCoverage(texts: TelegramBotTexts, locales: readonly string[]) {
  for (const key of BOT_TEXT_KEYS) {
    for (const locale of locales) {
      const value = texts[key]?.[locale];
      if (typeof value !== "string" || value.trim().length === 0) {
        throw new Error(`Telegram botTexts.${key} is missing a non-empty entry for locale "${locale}"`);
      }
    }
  }
}

let current: ResolvedTelegramChatSettings | undefined;
let registeredInput: TelegramChatSettings | undefined;

export function setTelegramChat(settings: TelegramChatSettings) {
  if (registeredInput !== undefined) {
    if (settings === registeredInput) return;
    throw new Error("Telegram chat settings are already registered");
  }
  validateBot(settings.bot);
  if (typeof settings.webhookSecret !== "string" || settings.webhookSecret.trim().length === 0) {
    throw new Error("Telegram webhookSecret must be a non-empty string");
  }
  if (typeof settings.supportChatId !== "string" || settings.supportChatId.trim().length === 0) {
    throw new Error("Telegram supportChatId must be a non-empty string");
  }
  const botTexts = validateAndCloneBotTexts(settings.botTexts);
  let locales: readonly string[] | undefined;
  try {
    const candidate = chatRuntime()?.turn?.locales;
    if (Array.isArray(candidate)) locales = candidate;
  } catch {
    // Core runtime is not registered yet; telegramWebhook validates locale coverage in Fastify onReady.
  }
  if (locales) {
    checkBotTextsCoverage(botTexts, locales);
  }
  registeredInput = settings;
  current = {
    bot: settings.bot,
    webhookSecret: settings.webhookSecret,
    supportChatId: settings.supportChatId,
    botTexts,
    notices: mergeNotices(settings.notices),
  };
}

// Clears registered Telegram chat settings (intended for tests).
export function resetTelegramChat() {
  current = undefined;
  registeredInput = undefined;
}

export function validateTelegramBotTextsForRuntime() {
  const settings = telegramChat();
  const locales = chatRuntime().turn?.locales;
  if (!Array.isArray(locales) || locales.length === 0) {
    throw new Error("Chat runtime turn.locales must be a non-empty array");
  }
  checkBotTextsCoverage(settings.botTexts, locales);
}

export function telegramChat(): ResolvedTelegramChatSettings {
  if (!current) throw new Error("The Telegram chat settings are not registered (call setTelegramChat() first)");
  return current;
}
