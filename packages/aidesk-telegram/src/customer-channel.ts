import { DeliveryError, type CustomerChannel } from "@n2ns/aidesk-core";
import { chatContext } from "@n2ns/aidesk-core/internal";
import { isPermanentTelegramError, TelegramApiError, type TelegramBot } from "./bot.js";
import { purgeTelegramRecords } from "./purge.js";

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
        const chatId = ctx.db.get<{ chat_id: number }>(
          "SELECT telegram_chat_id AS chat_id FROM chat_telegram_customers WHERE session_id = ?", target.sessionId,
        )?.chat_id;
        if (chatId === undefined) throw new DeliveryError("The session has no Telegram chat", { permanent: true });
        try {
          await bot.sendToChat(chatId, message.content, { skipParts: progress.sentParts, onPartSent: progress.onPart, signal: progress.signal });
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
