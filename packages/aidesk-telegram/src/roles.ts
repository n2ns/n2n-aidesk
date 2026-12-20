import type { TelegramBotTexts, TelegramSupportNotices } from "./texts.js";

// The Telegram roles of a chat: found on its agent channel and its "telegram" customer channel.
export const TELEGRAM_ROLE = Symbol.for("n2n-aidesk.telegram-role");
export type TelegramAgentRole = { supportChatId: string; notices: TelegramSupportNotices };
export type TelegramCustomerRole = { botTexts: TelegramBotTexts };
