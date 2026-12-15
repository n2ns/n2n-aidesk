import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { publish } from "@n2ns/chat-core/events";
import { forwardToAgent, handoff } from "@n2ns/chat-core/handoff";
import { agentReplied, watch } from "@n2ns/chat-core/presence";
import { admitChatRequest } from "@n2ns/chat-core/rate-limit";
import { chatRuntime } from "@n2ns/chat-core/runtime";
import { addMessage, lastCompletedReply, listRecentMessages, type Place } from "@n2ns/chat-core/store";
import { runAiTurn } from "@n2ns/chat-core/turn";
import { telegramChat, validateTelegramBotTextsForRuntime } from "./settings.js";
import type { ChatLogger, ChatMessage } from "@n2ns/chat-core/types";
import {
  addAgentMessage, claimCustomerTelegramUpdate, closeFromTelegram, completeCustomerTelegramUpdate,
  ensureTelegramSession, getCustomerTelegramUpdate, getSessionByTelegramChat,
  recordCustomerTelegramUserMessage, saveCustomerTelegramReply, sessionByThread,
  setCustomerTelegramUpdateKind,
} from "./store.js";

type TelegramLocation = {
  latitude: number;
  longitude: number;
  horizontal_accuracy?: number;
};

type TelegramMessage = {
  message_thread_id?: number;
  date?: number;
  chat: { id: number; type?: string };
  from?: { id?: number; is_bot: boolean; username?: string; language_code?: string };
  sender_chat?: { id: number; type?: string };
  text?: string;
  location?: TelegramLocation;
};

type Update = {
  update_id: number;
  message?: TelegramMessage;
};

const MAX_HISTORY = 19;
const MAX_CHARS = 1000;

const isSecret = (value: unknown) => {
  const secret = Buffer.from(telegramChat().webhookSecret);
  return typeof value === "string" && Buffer.byteLength(value) === secret.length && timingSafeEqual(Buffer.from(value), secret);
};
const sendToChat = (chatId: number | string, text: string) => telegramChat().bot.sendToChat(chatId, text);
const sendToTopic = (threadId: number, text: string) => telegramChat().bot.sendToTopic(threadId, text);

// One API process owns the live streams. Serialize each topic from write through
// publication, without waiting for Telegram notices or blocking unrelated topics.
const topicPending = new Map<number, Promise<void>>();
// Serialize each Telegram customer's private chat turns so rapid messages stay in order.
const privatePending = new Map<number, Promise<void>>();

const supportNotices = () => telegramChat().notices;

const GROUP_ANONYMOUS_BOT_ID = 1087968824;
const REMINDER_COOLDOWN_MS = 10 * 60_000;
const anonReminderAt = new Map<number, number>();
let mainAreaReminderAt = 0;

export function resetWebhookReminders() {
  anonReminderAt.clear();
  mainAreaReminderAt = 0;
}

function shouldRemindAnon(threadId: number) {
  const now = Date.now();
  const prev = anonReminderAt.get(threadId) ?? 0;
  if (now - prev < REMINDER_COOLDOWN_MS) return false;
  if (anonReminderAt.size >= 500) {
    for (const [k, ts] of anonReminderAt) {
      if (now - ts >= REMINDER_COOLDOWN_MS) anonReminderAt.delete(k);
    }
  }
  anonReminderAt.set(threadId, now);
  return true;
}

function shouldRemindMainArea() {
  const now = Date.now();
  if (now - mainAreaReminderAt < REMINDER_COOLDOWN_MS) return false;
  mainAreaReminderAt = now;
  return true;
}

// The customer's Telegram language, matched by prefix against the site's languages; otherwise the site's first language.
function localeFromCode(code?: string): string {
  const locales = chatRuntime().turn.locales;
  const lower = code?.toLowerCase() ?? "";
  return locales.find((locale) => lower.startsWith(locale.toLowerCase())) ?? locales[0];
}

function parseTelegramLocation(loc?: TelegramLocation, dateSec?: number): Place | undefined {
  if (!loc || typeof loc.latitude !== "number" || typeof loc.longitude !== "number") return undefined;
  if (!Number.isFinite(loc.latitude) || !Number.isFinite(loc.longitude)) return undefined;
  if (loc.latitude < -90 || loc.latitude > 90 || loc.longitude < -180 || loc.longitude > 180) return undefined;
  const accuracy = typeof loc.horizontal_accuracy === "number" && Number.isFinite(loc.horizontal_accuracy) && loc.horizontal_accuracy >= 0
    ? loc.horizontal_accuracy
    : undefined;
  return {
    latitude: Number(loc.latitude.toFixed(6)),
    longitude: Number(loc.longitude.toFixed(6)),
    ...(accuracy !== undefined ? { accuracy } : {}),
    timestamp: typeof dateSec === "number" && Number.isFinite(dateSec) && dateSec > 0 ? dateSec * 1000 : Date.now(),
  };
}

async function handleSupportTopic(msg: TelegramMessage, updateId: number, log: ChatLogger, isAnonymousAdmin = false) {
  const threadId = msg.message_thread_id!;
  const text = msg.text?.trim();
  const previous = topicPending.get(threadId);
  const turn = Promise.withResolvers<void>();
  topicPending.set(threadId, turn.promise);
  // Bind queued commands to the handoff observed on arrival. Even a failed
  // lookup must wait its turn before releasing the next writer.
  const [, snapshot] = await Promise.allSettled([previous, sessionByThread(String(threadId))]);
  const notices: (() => Promise<void>)[] = [];
  try {
    if (snapshot.status === "rejected") throw snapshot.reason;
    // If a queued update arrived while the session was in AI mode and an earlier queued reply in this
    // same topic just reopened it to human, refresh the session so a following /close or non-text sees human.
    const session = previous && snapshot.value?.mode === "ai"
      ? await sessionByThread(String(threadId))
      : snapshot.value;
    if (!session) return;

    const msgNotices = supportNotices();
    if (text && /^\/close(@\w+)?$/.test(text)) {
      if (await closeFromTelegram(session, updateId)) {
        publish(session.id, { type: "mode", mode: "ai" });
        notices.push(() => sendToTopic(threadId, msgNotices.closed));
      }
    } else if (!text) {
      notices.push(() => sendToTopic(threadId, session.mode === "human" ? msgNotices.humanNonText : msgNotices.closedNonText));
    } else {
      const saved = await addAgentMessage(session, text, updateId);
      if (saved) {
        let delivered = false;
        if (session.channel === "telegram" && session.telegram_chat_id !== null && session.telegram_chat_id !== undefined) {
          // Deliver to the customer's Telegram chat inside the topic lock so replies and /close stay strictly ordered.
          try {
            await sendToChat(session.telegram_chat_id, text);
            delivered = true;
          } catch (err) {
            log.error(err);
            notices.push(() => sendToTopic(threadId, saved.reopened ? msgNotices.reopenedDeliveryFailed : msgNotices.deliveryFailed));
          }
          if (delivered && saved.reopened) {
            notices.push(() => sendToTopic(threadId, msgNotices.reopenedTelegram));
          }
        } else {
          if (saved.reopened) {
            publish(session.id, { type: "mode", mode: "human" });
            watch(session.id);
          }
          publish(session.id, { type: "message", id: saved.id, content: text });
          delivered = true;
          notices.push(saved.reopened ? () => sendToTopic(threadId, msgNotices.reopenedWeb) : () => agentReplied(session.id));
        }
        if (delivered && isAnonymousAdmin && shouldRemindAnon(threadId)) {
          notices.push(() => sendToTopic(threadId, msgNotices.anonymousAdminReminder).catch((err) => log.error(err)));
        }
      }
    }
  } finally {
    turn.resolve();
    if (topicPending.get(threadId) === turn.promise) topicPending.delete(threadId);
  }
  for (const sendNotice of notices) await sendNotice();
}

async function handlePrivateCustomer(msg: TelegramMessage, updateId: number, log: ChatLogger) {
  const chatId = msg.chat.id;
  const previous = privatePending.get(chatId);
  const turn = Promise.withResolvers<void>();
  privatePending.set(chatId, turn.promise);
  try {
    if (previous) await previous.catch(() => {});
    const existingUpdate = await getCustomerTelegramUpdate(updateId);
    if (existingUpdate?.status === "done") return;
    if (existingUpdate && existingUpdate.reply !== null) {
      await sendToChat(chatId, existingUpdate.reply);
      await completeCustomerTelegramUpdate(updateId);
      return;
    }

    const { turn: turnPlugin } = chatRuntime();
    const { botTexts } = telegramChat();
    const rawText = msg.text?.trim();
    const place = parseTelegramLocation(msg.location, msg.date);
    const existing = await getSessionByTelegramChat(chatId);

    const startMatch = rawText?.match(/^\/start(?:@\w+)?(?:\s|$)/i);
    const humanMatch = rawText?.match(/^\/(human|agent|staff)(?:@\w+)?(?:\s+([\s\S]+))?$/i);
    const humanNote = humanMatch?.[2]?.trim();
    const fallbackLocale = existing?.locale ?? localeFromCode(msg.from?.language_code);
    const languageSample = startMatch ? undefined : humanMatch ? humanNote : rawText;
    let language = languageSample ? turnPlugin.languageOf(languageSample, fallbackLocale) : fallbackLocale;
    // Keep non-English session locale when the customer answers an address prompt with a Latin place name (e.g. "Rue de Rivoli").
    if (existing && languageSample && !humanMatch && language === "en" && fallbackLocale !== "en") {
      const prev = await lastCompletedReply(existing.id);
      if (turnPlugin.askedForPlace(prev)) {
        language = fallbackLocale;
      }
    }
    const session = await ensureTelegramSession(chatId, language);

    const record = existingUpdate ?? await claimCustomerTelegramUpdate(session.id, updateId);
    if (record.status === "done") return;
    if (record.reply !== null) {
      await sendToChat(chatId, record.reply);
      await completeCustomerTelegramUpdate(updateId);
      return;
    }
    let userMessageId = record.user_message_id;

    const sendReplyAndComplete = async (replyText: string) => {
      await saveCustomerTelegramReply(updateId, replyText, userMessageId);
      await sendToChat(chatId, replyText);
      await completeCustomerTelegramUpdate(updateId);
    };

    const forwardAndComplete = async (payload: { text: string } | { place: Place }, storedText: string) => {
      if (userMessageId === null) {
        await forwardToAgent(session.handoff_thread, payload);
        userMessageId = await addMessage(session.id, "user", storedText);
        await recordCustomerTelegramUserMessage(updateId, userMessageId);
      }
      await completeCustomerTelegramUpdate(updateId);
    };

    // Recovery path when a previous attempt already chose a processing kind but failed before
    // saving a reply or finishing: bypass rate limits and follow the persisted kind regardless
    // of whether session.mode has since changed.
    if (record.kind === "ai") {
      await sendReplyAndComplete(botTexts.unavailable[language]);
      return;
    }
    if (record.kind === "forward") {
      if (humanMatch && humanNote) {
        await forwardAndComplete({ text: humanNote }, humanNote.slice(0, MAX_CHARS));
        return;
      }
      const content = place ? botTexts.myLocation[language] : rawText!.slice(0, MAX_CHARS);
      const stored = turnPlugin.formatStored(place ? content : rawText!, place, language);
      await forwardAndComplete(place ? { place } : { text: rawText! }, stored);
      return;
    }

    if (startMatch) {
      await sendReplyAndComplete(session.mode === "human" ? botTexts.humanActive[language] : botTexts.welcome[language]);
      return;
    }

    const settings = await turnPlugin.settings();
    const limitMessage = (rejection: Parameters<typeof turnPlugin.limitNotice>[1]) =>
      (turnPlugin.limitNotice(language, rejection, settings) as { message: string }).message;

    if (humanMatch) {
      if (session.mode === "human") {
        if (humanNote) {
          const limited = await admitChatRequest(
            { ip: `tg:${chatId}`, session: session.id, action: "message", countDaily: false },
            settings,
            turnPlugin.rateLimit,
            (warning) => log.warn(warning),
          );
          if (limited) {
            await sendReplyAndComplete(limitMessage(limited));
            return;
          }
          await setCustomerTelegramUpdateKind(updateId, "forward");
          await forwardAndComplete({ text: humanNote }, humanNote.slice(0, MAX_CHARS));
          return;
        }
        await sendReplyAndComplete(botTexts.humanActive[language]);
        return;
      }
      if (userMessageId === null) {
        const limited = await admitChatRequest(
          { ip: `tg:${chatId}`, session: session.id, action: "handoff", countDaily: false },
          settings,
          turnPlugin.rateLimit,
          (warning) => log.warn(warning),
        );
        if (limited) {
          await sendReplyAndComplete(limitMessage(limited));
          return;
        }
      }
      let handoffFailed = false;
      try {
        if (humanNote && userMessageId === null) {
          userMessageId = await addMessage(session.id, "user", humanNote.slice(0, MAX_CHARS));
          await recordCustomerTelegramUserMessage(updateId, userMessageId);
        }
        await handoff(session.id);
      } catch (err) {
        log.error(err);
        handoffFailed = true;
      }
      await sendReplyAndComplete(handoffFailed ? botTexts.unavailable[language] : turnPlugin.text.connecting[language]);
      return;
    }

    if (!rawText && !place) {
      await sendReplyAndComplete(botTexts.unsupported[language]);
      return;
    }

    const limited = await admitChatRequest(
      { ip: `tg:${chatId}`, session: session.id, action: "message", countDaily: session.mode !== "human" && !place },
      settings,
      turnPlugin.rateLimit,
      (warning) => log.warn(warning),
    );
    if (limited) {
      await sendReplyAndComplete(limitMessage(limited));
      return;
    }

    const content = place ? botTexts.myLocation[language] : rawText!.slice(0, MAX_CHARS);
    const stored = turnPlugin.formatStored(place ? content : rawText!, place, language);

    if (session.mode === "human") {
      await setCustomerTelegramUpdateKind(updateId, "forward");
      await forwardAndComplete(place ? { place } : { text: rawText! }, stored);
      return;
    }

    await setCustomerTelegramUpdateKind(updateId, "ai");

    const recent = place ? [] : await listRecentMessages(session.id, MAX_HISTORY);
    const messages: ChatMessage[] = [
      ...recent.map((m) => {
        const role: ChatMessage["role"] = m.role === "user" ? "user" : "assistant";
        const text = turnPlugin.historyContent ? turnPlugin.historyContent(m.content, role) : m.content;
        return { role, content: text.slice(0, MAX_CHARS) };
      }),
      { role: "user", content },
    ];

    const result = await runAiTurn({
      session,
      siteLocale: language,
      language: language,
      messages,
      lastContent: content,
      stored,
      place,
      settings: settings,
      signal: AbortSignal.timeout(45_000),
      log,
    });
    if (result.kind === "forwarded") {
      await completeCustomerTelegramUpdate(updateId);
      return;
    }
    if (result.kind === "error" || !result.text.trim()) {
      await sendReplyAndComplete(botTexts.unavailable[language]);
      return;
    }
    await sendReplyAndComplete(result.text);
  } finally {
    turn.resolve();
    if (privatePending.get(chatId) === turn.promise) privatePending.delete(chatId);
  }
}

// POST /telegram/webhook - handles both:
// 1) private customer messages to the bot (same AI rules as website chat, plus location sharing and /human), and
// 2) support staff replies and /close in forum topics of the support supergroup.
export async function telegramWebhook(app: FastifyInstance) {
  app.addHook("onReady", async () => {
    validateTelegramBotTextsForRuntime();
  });

  app.post<{ Body: Update }>("/telegram/webhook", async (request, reply) => {
    if (!isSecret(request.headers["x-telegram-bot-api-secret-token"])) return reply.code(401).send();

    const msg = request.body?.message;
    if (!msg) return reply.send();

    const isSupportGroup = String(msg.chat.id) === telegramChat().supportChatId;
    // Allow anonymous admins posting as the support supergroup itself (GroupAnonymousBot + sender_chat == chat),
    // while ignoring our own bot, other bots, and any external/channel sender_chat posts (even when `from` is omitted).
    const isAnonymousSupportAdmin = Boolean(
      isSupportGroup &&
      msg.sender_chat?.id === msg.chat.id &&
      (!msg.from || msg.from.id === GROUP_ANONYMOUS_BOT_ID || msg.from.username === "GroupAnonymousBot"),
    );
    if (msg.sender_chat && !isAnonymousSupportAdmin) return reply.send();
    if (msg.from?.is_bot && !isAnonymousSupportAdmin) return reply.send();

    const updateId = request.body.update_id;

    if (msg.chat.type === "private") {
      if (!Number.isSafeInteger(updateId)) return reply.code(400).send();
      await handlePrivateCustomer(msg, updateId, request.log);
      return reply.send();
    }

    if (!isSupportGroup) return reply.send();
    const text = msg.text?.trim();
    if (!msg.message_thread_id || msg.message_thread_id === 1) {
      if (text && !text.startsWith("/") && shouldRemindMainArea()) {
        await sendToChat(telegramChat().supportChatId, supportNotices().mainAreaReminder).catch((err) => request.log.error(err));
      }
      return reply.send();
    }
    if (text && !Number.isSafeInteger(updateId)) return reply.code(400).send();
    await handleSupportTopic(msg, updateId, request.log, isAnonymousSupportAdmin);
    return reply.send();
  });
}
