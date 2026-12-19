import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { chatContext, presenceOf } from "@n2ns/chat-core/internal";
import type { Place } from "@n2ns/chat-core/store";
import { isPermanentTelegramError, type SendPartsOptions } from "./bot.js";
import { TELEGRAM_AGENT } from "./channel.js";
import { resolveTelegramSettings, type TelegramChatSettings } from "./settings.js";
import type { ChatLogger, ChatMessage } from "@n2ns/chat-core/types";
import { createTelegramStore } from "./store.js";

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

const MAX_HISTORY = 19;
const GROUP_ANONYMOUS_BOT_ID = 1087968824;
const MAX_CHARS = 1000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type ParsedUpdate =
  | { kind: "message"; updateId: number; message: TelegramMessage }
  | { kind: "ignore" }
  | { kind: "invalid"; reason: string };

// Validates Telegram webhook payloads at runtime so malformed bodies are logged and acknowledged with 200.
function parseWebhookUpdate(body: unknown): ParsedUpdate {
  if (!isPlainObject(body)) return { kind: "invalid", reason: "body is not an object" };
  if (typeof body.update_id !== "number" || !Number.isSafeInteger(body.update_id)) {
    return { kind: "invalid", reason: "update_id must be a safe integer" };
  }
  if (body.message === undefined) return { kind: "ignore" };
  if (!isPlainObject(body.message)) return { kind: "invalid", reason: "message must be an object" };
  const msg = body.message;
  if (!isPlainObject(msg.chat) || typeof msg.chat.id !== "number" || !Number.isSafeInteger(msg.chat.id)) {
    return { kind: "invalid", reason: "message.chat.id must be a safe integer" };
  }
  if (msg.chat.type !== undefined && typeof msg.chat.type !== "string") {
    return { kind: "invalid", reason: "message.chat.type must be a string" };
  }
  if (msg.text !== undefined) {
    if (typeof msg.text !== "string") {
      return { kind: "invalid", reason: "message.text must be a string" };
    }
    if (msg.text.includes("\0")) {
      return { kind: "invalid", reason: "message.text must not contain NUL characters" };
    }
  }
  if (msg.message_thread_id !== undefined && (typeof msg.message_thread_id !== "number" || !Number.isSafeInteger(msg.message_thread_id))) {
    return { kind: "invalid", reason: "message.message_thread_id must be a safe integer" };
  }
  if (msg.date !== undefined && (typeof msg.date !== "number" || !Number.isFinite(msg.date))) {
    return { kind: "invalid", reason: "message.date must be a finite number" };
  }
  if (msg.from !== undefined) {
    if (!isPlainObject(msg.from) || typeof msg.from.is_bot !== "boolean") {
      return { kind: "invalid", reason: "message.from must be an object with boolean is_bot" };
    }
    if (msg.from.id !== undefined && (typeof msg.from.id !== "number" || !Number.isSafeInteger(msg.from.id))) {
      return { kind: "invalid", reason: "message.from.id must be a safe integer" };
    }
    if (msg.from.username !== undefined && typeof msg.from.username !== "string") {
      return { kind: "invalid", reason: "message.from.username must be a string" };
    }
    if (msg.from.language_code !== undefined && typeof msg.from.language_code !== "string") {
      return { kind: "invalid", reason: "message.from.language_code must be a string" };
    }
  }
  if (msg.sender_chat !== undefined) {
    if (!isPlainObject(msg.sender_chat) || typeof msg.sender_chat.id !== "number" || !Number.isSafeInteger(msg.sender_chat.id)) {
      return { kind: "invalid", reason: "message.sender_chat.id must be a safe integer" };
    }
    if (msg.sender_chat.type !== undefined && typeof msg.sender_chat.type !== "string") {
      return { kind: "invalid", reason: "message.sender_chat.type must be a string" };
    }
  }
  if (msg.location !== undefined) {
    if (
      !isPlainObject(msg.location) ||
      typeof msg.location.latitude !== "number" ||
      typeof msg.location.longitude !== "number" ||
      !Number.isFinite(msg.location.latitude) ||
      !Number.isFinite(msg.location.longitude) ||
      msg.location.latitude < -90 ||
      msg.location.latitude > 90 ||
      msg.location.longitude < -180 ||
      msg.location.longitude > 180
    ) {
      return { kind: "invalid", reason: "message.location must have valid latitude (-90..90) and longitude (-180..180)" };
    }
    if (
      msg.location.horizontal_accuracy !== undefined &&
      (typeof msg.location.horizontal_accuracy !== "number" ||
        !Number.isFinite(msg.location.horizontal_accuracy) ||
        msg.location.horizontal_accuracy < 0)
    ) {
      return { kind: "invalid", reason: "message.location.horizontal_accuracy must be a non-negative finite number" };
    }
  }
  return { kind: "message", updateId: body.update_id, message: msg as unknown as TelegramMessage };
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

// The webhook handlers of one Chat: its Telegram store, settings and in-process serialization.
function createTelegramHandlers(chat: object, telegramSettings: TelegramChatSettings) {
  const ctx = chatContext(chat);
  const settings = resolveTelegramSettings(telegramSettings, ctx.turn.locales);
  const {
    addAgentMessage, addCustomerTelegramUserMessage, claimAgentTelegramFailureNotice,
    claimCustomerTelegramUpdate, closeFromTelegram, completeAgentTelegramUpdate,
    completeCustomerTelegramUpdate, ensureTelegramSession, failAgentTelegramUpdate,
    failCustomerTelegramUpdate, getCustomerTelegramUpdate, getPendingAgentTelegramUpdate,
    getSessionByTelegramChat, markCustomerTelegramHandoffDone, recordAgentTelegramSentParts,
    recordCustomerTelegramSentParts, resetAgentTelegramFailureNotice, saveCustomerTelegramReply,
    sessionByThread, setCustomerTelegramUpdateKind,
  } = createTelegramStore(ctx.db, { bumpSessionEpoch: ctx.queue.bumpSessionEpoch, emit: ctx.emit });
  const publish = ctx.live.publish;
  // presence notices for sessions of channels that want them (web conversations answered in the support group)
  const presence = (channel: string | undefined) => presenceOf(ctx, channel);
  const { forwardToAgent, handoff, handoffSummaryMaxMessageId } = ctx.handoffs;
  const { runAiTurn } = ctx.turns;
  const { lastCompletedReply, listRecentMessages } = ctx.store;

  const isSecret = (value: unknown) => {
    const secret = Buffer.from(settings.webhookSecret);
    return typeof value === "string" && Buffer.byteLength(value) === secret.length && timingSafeEqual(Buffer.from(value), secret);
  };
  const sendToChat = (chatId: number | string, text: string, options?: SendPartsOptions) =>
    settings.bot.sendToChat(chatId, text, options);
  const sendToTopic = (threadId: number, text: string, options?: SendPartsOptions) =>
    settings.bot.sendToTopic(threadId, text, options);

  // One API process owns the live streams. Serialize each topic from write through
  // publication, without waiting for Telegram notices or blocking unrelated topics.
  const topicPending = new Map<number, Promise<void>>();
  // Serialize each Telegram customer's private chat turns so rapid messages stay in order.
  const privatePending = new Map<number, Promise<void>>();

  const supportNotices = () => settings.notices;

  const REMINDER_COOLDOWN_MS = 10 * 60_000;
  const anonReminderAt = new Map<number, number>();
  let mainAreaReminderAt = 0;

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
    const locales = ctx.turn.locales;
    const lower = code?.toLowerCase() ?? "";
    return locales.find((locale) => lower.startsWith(locale.toLowerCase())) ?? locales[0];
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
    let deliveryError: unknown;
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
        const isRecovery = saved === null;
        const pending = saved
          ? { id: saved.id, content: text, reopened: saved.reopened, sentParts: 0, failureNotified: false }
          : await getPendingAgentTelegramUpdate(session.id, updateId);
        if (pending) {
          // On recovery, inspect the live DB session mode so a redelivered staff update never replays
          // a stale mode='human' switch or reopen notice after a later /close.
          const liveMode = isRecovery ? (await sessionByThread(String(threadId)))?.mode : "human";
          let delivered = false;
          if (session.channel === "telegram" && session.telegram_chat_id !== null && session.telegram_chat_id !== undefined) {
            // Deliver to the customer's Telegram chat inside the topic lock so replies and /close stay strictly ordered.
            try {
              let sentParts = pending.sentParts;
              await sendToChat(session.telegram_chat_id, pending.content, {
                skipParts: sentParts,
                onPartSent: async (count) => {
                  sentParts = count;
                  await recordAgentTelegramSentParts(updateId, count);
                },
              });
              delivered = true;
            } catch (err) {
              log.error(err);
              const permanent = isPermanentTelegramError(err);
              if (permanent) {
                await failAgentTelegramUpdate(updateId);
                ctx.emit({ type: "delivery_failed", sessionId: session.id, channel: "telegram", messageId: pending.id, error: String((err as Error)?.message ?? err).slice(0, 200) });
              } else {
                deliveryError = err;
              }
              if (await claimAgentTelegramFailureNotice(updateId)) {
                const noticeText = pending.reopened && liveMode === "human"
                  ? msgNotices.reopenedDeliveryFailed
                  : msgNotices.deliveryFailed;
                notices.push(async () => {
                  try {
                    await sendToTopic(threadId, noticeText);
                  } catch (noticeErr) {
                    log.error(noticeErr);
                    await resetAgentTelegramFailureNotice(updateId).catch((resetErr) => log.error(resetErr));
                  }
                });
              }
            }
            if (delivered) {
              await completeAgentTelegramUpdate(updateId);
              ctx.emit({ type: "agent_reply_delivered", sessionId: session.id, channel: "telegram", messageId: pending.id });
              if (pending.reopened && liveMode === "human") {
                notices.push(() => sendToTopic(threadId, msgNotices.reopenedTelegram));
              }
            }
          } else {
            if (pending.reopened && liveMode === "human") {
              publish(session.id, { type: "mode", mode: "human" });
              presence(session.channel)?.handedOver(session.id);
            }
            publish(session.id, { type: "message", id: pending.id, content: pending.content });
            await completeAgentTelegramUpdate(updateId);
            delivered = true;
            ctx.emit({ type: "agent_reply_delivered", sessionId: session.id, channel: session.channel ?? "web", messageId: pending.id });
            if (liveMode === "human") {
              notices.push(pending.reopened ? () => sendToTopic(threadId, msgNotices.reopenedWeb) : async () => { await presence(session.channel)?.agentReplied(session.id); });
            }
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
    if (deliveryError) throw deliveryError;
  }

  async function handlePrivateCustomer(msg: TelegramMessage, updateId: number, log: ChatLogger) {
    const chatId = msg.chat.id;
    const previous = privatePending.get(chatId);
    const turn = Promise.withResolvers<void>();
    privatePending.set(chatId, turn.promise);
    try {
      if (previous) await previous.catch(() => {});
      const deliverSavedReply = async (replyText: string, initialSentParts: number) => {
        let delivered = initialSentParts;
        try {
          await sendToChat(chatId, replyText, {
            skipParts: delivered,
            onPartSent: async (count) => {
              delivered = count;
              await recordCustomerTelegramSentParts(updateId, count);
            },
          });
        } catch (err) {
          if (isPermanentTelegramError(err)) {
            log.error(err);
            await failCustomerTelegramUpdate(updateId);
            return;
          }
          throw err;
        }
        await completeCustomerTelegramUpdate(updateId);
      };

      const existingUpdate = await getCustomerTelegramUpdate(updateId);
      if (existingUpdate?.status === "done" || existingUpdate?.status === "failed") return;
      if (existingUpdate && existingUpdate.reply !== null) {
        await deliverSavedReply(existingUpdate.reply, existingUpdate.sent_parts);
        return;
      }

      const { turn: turnPlugin } = ctx;
      const { botTexts } = settings;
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
      if (record.status === "done" || record.status === "failed") return;
      if (record.reply !== null) {
        await deliverSavedReply(record.reply, record.sent_parts);
        return;
      }
      let userMessageId = record.user_message_id;
      let sentParts = record.sent_parts;

      const sendReplyAndComplete = async (replyText: string) => {
        await saveCustomerTelegramReply(updateId, replyText, userMessageId);
        await deliverSavedReply(replyText, sentParts);
      };

      const resolveHandoffThread = async () => {
        const live = await getSessionByTelegramChat(chatId);
        return live?.handoff_thread ?? session.handoff_thread;
      };

      const forwardPayloadToStaff = async (payload: { text: string } | { place: Place }, thread: string) => {
        if ((ctx.agent as { [TELEGRAM_AGENT]?: true } | undefined)?.[TELEGRAM_AGENT]) {
          const threadId = Number(thread);
          const { staff } = ctx.handoff;
          if ("place" in payload) {
            if (sentParts < 1) {
              await settings.bot.sendLocationToTopic(
                threadId,
                payload.place.latitude,
                payload.place.longitude,
                payload.place.accuracy,
              );
              sentParts = 1;
              await recordCustomerTelegramSentParts(updateId, sentParts);
            }
            await sendToTopic(threadId, staff.customerLocation(payload.place), {
              skipParts: Math.max(0, sentParts - 1),
              onPartSent: async (count) => {
                sentParts = 1 + count;
                await recordCustomerTelegramSentParts(updateId, sentParts);
              },
            });
          } else {
            await sendToTopic(threadId, staff.customer(payload.text), {
              skipParts: sentParts,
              onPartSent: async (count) => {
                sentParts = count;
                await recordCustomerTelegramSentParts(updateId, sentParts);
              },
            });
          }
        } else if (sentParts === 0) {
          await forwardToAgent(thread, payload);
          sentParts = 1;
          await recordCustomerTelegramSentParts(updateId, sentParts);
        }
      };

      const forwardAndComplete = async (payload: { text: string } | { place: Place }, storedText: string) => {
        const thread = await resolveHandoffThread();
        if (!thread) throw new Error("Cannot forward message: session has no handoff thread");
        // Atomically store the user message and bind user_message_id before forwarding so a storage failure
        // never forwards twice and never leaves an unbound duplicate row on retry.
        if (userMessageId === null) {
          userMessageId = await addCustomerTelegramUserMessage(session.id, updateId, storedText);
        }
        await forwardPayloadToStaff(payload, thread);
        await completeCustomerTelegramUpdate(updateId);
      };

      const runHandoffCommand = async () => {
        if (humanNote && userMessageId === null) {
          userMessageId = await addCustomerTelegramUserMessage(session.id, updateId, humanNote.slice(0, MAX_CHARS));
        }
        let transitioned = false;
        let handoffFailed = false;
        try {
          transitioned = await handoff(session.id, undefined, undefined, undefined, ctx.handoff.staff.source.customerRequest);
        } catch (err) {
          log.error(err);
          handoffFailed = true;
        }
        if (handoffFailed) {
          await sendReplyAndComplete(botTexts.unavailable[language]);
          return;
        }
        // If another path (such as a staff reply or concurrent handoff) already switched the session to human
        // before this update ran handoff(), forward humanNote only when userMessageId was not already covered
        // by a handoff summary, and re-read the live handoff_thread so a newly opened topic is seen immediately.
        const coveredBySummary = userMessageId !== null && userMessageId <= handoffSummaryMaxMessageId(session.id);
        if (!transitioned && humanNote && !coveredBySummary) {
          const thread = await resolveHandoffThread();
          if (!thread) throw new Error("Cannot forward message: session has no handoff thread");
          await forwardPayloadToStaff({ text: humanNote }, thread);
        }
        await markCustomerTelegramHandoffDone(updateId);
        sentParts = 0;
        await sendReplyAndComplete(turnPlugin.text.connecting[language]);
      };

      // Recovery path when a previous attempt already chose a processing kind but failed before
      // saving a reply or finishing: bypass rate limits and follow the persisted kind regardless
      // of whether session.mode has since changed.
      if (record.kind === "ai") {
        await sendReplyAndComplete(botTexts.unavailable[language]);
        return;
      }
      if (record.kind === "handoff_done") {
        // Handoff and note delivery already completed for this update: never re-run handoff() or reopen a closed session.
        await sendReplyAndComplete(turnPlugin.text.connecting[language]);
        return;
      }
      if (record.kind === "handoff") {
        await runHandoffCommand();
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

      const limits = await turnPlugin.settings();
      const limitMessage = (rejection: Parameters<typeof turnPlugin.limitNotice>[1]) =>
        turnPlugin.limitNotice(language, rejection, limits).message;

      if (humanMatch) {
        if (session.mode === "human") {
          if (humanNote) {
            const limited = await ctx.rateLimit.admit(
              { ip: `tg:${chatId}`, session: session.id, action: "message", countDaily: false },
              limits,
              turnPlugin.rateLimit,
              (warning) => log.warn(warning),
            );
            if (limited) {
              ctx.emit({ type: "rate_limited", sessionId: session.id, channel: "telegram", window: limited.window });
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
          const limited = await ctx.rateLimit.admit(
            { ip: `tg:${chatId}`, session: session.id, action: "handoff", countDaily: false },
            limits,
            turnPlugin.rateLimit,
            (warning) => log.warn(warning),
          );
          if (limited) {
            ctx.emit({ type: "rate_limited", sessionId: session.id, channel: "telegram", window: limited.window });
            await sendReplyAndComplete(limitMessage(limited));
            return;
          }
        }
        await setCustomerTelegramUpdateKind(updateId, "handoff");
        await runHandoffCommand();
        return;
      }

      if (!rawText && !place) {
        await sendReplyAndComplete(botTexts.unsupported[language]);
        return;
      }

      const limited = await ctx.rateLimit.admit(
        { ip: `tg:${chatId}`, session: session.id, action: "message", countDaily: session.mode !== "human" && !place },
        limits,
        turnPlugin.rateLimit,
        (warning) => log.warn(warning),
      );
      if (limited) {
        ctx.emit({ type: "rate_limited", sessionId: session.id, channel: "telegram", window: limited.window });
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
        settings: limits,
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

  return { handleSupportTopic, handlePrivateCustomer, isSecret, sendToChat, supportNotices, settings, shouldRemindMainArea };
}

// POST /telegram/webhook - handles both:
// 1) private customer messages to the bot (same AI rules as website chat, plus location sharing and /human), and
// 2) support staff replies and /close in forum topics of the support supergroup.
export function telegramWebhook(chat: object, telegramSettings: TelegramChatSettings) {
  const { handleSupportTopic, handlePrivateCustomer, isSecret, sendToChat, supportNotices, settings, shouldRemindMainArea } =
    createTelegramHandlers(chat, telegramSettings);
  return async (app: FastifyInstance) => {
    app.post("/telegram/webhook", async (request, reply) => {
      if (!isSecret(request.headers["x-telegram-bot-api-secret-token"])) return reply.code(401).send();

      const parsed = parseWebhookUpdate(request.body);
      if (parsed.kind === "invalid") {
        request.log.warn({ reason: parsed.reason }, "Ignoring malformed Telegram webhook update");
        return reply.send();
      }
      if (parsed.kind === "ignore") return reply.send();

      const { updateId, message: msg } = parsed;

      const isSupportGroup = String(msg.chat.id) === settings.supportChatId;
      // Allow anonymous admins posting as the support supergroup itself (GroupAnonymousBot + sender_chat == chat),
      // while ignoring our own bot, other bots, and any external/channel sender_chat posts (even when `from` is omitted).
      const isAnonymousSupportAdmin = Boolean(
        isSupportGroup &&
        msg.sender_chat?.id === msg.chat.id &&
        (!msg.from || msg.from.id === GROUP_ANONYMOUS_BOT_ID || msg.from.username === "GroupAnonymousBot"),
      );
      if (msg.sender_chat && !isAnonymousSupportAdmin) return reply.send();
      if (msg.from?.is_bot && !isAnonymousSupportAdmin) return reply.send();

      if (msg.chat.type === "private") {
        await handlePrivateCustomer(msg, updateId, request.log);
        return reply.send();
      }

      if (!isSupportGroup) return reply.send();
      const text = msg.text?.trim();
      if (!msg.message_thread_id || msg.message_thread_id === 1) {
        if (text && !text.startsWith("/") && shouldRemindMainArea()) {
          await sendToChat(settings.supportChatId, supportNotices().mainAreaReminder).catch((err) => request.log.error(err));
        }
        return reply.send();
      }
      await handleSupportTopic(msg, updateId, request.log, isAnonymousSupportAdmin);
      return reply.send();
    });
  };
}
