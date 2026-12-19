import type { AgentChannel } from "@n2ns/chat-core";
import type { TelegramBot } from "./bot.js";
import { telegramChannel } from "./channel.js";
import { TELEGRAM_MIGRATIONS } from "./migrations.js";
import { resolveNotices, type TelegramSupportNotices } from "./texts.js";
import { TELEGRAM_ROLE, type TelegramAgentRole } from "./roles.js";
import type { TelegramWebhook } from "./webhook.js";

export type TelegramAgentOptions = {
  // the bot, created with the support group as its chatId
  bot: TelegramBot;
  // the support supergroup with forum topics, where conversations handed to a person become topics
  supportChatId: string;
  // mounts POST /telegram/webhook (the same object as telegramCustomer's)
  webhook: TelegramWebhook;
  // the built-in language of the notices posted in the group (default "en")
  language?: "en" | "zh";
  // replaces any of the built-in notices
  notices?: Partial<TelegramSupportNotices>;
};

// The Telegram support group as the staff desk: one forum topic per handed-over conversation; staff answer in the
// topic and end human support with /close.
export function telegramAgent(options: TelegramAgentOptions) {
  if (typeof options.supportChatId !== "string" || options.supportChatId.trim().length === 0) {
    throw new Error("telegramAgent: supportChatId must be a non-empty string");
  }
  const role: TelegramAgentRole = {
    supportChatId: options.supportChatId.trim(),
    notices: resolveNotices(options.language, options.notices),
  };
  const base = telegramChannel({ bot: options.bot });
  return (chat: object): AgentChannel => Object.assign(base(chat), {
    [TELEGRAM_ROLE]: role,
    routes: options.webhook.routes(chat),
    migrations: TELEGRAM_MIGRATIONS,
  });
}
