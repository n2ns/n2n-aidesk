import type { AgentChannel } from "@n2ns/aidesk-core";
import type { TelegramBot } from "./bot.js";
import { chatContext } from "@n2ns/aidesk-core/internal";
import { ownsTopic, telegramChannel } from "./channel.js";
import { resolveNotices, type TelegramSupportNotices } from "./texts.js";
import { TELEGRAM_ROLE, type TelegramAgentRole, type TelegramCustomerRole } from "./roles.js";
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
  if (options.bot.supportChatId !== undefined && options.bot.supportChatId !== options.supportChatId.trim()) {
    throw new Error("telegramAgent: supportChatId must match the bot's chatId");
  }
  const role: TelegramAgentRole = {
    supportChatId: options.supportChatId.trim(),
    notices: resolveNotices(options.language, options.notices),
  };
  const base = telegramChannel({ bot: options.bot, supportChatId: role.supportChatId });
  return (chat: object): AgentChannel => Object.assign(base(chat), {
    [TELEGRAM_ROLE]: role,
    prepareThreadReplacement(sessionId: string) {
      const rows = chatContext(chat).db.all<{ user_message_id: number; kind: string }>(
        `UPDATE chat_telegram_customer_updates SET sent_parts = 0
         WHERE session_id = ? AND status = 'processing' AND kind IN ('forward', 'handoff')
           AND reply IS NULL AND user_message_id IS NOT NULL
         RETURNING user_message_id, kind`,
        sessionId,
      );
      // A handoff note belongs in its summary. A forward will be retried in full, including map points.
      return new Set(rows.filter(row => row.kind === "forward").map(row => row.user_message_id));
    },
    prepareThreads() {
      const { db, customers, turn } = chatContext(chat);
      const customer = (customers.get("telegram") as { [TELEGRAM_ROLE]?: TelegramCustomerRole } | undefined)?.[TELEGRAM_ROLE];
      db.transaction(() => {
        // The first upgrade must run with the original support group. Never bind later numeric IDs.
        db.run("CREATE TABLE IF NOT EXISTS chat_telegram_thread_binding (original_group TEXT NOT NULL)");
        if (!db.get("SELECT 1 FROM chat_telegram_thread_binding")) {
          db.run(
            `UPDATE chat_sessions AS legacy SET handoff_thread = ?1 || ':' || handoff_thread
             WHERE handoff_thread GLOB '[1-9]*' AND handoff_thread NOT GLOB '*[^0-9]*'
               AND CAST(handoff_thread AS INTEGER) <= 9007199254740991
               AND NOT EXISTS (SELECT 1 FROM chat_sessions AS bound
                 WHERE bound.handoff_thread = ?1 || ':' || legacy.handoff_thread)`,
            role.supportChatId,
          );
          db.run("INSERT INTO chat_telegram_thread_binding VALUES (?)", role.supportChatId);
        }
        // Retire pending forwards before a fresh handoff can replace the old thread.
        if (!customer) return;
        const pending = db.all<{ id: number; thread: string | null; locale: string }>(
          `SELECT u.telegram_update_id AS id, s.handoff_thread AS thread, s.locale
           FROM chat_telegram_customer_updates u JOIN chat_sessions s ON s.id = u.session_id
           WHERE u.kind = 'forward' AND u.status = 'processing' AND u.reply IS NULL`,
        );
        for (const { id, thread, locale } of pending) {
          if (thread && ownsTopic(role.supportChatId, thread)) continue;
          const texts = customer.botTexts.unavailable;
          db.run("UPDATE chat_telegram_customer_updates SET reply = ?, sent_parts = 0 WHERE telegram_update_id = ?",
            texts[locale] ?? texts[turn.locales[0]], id);
        }
      });
    },
    routes: options.webhook.routes(chat),
  });
}
