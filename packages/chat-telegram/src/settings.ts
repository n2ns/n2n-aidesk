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

function cloneBotTexts(texts: TelegramBotTexts): TelegramBotTexts {
  return {
    welcome: { ...texts.welcome },
    unsupported: { ...texts.unsupported },
    unavailable: { ...texts.unavailable },
    humanActive: { ...texts.humanActive },
    myLocation: { ...texts.myLocation },
  };
}

let current: ResolvedTelegramChatSettings | undefined;

export function setTelegramChat(settings: TelegramChatSettings) {
  current = {
    bot: settings.bot,
    webhookSecret: settings.webhookSecret,
    supportChatId: settings.supportChatId,
    botTexts: cloneBotTexts(settings.botTexts),
    notices: mergeNotices(settings.notices),
  };
}

export function telegramChat(): ResolvedTelegramChatSettings {
  if (!current) throw new Error("The Telegram chat settings are not registered (call setTelegramChat() first)");
  return current;
}
