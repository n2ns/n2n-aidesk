import type { CustomerChannel } from "@n2ns/chat-core";
import { chatContext } from "@n2ns/chat-core/internal";
import type { TelegramBot } from "./bot.js";
import { telegramCustomerChannel } from "./customer-channel.js";
import { TELEGRAM_MIGRATIONS } from "./migrations.js";
import { TELEGRAM_ROLE, type TelegramCustomerRole } from "./roles.js";
import { resolveBotTexts, type TelegramBotTexts } from "./texts.js";
import type { TelegramWebhook } from "./webhook.js";

export type TelegramCustomerOptions = {
  bot: TelegramBot;
  // mounts POST /telegram/webhook (the same object as telegramAgent's)
  webhook: TelegramWebhook;
  // replaces built-in bot texts, per text and locale; every site locale needs a text (built-in: en, zh)
  texts?: Partial<TelegramBotTexts>;
};

// Telegram private chats with the bot as a customer channel: the same AI rules as the web chat, location sharing,
// /human to reach staff, and staff replies delivered through the core outbox.
export function telegramCustomer(options: TelegramCustomerOptions) {
  const base = telegramCustomerChannel({ bot: options.bot });
  return (chat: object): CustomerChannel => {
    const role: TelegramCustomerRole = { botTexts: resolveBotTexts(chatContext(chat).turn.locales, options.texts) };
    return Object.assign(base(chat), {
      [TELEGRAM_ROLE]: role,
      routes: options.webhook.routes(chat),
      migrations: TELEGRAM_MIGRATIONS,
    });
  };
}
