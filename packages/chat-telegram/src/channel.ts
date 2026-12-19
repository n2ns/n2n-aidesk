import type { HandoffChannel } from "@n2ns/chat-core/types";
import { telegramChat } from "./settings.js";

const bot = () => telegramChat().bot;

// The support group's forum topics. A thread is the topic's message_thread_id as text.
// A null-like thread is passed on unchanged, as the callers did before (Telegram then answers with an error).
const topic = (thread: string) => (thread === null ? null : Number(thread))!;

export const telegramChannel: HandoffChannel = {
  maxTitleLength: 128,
  openThread: async (title) => String(await bot().createTopic(title)),
  renameThread: (thread, title) => bot().editTopic(topic(thread), title),
  post: async (thread, text) => {
    let sent = 0;
    try {
      await bot().sendToTopic(topic(thread), text, { onPartSent: (parts) => { sent = parts; } });
    } catch (err) {
      // once a part is posted, a later error leaves the message partly delivered
      if (sent > 0) throw new Error("Telegram posted only part of the message", { cause: err });
      throw err;
    }
  },
  postLocation: (thread, place) => bot().sendLocationToTopic(topic(thread), place.latitude, place.longitude, place.accuracy),
};
