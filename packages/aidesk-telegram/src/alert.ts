import type { TelegramBot } from "./bot.js";

// A send function for operations alerts to one Telegram chat (for example createCooldownAlert's send from
// @n2ns/aidesk-core/helpers). Long texts are split like every bot message.
export function telegramAlert({ bot, chatId }: { bot: Pick<TelegramBot, "sendToChat">; chatId: string | number }) {
  return async (text: string): Promise<void> => {
    await bot.sendToChat(chatId, text);
  };
}
