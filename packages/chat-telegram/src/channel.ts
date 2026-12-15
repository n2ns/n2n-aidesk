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
  post: (thread, text) => bot().sendToTopic(topic(thread), text),
  postLocation: (thread, place) => bot().sendLocationToTopic(topic(thread), place.latitude, place.longitude, place.accuracy),
};
