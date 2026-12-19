import type { AgentChannel } from "@n2ns/chat-core/types";
import { chatContext } from "@n2ns/chat-core/internal";
import type { TelegramBot } from "./bot.js";
import { createTelegramStore } from "./store.js";

// Marks the Telegram support-group channel, so the webhook can resume a partly sent forward part by part.
export const TELEGRAM_AGENT = Symbol.for("n2n-chat.telegram-agent");

// The support supergroup's forum topics as the staff desk. A thread is the topic's message_thread_id as text.
// A null-like thread is passed on unchanged, as the callers did before (Telegram then answers with an error).
export function telegramChannel({ bot }: { bot: TelegramBot }) {
  return (chat: object): AgentChannel & { [TELEGRAM_AGENT]: true } => {
    const topic = (thread: string) => (thread === null ? null : Number(thread))!;
    return {
      [TELEGRAM_AGENT]: true,
      maxTitleLength: 128,
      openThread: async (title) => String(await bot.createTopic(title)),
      renameThread: (thread, title) => bot.editTopic(topic(thread), title),
      post: async (thread, text) => {
        let sent = 0;
        try {
          await bot.sendToTopic(topic(thread), text, { onPartSent: (parts) => { sent = parts; } });
        } catch (err) {
          // once a part is posted, a later error leaves the message partly delivered
          if (sent > 0) throw new Error("Telegram posted only part of the message", { cause: err });
          throw err;
        }
      },
      postLocation: (thread, place) => bot.sendLocationToTopic(topic(thread), place.latitude, place.longitude, place.accuracy),
      purge: async (db, retentionDays) => {
        const ctx = chatContext(chat);
        await createTelegramStore(db, { bumpSessionEpoch: ctx.queue.bumpSessionEpoch, emit: ctx.emit }).purgeTelegramUpdates(retentionDays);
      },
    };
  };
}
