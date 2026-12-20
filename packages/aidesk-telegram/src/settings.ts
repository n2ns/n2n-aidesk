import type { TelegramBot } from "./bot.js";
import { DEFAULT_TELEGRAM_NOTICES, resolveNoHumanTexts, type TelegramBotTexts, type TelegramSupportNotices } from "./texts.js";

export { DEFAULT_TELEGRAM_NOTICES, type TelegramBotTexts, type TelegramSupportNotices };

// The Telegram side of a chat: the bot, its support group id, the webhook secret, customer-facing private bot texts,
// and optional group notices, passed to telegramWebhook().
export type TelegramChatSettings = {
  bot: TelegramBot;
  webhookSecret: string;
  // the support group; without it support-group updates are ignored
  supportChatId?: string;
  // without them private-chat updates are ignored
  botTexts?: TelegramBotTexts;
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
  if (texts.noHuman !== undefined) {
    if (!texts.noHuman || typeof texts.noHuman !== "object") throw new Error("Telegram botTexts.noHuman must be a locale map");
    for (const [locale, value] of Object.entries(texts.noHuman)) {
      if (typeof value !== "string" || value.trim().length === 0) {
        throw new Error(`Telegram botTexts.noHuman.${locale} must be a non-empty string`);
      }
    }
    cloned.noHuman = { ...texts.noHuman };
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

// Validates the settings against the site's locales and fills in the default notices.
export function resolveTelegramSettings(settings: TelegramChatSettings, locales: readonly string[]): ResolvedTelegramChatSettings {
  validateBot(settings.bot);
  if (settings.supportChatId !== undefined && settings.bot.supportChatId !== undefined && settings.supportChatId !== settings.bot.supportChatId) {
    throw new Error("Telegram webhook supportChatId must match the bot's chatId");
  }
  if (typeof settings.webhookSecret !== "string" || settings.webhookSecret.trim().length === 0) {
    throw new Error("Telegram webhookSecret must be a non-empty string");
  }
  if (settings.supportChatId !== undefined && (typeof settings.supportChatId !== "string" || settings.supportChatId.trim().length === 0)) {
    throw new Error("Telegram supportChatId must be a non-empty string");
  }
  if (!Array.isArray(locales) || locales.length === 0) {
    throw new Error("Chat turn.locales must be a non-empty array");
  }
  let botTexts: TelegramBotTexts | undefined;
  if (settings.botTexts !== undefined) {
    botTexts = validateAndCloneBotTexts(settings.botTexts);
    checkBotTextsCoverage(botTexts, locales);
    botTexts.noHuman = resolveNoHumanTexts(locales, botTexts.noHuman);
  }
  return {
    bot: settings.bot,
    webhookSecret: settings.webhookSecret,
    supportChatId: settings.supportChatId,
    botTexts,
    notices: mergeNotices(settings.notices),
  };
}
