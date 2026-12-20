import type { AgentChannel } from "@n2ns/aidesk-core/types";
import { TelegramApiError, type TelegramBot } from "./bot.js";
import { purgeTelegramRecords } from "./purge.js";

export { telegramCustomerChannel } from "./customer-channel.js";

// Marks the Telegram support-group channel, so the webhook can resume a partly sent forward part by part.
export const TELEGRAM_AGENT = Symbol.for("n2n-aidesk.telegram-agent");

// Topic numbers are unique only within a group.
export function telegramThread(group: string, topic: number) {
  return `${group}:${topic}`;
}

export function ownsTopic(group: string, thread: string) {
  const topic = Number(thread?.slice(group.length + 1));
  return Number.isSafeInteger(topic) && topic > 0 && thread === telegramThread(group, topic);
}

export function telegramTopic(group: string, thread: string) {
  if (!ownsTopic(group, thread)) {
    throw Object.assign(new Error("Telegram topic does not belong to the configured support group"), { notDelivered: true });
  }
  return Number(thread.slice(group.length + 1));
}

export function telegramChannel({ bot, supportChatId }: { bot: TelegramBot; supportChatId: string }) {
  return (_chat: object): AgentChannel & { [TELEGRAM_AGENT]: true } => {
    const topic = (thread: string) => telegramTopic(supportChatId, thread);
    return {
      [TELEGRAM_AGENT]: true,
      acceptsThread: (thread) => ownsTopic(supportChatId, thread),
      isThreadMissing(error) {
        // A partial post or location caption failure may wrap the Bot API error.
        while (error instanceof Error && error.cause instanceof Error) error = error.cause;
        return error instanceof TelegramApiError && error.httpStatus === 400 && error.errorCode === 400 &&
          /message thread not found/i.test(error.description ?? "");
      },
      maxTitleLength: 128,
      openThread: async (title) => telegramThread(supportChatId, await bot.createTopic(title)),
      renameThread: async (thread, title) => bot.editTopic(topic(thread), title),
      post: async (thread, text, progress) => {
        let sent = progress?.skipParts ?? 0;
        try {
          await bot.sendToTopic(topic(thread), text, {
            skipParts: sent,
            onPartSent: (parts) => { sent = parts; progress?.onPartSent(parts); },
          });
        } catch (err) {
          // once a part is posted, a later error leaves the message partly delivered
          if (sent > 0) throw new Error("Telegram posted only part of the message", { cause: err });
          throw err;
        }
      },
      postLocation: async (thread, place) => bot.sendLocationToTopic(topic(thread), place.latitude, place.longitude, place.accuracy),
      purge: purgeTelegramRecords,
    };
  };
}
