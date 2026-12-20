import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Chat } from "@n2ns/aidesk-core";
import { chatContext, presenceOf } from "@n2ns/aidesk-core/internal";
import type { Place } from "@n2ns/aidesk-core/store";
import { isPermanentTelegramError, TelegramApiError, type SendPartsOptions, type TelegramBot } from "./bot.js";
import { TELEGRAM_AGENT, telegramThread, telegramTopic } from "./channel.js";
import { resolveTelegramSettings, type TelegramChatSettings } from "./settings.js";
import type { ChatLogger, ChatMessage } from "@n2ns/aidesk-core/types";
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

// Fields of Telegram service messages (a member joined, a title changed, a message was pinned, a topic was edited,
// closed or reopened, ...): such updates are no message of a person and are ignored.
const SERVICE_FIELDS = [
  "new_chat_members", "left_chat_member", "new_chat_title", "new_chat_photo", "delete_chat_photo", "group_chat_created",
  "supergroup_chat_created", "channel_chat_created", "message_auto_delete_timer_changed", "migrate_to_chat_id",
  "migrate_from_chat_id", "pinned_message", "users_shared", "chat_shared", "write_access_allowed",
  "proximity_alert_triggered", "boost_added", "chat_background_set", "forum_topic_created", "forum_topic_edited",
  "forum_topic_closed", "forum_topic_reopened", "general_forum_topic_hidden", "general_forum_topic_unhidden",
  "video_chat_scheduled", "video_chat_started", "video_chat_ended", "video_chat_participants_invited",
  "giveaway_created", "giveaway_completed",
];

const MAX_HISTORY = 19;
const GROUP_ANONYMOUS_BOT_ID = 1087968824;
const MAX_CHARS = 1000;

// True when text contains Latin letters and no letters from any other script (for example a Latin place name).
function telegramError(err: unknown): TelegramApiError | undefined {
  return err instanceof TelegramApiError ? err
    : err instanceof Error && err.cause instanceof TelegramApiError ? err.cause : undefined;
}

function isLatinOnly(text: string): boolean {
  return /\p{Script=Latin}/u.test(text) && !/(?!\p{Script=Latin})\p{L}/u.test(text);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A copy of the update with U+0000 replaced by U+FFFD in every string and key: the stored update never holds NUL (it was
// stored this way when it went to PostgreSQL jsonb, which cannot hold it, and is kept the same).
function withoutNul(value: unknown): unknown {
  if (typeof value === "string") return value.includes("\0") ? value.replaceAll("\0", "\uFFFD") : value;
  if (Array.isArray(value)) return value.map(withoutNul);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [withoutNul(key) as string, withoutNul(item)]));
  }
  return value;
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
  const telegramStore = createTelegramStore(ctx.db, { bumpSessionEpoch: ctx.queue.bumpSessionEpoch, emit: ctx.emit });
  const {
    addCustomerTelegramUserMessage, agentUpdateSeen, claimCustomerTelegramUpdate, closeFromTelegram,
    completeCustomerTelegramUpdate, ensureTelegramSession, failCustomerTelegramUpdate, getCustomerTelegramUpdate,
    getSessionByTelegramChat, markCustomerTelegramHandoffDone, recordAgentUpdate, recordCustomerTelegramSentParts,
    saveCustomerTelegramReply, sessionByThread, setCustomerTelegramUpdateKind,
  } = telegramStore;
  const publish = ctx.live.publish;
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

  // The customer's Telegram language matched against the site's languages (the same tag, a site language the code
  // starts with, then the same language: "zh-hans" matches "zh-CN"); otherwise the site's first language.
  function localeFromCode(code?: string): string {
    const locales = ctx.turn.locales;
    const lower = code?.toLowerCase() ?? "";
    if (!lower) return locales[0];
    const language = (tag: string) => tag.toLowerCase().split(/[-_]/)[0];
    return locales.find((locale) => locale.toLowerCase() === lower)
      ?? locales.find((locale) => lower.startsWith(locale.toLowerCase()))
      ?? locales.find((locale) => language(locale) === language(lower))
      ?? locales[0];
  }

  async function handleSupportTopic(msg: TelegramMessage, updateId: number, log: ChatLogger, isAnonymousAdmin = false) {
    const threadId = msg.message_thread_id!;
    const thread = telegramThread(String(msg.chat.id), threadId);
    const text = msg.text?.trim();
    const previous = topicPending.get(threadId);
    const turn = Promise.withResolvers<void>();
    topicPending.set(threadId, turn.promise);
    // Bind queued commands to the handoff observed on arrival. Even a failed
    // lookup must wait its turn before releasing the next writer.
    const [, snapshot] = await Promise.allSettled([previous, sessionByThread(thread)]);
    const notices: (() => Promise<void>)[] = [];
    try {
      if (snapshot.status === "rejected") throw snapshot.reason;
      // If a queued update arrived while the session was in AI mode and an earlier queued reply in this
      // same topic just reopened it to human, refresh the session so a following /close or non-text sees human.
      const session = previous && snapshot.value?.mode === "ai"
        ? await sessionByThread(thread)
        : snapshot.value;
      if (!session) {
        if (text) ctx.logger.warn("Ignoring a Telegram staff message in an unmapped topic");
        return;
      }

      const msgNotices = supportNotices();
      if (text && /^\/close(@\w+)?$/i.test(text)) {
        // the handoff the session has once its serialized work is ours, not the one seen on arrival
        const closed = await ctx.queue.runSerially(session.id, async () => {
          const current = await sessionByThread(thread);
          return current?.id === session.id ? closeFromTelegram(current, updateId) : false;
        });
        if (closed) {
          void presenceOf(ctx, session.channel)?.handedBack(session.id).catch((err) => log.error(err));
          publish(session.id, { type: "mode", mode: "ai" });
          notices.push(() => sendToTopic(threadId, msgNotices.closed));
        }
      } else if (text?.startsWith("/")) {
        notices.push(() => sendToTopic(threadId, msgNotices.unknownCommand));
      } else if (!text) {
        notices.push(() => sendToTopic(threadId, session.mode === "human" ? msgNotices.humanNonText : msgNotices.closedNonText));
      } else {
        // a redelivered or retried update, or one an earlier version already handled, stores nothing
        if (await agentUpdateSeen(updateId)) return;
        // stored with its delivery row in one statement; the core outbox sends it to the customer
        const stored = await (chat as Chat).agentReply(thread, text, `telegram:${updateId}`);
        if (stored.kind === "busy") throw new Error("The session is busy; the update is retried");
        if (stored.kind !== "stored") return;
        await recordAgentUpdate(updateId, stored.messageId, stored.reopened);
        if (stored.reopened) {
          const reopenedText = session.channel === "telegram" ? msgNotices.reopenedTelegram : msgNotices.reopenedWeb;
          notices.push(() => sendToTopic(threadId, reopenedText));
        }
        if (isAnonymousAdmin && shouldRemindAnon(threadId)) {
          notices.push(() => sendToTopic(threadId, msgNotices.anonymousAdminReminder));
        }
      }
    } finally {
      turn.resolve();
      if (topicPending.get(threadId) === turn.promise) topicPending.delete(threadId);
    }
    // notices in the support group never fail the update: the staff action is already stored
    for (const sendNotice of notices) await sendNotice().catch((err) => log.error(err));
  }

  // The private updates of one Telegram chat run one at a time (the chat's own queue, entered first, so a first
  // message that creates the session is serialized too), and a known customer's update also in the session's
  // serialized work, like staff replies and web messages of the same session.
  async function handlePrivateCustomer(msg: TelegramMessage, updateId: number, log: ChatLogger) {
    return ctx.queue.runSerially(`telegram-chat:${msg.chat.id}`, async (chatSignal) => {
      const known = await getSessionByTelegramChat(msg.chat.id);
      if (!known) return handlePrivateCustomerSerialized(msg, updateId, log, chatSignal);
      return ctx.queue.runSerially(known.id, (sessionSignal) => {
        const signals = [chatSignal, sessionSignal].filter((signal): signal is AbortSignal => signal !== undefined);
        return handlePrivateCustomerSerialized(msg, updateId, log, signals.length > 0 ? AbortSignal.any(signals) : undefined);
      });
    });
  }

  async function handlePrivateCustomerSerialized(msg: TelegramMessage, updateId: number, log: ChatLogger, lockSignal?: AbortSignal) {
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
      // private updates reach here only when the customer role (and so its texts) is enabled
    const botTexts = settings.botTexts!;
      const rawText = msg.text?.trim();
      const place = parseTelegramLocation(msg.location, msg.date);
      const existing = await getSessionByTelegramChat(chatId);

      const startMatch = rawText?.match(/^\/start(?:@\w+)?(?:\s|$)/i);
      const humanMatch = rawText?.match(/^\/(human|agent|staff)(?:@\w+)?(?:\s+([\s\S]+))?$/i);
      const humanNote = humanMatch?.[2]?.trim();
      // a stored locale the site no longer has is replaced like a new customer's
      const storedLocale = existing && ctx.turn.locales.includes(existing.locale) ? existing.locale : undefined;
      const fallbackLocale = storedLocale ?? localeFromCode(msg.from?.language_code);
      const languageSample = startMatch ? undefined : humanMatch ? humanNote : rawText;
      let language = languageSample ? turnPlugin.languageOf(languageSample, fallbackLocale) : fallbackLocale;
      // Keep the session's language when the customer answers a place prompt with a Latin-only place name (e.g. "Rue de Rivoli").
      if (existing && languageSample && !humanMatch && language !== fallbackLocale && isLatinOnly(languageSample)) {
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

      const noHumanText = () => botTexts.noHuman?.[language] ?? botTexts.noHuman?.[ctx.turn.locales[0]] ?? botTexts.unavailable[language];

      const sendReplyAndComplete = async (replyText: string) => {
        await saveCustomerTelegramReply(updateId, replyText, userMessageId);
        await deliverSavedReply(replyText, sentParts);
      };

      const resolveHandoffThread = async () => {
        const live = await getSessionByTelegramChat(chatId);
        return live?.handoff_thread ?? session.handoff_thread;
      };

      const sendPayloadToStaff = async (payload: { text: string } | { place: Place }, thread: string) => {
        if ((ctx.agent as { [TELEGRAM_AGENT]?: true } | undefined)?.[TELEGRAM_AGENT]) {
          const threadId = telegramTopic(settings.supportChatId!, thread);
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

      const forwardPayloadToStaff = async (payload: { text: string } | { place: Place }, thread: string) => {
        try {
          await forwardToAgent(thread, payload, session.id, userMessageId ?? undefined, async (target) => {
            if (target !== thread) sentParts = 0;
            await sendPayloadToStaff(payload, target);
          });
          return true;
        } catch (err) {
          const api = telegramError(err);
          if (api?.method !== "createForumTopic" || !api.notDelivered || api.httpStatus === 429 || api.errorCode === 429) throw err;
          const result = await ctx.store.closeHumanSession(session.id, "unreachable", thread);
          if (!result) throw err;
          if (result.closed) publish(session.id, { type: "mode", mode: "ai" });
          sentParts = 0;
          await sendReplyAndComplete(botTexts.unavailable[language]);
          return false;
        }
      };

      const forwardAndComplete = async (payload: { text: string } | { place: Place }, storedText: string) => {
        const thread = await resolveHandoffThread();
        if (!ctx.agent || !thread || ctx.agent.acceptsThread?.(thread) === false) {
          sentParts = 0;
          await sendReplyAndComplete(botTexts.unavailable[language]);
          return;
        }
        // Atomically store the user message and bind user_message_id before forwarding so a storage failure
        // never forwards twice and never leaves an unbound duplicate row on retry.
        if (userMessageId === null) {
          userMessageId = await addCustomerTelegramUserMessage(session.id, updateId, storedText);
        }
        if (!await forwardPayloadToStaff(payload, thread)) return;
        await completeCustomerTelegramUpdate(updateId);
      };

      const runHandoffCommand = async () => {
        if (!ctx.agent) {
          await sendReplyAndComplete(noHumanText());
          return;
        }
        if (humanNote && userMessageId === null) {
          userMessageId = await addCustomerTelegramUserMessage(session.id, updateId, humanNote.slice(0, MAX_CHARS));
        }
        let transitioned = false;
        let handoffFailed = false;
        try {
          transitioned = await handoff(session.id, undefined, undefined, undefined, ctx.handoff?.staff.source.customerRequest);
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
          if (!await forwardPayloadToStaff({ text: humanNote }, thread)) return;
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

      const sharedPlace = place ?? session.shared_location ?? undefined;
      const limits = await turnPlugin.settings(
        { sessionId: session.id, channel: "telegram", locale: language, ...(sharedPlace ? { place: sharedPlace } : {}) }, lockSignal,
      );
      lockSignal?.throwIfAborted();
      ctx.idle.remember(session.id, limits);
      const limitMessage = (rejection: Parameters<typeof turnPlugin.limitNotice>[1]) =>
        turnPlugin.limitNotice(language, rejection, limits).message;

      if (humanMatch) {
        if (!ctx.agent) {
          await sendReplyAndComplete(noHumanText());
          return;
        }
        if (session.mode === "human") {
          if (humanNote) {
            const limited = await ctx.rateLimit.admit(
              { ip: `tg:${chatId}`, session: session.id, action: "message", countDaily: false },
              limits,
              turnPlugin.rateLimit,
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
        {
          ip: `tg:${chatId}`, session: session.id, action: "message",
          // the same rule as the web channel: the plugin decides whether a turn counts against the daily limits
          countDaily: session.mode !== "human" && (turnPlugin.countsTowardDailyLimit?.({
            channel: "telegram",
            content: place ? botTexts.myLocation[language] : rawText!.slice(0, MAX_CHARS),
            place,
            language,
          }) ?? true),
        },
        limits,
        turnPlugin.rateLimit,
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
        // a shared location reaches the model as text (the stored form: the words with the place and its map link)
        { role: "user", content: place ? stored : content },
      ];

      const result = await runAiTurn({
        session,
        siteLocale: language,
        language: language,
        sessionLocale: fallbackLocale,
        messages,
        lastContent: content,
        stored,
        place,
        settings: limits,
        lockSignal,
        signal: lockSignal ? AbortSignal.any([AbortSignal.timeout(45_000), lockSignal]) : AbortSignal.timeout(45_000),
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

  return { handleSupportTopic, handlePrivateCustomer, isSecret, sendToChat, supportNotices, settings, shouldRemindMainArea, ctx, telegramStore };
}

// For this package's tests: retries the due stored updates of a webhook now instead of on the next sweep.
export const TELEGRAM_WEBHOOK_RETRY = Symbol.for("n2n-aidesk.telegram-webhook-retry");

const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 5 * 60_000;
const GIVE_UP_MS = 24 * 60 * 60_000;
const SWEEP_MS = 5_000;

// A chat can serve the same webhook on multiple Fastify instances, each with its own sweep.
const handlingByChat = new WeakMap<object, Set<number>>();

// POST /telegram/webhook - handles both:
// 1) private customer messages to the bot (same AI rules as website chat, plus location sharing and /human), and
// 2) support staff replies and /close in forum topics of the support supergroup.
// Every update is stored first (only a failed store answers 500, so Telegram redelivers it) and then handled; a failed
// handling still answers 200 and is retried from the stored update with backoff, so one failing update never holds up
// the bot's queue. Staff replies reach customers through the core delivery outbox, never inside this request.
export function webhookFor(chat: object, telegramSettings: TelegramChatSettings) {
  const handlers = createTelegramHandlers(chat, telegramSettings);
  const { handleSupportTopic, handlePrivateCustomer, isSecret, sendToChat, supportNotices, settings, shouldRemindMainArea, ctx, telegramStore } = handlers;
  let sweep: NodeJS.Timeout | undefined;
  let sweeping: Promise<void> | undefined;
  // the stored updates being handled now: a second delivery of one of them is left alone
  const handling = handlingByChat.get(chat) ?? new Set<number>();
  handlingByChat.set(chat, handling);

  // Share the startup lookup with commands arriving before it finishes. A failed lookup is retryable.
  let username: Promise<string> | undefined;
  function botUsername() {
    return username ??= settings.bot.call<{ username?: string }>("getMe", {}).then((me) => {
      if (!me?.username) throw new Error("Telegram getMe returned no username");
      return me.username.toLowerCase();
    }).catch((error) => {
      username = undefined;
      throw error;
    });
  }

  async function dispatch(parsed: { updateId: number; message: TelegramMessage }, log: ChatLogger) {
    const { updateId, message: msg } = parsed;
    if (SERVICE_FIELDS.some((field) => (msg as Record<string, unknown>)[field] !== undefined)) return;

    const isSupportGroup = String(msg.chat.id) === settings.supportChatId;
    // Allow anonymous admins posting as the support supergroup itself (GroupAnonymousBot + sender_chat == chat),
    // while ignoring our own bot, other bots, and any external/channel sender_chat posts (even when `from` is omitted).
    const isAnonymousSupportAdmin = Boolean(
      isSupportGroup &&
      msg.sender_chat?.id === msg.chat.id &&
      (!msg.from || msg.from.id === GROUP_ANONYMOUS_BOT_ID || msg.from.username === "GroupAnonymousBot"),
    );
    if (msg.sender_chat && !isAnonymousSupportAdmin) return;
    if (msg.from?.is_bot && !isAnonymousSupportAdmin) return;
    if (msg.chat.type === "private" ? !settings.botTexts : !isSupportGroup) return;

    const text = msg.text?.trim();
    const target = text?.match(/^\/\w+@(\w+)/)?.[1];
    if (target && target.toLowerCase() !== await botUsername()) return;

    if (msg.chat.type === "private") {
      await handlePrivateCustomer(msg, updateId, log);
      return;
    }

    if (!msg.message_thread_id || msg.message_thread_id === 1) {
      if (text && !text.startsWith("/") && shouldRemindMainArea()) {
        await sendToChat(settings.supportChatId!, supportNotices().mainAreaReminder).catch((err) => log.error(err));
      }
      return;
    }
    await handleSupportTopic(msg, updateId, log, isAnonymousSupportAdmin);
  }

  // Handles a stored update once: a second delivery while it is being handled, or after it is done, does nothing.
  // received: the update as parsed from the request, used instead of the stored copy (which has NUL replaced)
  async function handleStored(updateId: number, log: ChatLogger, received?: ParsedUpdate) {
    if (handling.has(updateId)) return;
    handling.add(updateId);
    try {
      const claimed = await telegramStore.claimInbound(updateId);
      if (!claimed) return;
      const parsed = received ?? parseWebhookUpdate(claimed.payload);
      try {
        if (parsed.kind === "message") await dispatch(parsed, log);
        await telegramStore.finishInbound(updateId);
      } catch (err) {
        log.error(err);
        const error = String((err as Error)?.message ?? err).slice(0, 200);
        if (claimed.age_ms >= GIVE_UP_MS) {
          if (await telegramStore.failInbound(updateId, error)) {
            ctx.emit({ type: "inbound_failed", channel: "telegram", updateId: String(updateId), error });
          }
          return;
        }
        // Telegram's retry_after of a 429 replaces the backoff, as in the core outbox
        const retryAfter = telegramError(err)?.retryAfter;
        const delay = typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : Math.min(BASE_DELAY_MS * 2 ** Math.max(0, claimed.attempts - 1), MAX_DELAY_MS);
        await telegramStore.retryInbound(updateId, delay / 1000, error);
      }
    } finally {
      handling.delete(updateId);
    }
  }

  // Retries the stored updates whose handling failed, when their backoff is over.
  async function retryDue() {
    // In-flight rows stay pending until their handlers finish. Leave room for a full batch behind them.
    const batchSize = 20;
    const due = await telegramStore.dueInbound(batchSize + handling.size);
    for (const updateId of due.filter(id => !handling.has(id)).slice(0, batchSize)) {
      await handleStored(updateId, ctx.logger).catch((err) => ctx.logger.error(err));
    }
  }

  const plugin = async (app: FastifyInstance) => {
    app.addHook("onReady", async () => {
      void botUsername().catch(() => ctx.logger.warn("Telegram getMe failed; will retry on addressed commands"));
      if (sweep) clearInterval(sweep);
      sweep = setInterval(() => {
        if (!sweeping) sweeping = retryDue().catch((err) => ctx.logger.error(err)).finally(() => { sweeping = undefined; });
      }, SWEEP_MS);
      sweep.unref?.();
    });
    app.addHook("onClose", async () => {
      if (sweep) clearInterval(sweep);
      sweep = undefined;
      await sweeping;
    });

    app.post("/telegram/webhook", async (request, reply) => {
      if (!isSecret(request.headers["x-telegram-bot-api-secret-token"])) return reply.code(401).send();

      const parsed = parseWebhookUpdate(request.body);
      if (parsed.kind === "invalid") {
        request.log.warn({ reason: parsed.reason }, "Ignoring malformed Telegram webhook update");
        return reply.send();
      }
      if (parsed.kind === "ignore") return reply.send();
      try {
        await telegramStore.storeInbound(parsed.updateId, withoutNul(request.body));
      } catch (err) {
        request.log.error(err);
        return reply.code(500).send();
      }
      await handleStored(parsed.updateId, request.log, parsed).catch((err) => request.log.error(err));
      return reply.send();
    });
  };
  return Object.assign(plugin, { [TELEGRAM_WEBHOOK_RETRY]: retryDue });
}
