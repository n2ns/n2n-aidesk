import { DeliveryError, type CustomerChannel } from "@n2ns/chat-core";
import { chatContext } from "@n2ns/chat-core/internal";
import { isPermanentTelegramError, TelegramApiError, type TelegramBot } from "./bot.js";
import { purgeTelegramRecords } from "./purge.js";
import { TELEGRAM_MIGRATIONS } from "./migrations.js";
import { resolveBotTexts, type TelegramBotTexts } from "./texts.js";
import { TELEGRAM_ROLE, type TelegramCustomerRole, type TelegramWebhook } from "./webhook.js";

// Telegram private chats as a customer channel: staff replies reach the customer through the core outbox.
// Telegram customers are known to the bot, so no contact details are asked before a handoff, and there is no
// chat window whose presence could be reported.
export function telegramCustomerChannel({ bot }: { bot: Pick<TelegramBot, "sendToChat"> }) {
  return (chat: object): CustomerChannel => {
    const ctx = chatContext(chat);
    return {
      id: "telegram",
      capabilities: { presence: false, asksContactBeforeHandoff: false },
      deliver: async (target, message, progress) => {
        const { rows } = await ctx.db.query<{ chat_id: string }>(
          "SELECT telegram_chat_id::text AS chat_id FROM chat_telegram_customers WHERE session_id = $1",
          [target.sessionId],
        );
        const chatId = rows[0] ? Number(rows[0].chat_id) : undefined;
        if (chatId === undefined) throw new DeliveryError("The session has no Telegram chat", { permanent: true });
        try {
          await bot.sendToChat(chatId, message.content, { skipParts: progress.sentParts, onPartSent: progress.onPart });
        } catch (err) {
          if (isPermanentTelegramError(err)) {
            throw new DeliveryError(`Telegram refused the message (${(err as TelegramApiError).errorCode})`, { permanent: true, cause: err });
          }
          if (err instanceof TelegramApiError && err.retryAfter !== undefined) {
            throw new DeliveryError("Telegram asked to wait", { permanent: false, retryAfterSeconds: err.retryAfter, cause: err });
          }
          throw err;
        }
      },
      purge: purgeTelegramRecords,
    };
  };
}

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
