import { extractCustomerContact } from "./contact.js";
import { capabilitiesOf, presenceOf, type ChatContext } from "./context.js";
import { isNotDelivered } from "./handoff.js";
import { clearToolResults } from "./tool-results.js";
import { TimeLimitExceeded } from "./time-limit.js";
import { isPendingHandoffActive, type Mode, type Place, type Session } from "./store.js";
import type { ChatLogger, ChatMessage, CoreChatSettings, LimitNotice, RateLimitRejection } from "./types.js";

const MAX_HISTORY = 19;
const MAX_CHARS = 1000;
const NOT_PASSED_ON = "The message could not be passed on";
// The message may have reached staff: a client resends it under a new clientMessageId.
export const DELIVERY_UNKNOWN = "chat_delivery_unknown";

export type CustomerMessageInput = {
  // the customer channel id ("web", "telegram", …); a session of another channel is not found
  channel: string;
  sessionId: string;
  // the site locale the customer's client uses
  locale: string;
  content: string;
  place?: Place;
  // one per message, reused only when resending the same message (see docs/protocol.md)
  clientMessageId?: string;
  // read-only hint for plugins that tighten validation; never sent to the model
  clientPreviousReply?: string;
  // the client's address for rate limits (an IP address, or a channel-specific key such as "tg:<chat id>")
  rateKey: string;
  // kept on the session when this message creates it
  ip?: string;
  signal: AbortSignal;
  log?: ChatLogger;
};

export type CustomerMessageResult =
  | { kind: "reply"; text: string; action?: string }
  // the message went to staff (or had already, for a resent clientMessageId); mode is the session's mode
  | { kind: "forwarded"; mode: Mode }
  | { kind: "limited"; rejection: RateLimitRejection; notice: LimitNotice }
  | { kind: "error"; statusCode: 404 | 409 | 502; error: string; code?: typeof DELIVERY_UNKNOWN }
  // the client went away before the turn started
  | { kind: "aborted" };

export type HandoffRequestInput = {
  channel: string;
  sessionId: string;
  locale: string;
  rateKey: string;
  ip?: string;
  // shown to staff with the handoff summary
  note?: string;
  // the source line of the summary (defaults to the plugin's staff.source.button)
  source?: string;
  log?: ChatLogger;
};

// The handoff request of a chat without an agent channel (HandoffRequestResult "unavailable").
export const HANDOFF_UNAVAILABLE = "chat_handoff_unavailable";

export type HandoffRequestResult =
  | { kind: "human" }
  // the chat has no agent channel: nothing was stored, the conversation stays with the AI
  | { kind: "unavailable" }
  // the channel asks for contact details first: prompt is stored and shown; the next message starts the handoff
  | { kind: "ask-contact"; prompt: string }
  | { kind: "limited"; rejection: RateLimitRejection; notice: LimitNotice }
  | { kind: "error"; statusCode: 404 | 502; error: string };

export type AgentReplyResult =
  | { kind: "stored"; sessionId: string; messageId: number; reopened: boolean }
  // the same idempotency key was stored before
  | { kind: "duplicate"; sessionId: string }
  | { kind: "unknown-thread" }
  // the session's serialized work did not finish in time (see sessionLockTimeoutMs)
  | { kind: "busy"; sessionId: string };

export type CloseHumanResult =
  | { kind: "closed" | "not-human" | "busy"; sessionId: string }
  | { kind: "unknown-thread" };

export type Inbound = ReturnType<typeof createInbound>;

// The calls channels make into a Chat when a customer or staff member acts. Each runs serialized per session.
export function createInbound(ctx: ChatContext) {
  const store = ctx.store;
  // serialized per session; work that ran past its time limit answers 502 instead of throwing
  const runSerially = async <T>(sessionId: string, fn: (signal?: AbortSignal) => Promise<T>, busy: T): Promise<T> => {
    try {
      return await ctx.queue.runSerially(sessionId, fn);
    } catch (err) {
      if (!(err instanceof TimeLimitExceeded)) throw err;
      ctx.logger.error(err);
      return busy;
    }
  };
  const BUSY = { kind: "error" as const, statusCode: 502 as const, error: "The session is busy" };

  // the rate limits of one message or handoff request, with the settings read for it
  async function limitedBy(
    input: { channel: string; sessionId: string; rateKey: string },
    action: "message" | "handoff",
    countDaily: boolean,
    language: string,
    settings: CoreChatSettings,
  ) {
    const rejection = await ctx.rateLimit.admit(
      { ip: input.rateKey, session: input.sessionId, action, countDaily }, settings, ctx.turn.rateLimit,
    );
    if (!rejection) return undefined;
    ctx.emit({ type: "rate_limited", sessionId: input.sessionId, channel: input.channel, window: rejection.window });
    return { kind: "limited" as const, rejection, notice: ctx.turn.limitNotice(language, rejection, settings) };
  }

  // A customer wrote: rate limits, storage, forwarding to staff in human mode, or one AI turn.
  function customerMessage(input: CustomerMessageInput): Promise<CustomerMessageResult> {
    const id = input.sessionId.toLowerCase();
    const log = input.log ?? ctx.logger;
    const { turn } = ctx;
    return runSerially<CustomerMessageResult>(id, async (lockSignal): Promise<CustomerMessageResult> => {
      const signal = lockSignal ? AbortSignal.any([input.signal, lockSignal]) : input.signal;
      if (signal.aborted) return { kind: "aborted" };
      let session: Session | undefined = await store.getSession(id);
      if (session && session.channel !== input.channel) return { kind: "error", statusCode: 404, error: "Unknown chat session" };
      const { content, place } = input;
      const language = turn.languageOf(content, input.locale);
      const asksContact = capabilitiesOf(ctx, input.channel).asksContactBeforeHandoff;
      const sharedPlace = place ?? session?.shared_location ?? undefined;
      const settings = await turn.settings(
        { sessionId: id, channel: input.channel, locale: language, ...(sharedPlace ? { place: sharedPlace } : {}) }, signal,
      );
      lockSignal?.throwIfAborted();
      if (session) ctx.idle.remember(id, settings);
      const countDaily = session?.mode !== "human" && !isPendingHandoffActive(session, settings.idleMinutes, asksContact) &&
        (turn.countsTowardDailyLimit?.({ channel: input.channel, content, place, language }) ?? true);
      const limited = await limitedBy({ ...input, sessionId: id }, "message", countDaily, language, settings);
      if (limited) return limited;
      if (!session || session.locale !== input.locale) {
        const creating = !session;
        session = await store.ensureSession(id, input.locale, input.ip ?? null, input.channel);
        if (!session) return { kind: "error", statusCode: 404, error: "Unknown chat session" };
        if (creating) ctx.idle.remember(id, settings);
      }
      // what is kept (back office, the history sent to staff): the customer's words plus their place
      const stored = turn.formatStored(content, place, input.locale);

      const key = input.clientMessageId;
      const finish = (result: CustomerMessageResult) => {
        if (key && (result.kind === "reply" || result.kind === "forwarded")) {
          clearToolResults(ctx.db, id, key);
        }
        return result;
      };
      let rejectedId: number | undefined;
      if (key) {
        const prior = await store.priorForward(id, key);
        if (prior?.delivered) return finish({ kind: "forwarded", mode: session.mode });
        if (prior && !prior.rejected) return { kind: "error", statusCode: 502, error: NOT_PASSED_ON, code: DELIVERY_UNKNOWN };
        if (prior && session.mode === "human") rejectedId = prior.id;
        else if (prior) await store.releaseForwardKey(prior.id);
      }
      if (session.mode === "human") return finish(await forwardHuman(session, id, stored, content, place, key, rejectedId, log));

      const recent = place ? [] : await store.listRecentMessages(id, MAX_HISTORY);
      const messages: ChatMessage[] = [
        ...recent.map((m) => {
          const role: ChatMessage["role"] = m.role === "user" ? "user" : "assistant";
          const text = turn.historyContent ? turn.historyContent(m.content, role) : m.content;
          return { role, content: text.slice(0, MAX_CHARS) };
        }),
        // a shared location reaches the model as text (the stored form: the words with the place and its map link)
        { role: "user", content: place ? stored : content },
      ];
      const result = await ctx.turns.runAiTurn({
        session,
        siteLocale: input.locale,
        language,
        messages,
        clientPreviousReply: input.clientPreviousReply,
        clientMessageId: key,
        lastContent: content,
        stored,
        place,
        settings,
        lockSignal,
        signal,
        log,
      });
      if (result.kind === "error") {
        // A keyed message stored during this turn but not confirmed may already have reached staff.
        const unknown = result.statusCode === 502 && key !== undefined &&
          await store.priorForward(id, key).then((prior) => prior !== undefined && !prior.delivered, () => true);
        return { kind: "error", statusCode: result.statusCode, error: result.error, ...(unknown ? { code: DELIVERY_UNKNOWN } : {}) };
      }
      return finish(result.kind === "forwarded" ? { kind: "forwarded", mode: "human" } : result);
    }, BUSY);
  }

  async function forwardHuman(
    session: Session,
    id: string,
    stored: string,
    content: string,
    place: Place | undefined,
    key: string | undefined,
    rejectedId: number | undefined,
    log: ChatLogger,
  ): Promise<CustomerMessageResult> {
    let messageId = rejectedId;
    try {
      messageId ??= await store.addMessage(id, "user", stored, undefined, false, place, key);
    } catch (err) {
      log.error(err);
      return { kind: "error", statusCode: 502, error: NOT_PASSED_ON };
    }
    try {
      if (rejectedId !== undefined && !await store.beginForwardRetry(rejectedId)) {
        return { kind: "error", statusCode: 502, error: NOT_PASSED_ON, code: DELIVERY_UNKNOWN };
      }
      await ctx.handoffs.forwardToAgent(session.handoff_thread, place ? { place } : { text: content }, id, messageId);
    } catch (err) {
      log.error(err);
      if (isNotDelivered(err)) {
        try {
          if (key) await store.rejectForward(messageId);
          return { kind: "error", statusCode: 502, error: NOT_PASSED_ON };
        } catch (markError) {
          log.error(markError);
        }
      }
      return { kind: "error", statusCode: 502, error: NOT_PASSED_ON, code: DELIVERY_UNKNOWN };
    }
    if (key) {
      try {
        await store.confirmForward(messageId);
      } catch (err) {
        log.error(err);
        return { kind: "error", statusCode: 502, error: NOT_PASSED_ON, code: DELIVERY_UNKNOWN };
      }
    }
    return { kind: "forwarded", mode: "human" };
  }

  // The customer asked for a person.
  function requestHandoff(input: HandoffRequestInput): Promise<HandoffRequestResult> {
    const id = input.sessionId.toLowerCase();
    const log = input.log ?? ctx.logger;
    const { turn } = ctx;
    const lang = input.locale;
    return runSerially(id, async (lockSignal): Promise<HandoffRequestResult> => {
      const existing = await store.getSession(id);
      if (existing && existing.channel !== input.channel) return { kind: "error", statusCode: 404, error: "Unknown chat session" };
      if (!ctx.agent) return { kind: "unavailable" };
      const sharedPlace = existing?.shared_location ?? undefined;
      const settings = await turn.settings(
        { sessionId: id, channel: input.channel, locale: lang, ...(sharedPlace ? { place: sharedPlace } : {}) }, lockSignal,
      );
      lockSignal?.throwIfAborted();
      if (existing) ctx.idle.remember(id, settings);
      const limited = await limitedBy({ ...input, sessionId: id }, "handoff", false, lang, settings);
      if (limited) return limited;
      const session = await store.ensureSession(id, lang, input.ip ?? null, input.channel);
      if (!session) return { kind: "error", statusCode: 404, error: "Unknown chat session" };
      if (!existing) ctx.idle.remember(id, settings);
      if (session.mode === "human") return { kind: "human" };
      const asksContact = capabilitiesOf(ctx, input.channel).asksContactBeforeHandoff;
      const activePending = isPendingHandoffActive(session, settings.idleMinutes, asksContact) ? session.pending_handoff : null;
      if (!activePending && asksContact) {
        const history = await store.listHandoffMessages(id);
        const userMessages = history.filter((m) => m.role === "user").map((m) => m.content);
        const contact = extractCustomerContact(userMessages, session.customer_contact, turn.contact);
        if (contact) {
          if (contact !== session.customer_contact) await store.setCustomerContact(id, contact);
        } else {
          const lastUser = userMessages.at(-1);
          const askLang = lastUser ? turn.languageOf(lastUser, lang) : lang;
          const claimed = await store.claimPendingHandoff(id, {
            locale: askLang, source: "button", sourceOverride: input.source, note: input.note, createdAt: Date.now(),
          }, settings.idleMinutes);
          if (claimed) {
            await store.addMessage(id, "assistant", turn.text.askContact[askLang], { status: "complete", model: "server" });
            return { kind: "ask-contact", prompt: turn.text.askContact[askLang] };
          }
          const latest = await store.getSession(id);
          if (latest?.mode === "human") return { kind: "human" };
          if (isPendingHandoffActive(latest, settings.idleMinutes, asksContact) && latest?.pending_handoff) {
            return { kind: "ask-contact", prompt: turn.text.askContact[latest.pending_handoff.locale] };
          }
        }
      }
      try {
        await ctx.handoffs.handoff(
          id,
          input.note ?? activePending?.note,
          undefined,
          activePending?.label,
          input.source ?? activePending?.sourceOverride ?? ctx.handoff.staff.source.button,
        );
      } catch (err) {
        log.error(err);
        return { kind: "error", statusCode: 502, error: "No agent could be reached" };
      }
      return { kind: "human" };
    }, BUSY);
  }

  // Staff replied in a thread. idempotencyKey makes a redelivered reply a no-op (stored once per session).
  async function agentReply(thread: string, text: string, idempotencyKey?: string): Promise<AgentReplyResult> {
    if (ctx.agent?.acceptsThread?.(thread) === false) return { kind: "unknown-thread" };
    const sessionId = await store.sessionIdByThread(thread);
    if (!sessionId) return { kind: "unknown-thread" as const };
    let notifyChannel: string | undefined;
    const result = await runSerially<AgentReplyResult>(sessionId, async () => {
      if (await store.sessionIdByThread(thread) !== sessionId) return { kind: "unknown-thread" };
      const saved = await ctx.handoffs.recordAgentReply(sessionId, text, idempotencyKey, { notifyPresence: false });
      if (!saved) return { kind: "unknown-thread" as const };
      if (saved.duplicate) return { kind: "duplicate" as const, sessionId };
      if (!saved.reopened) notifyChannel = saved.channel;
      return { kind: "stored" as const, sessionId, messageId: saved.id, reopened: saved.reopened };
    }, { kind: "busy" as const, sessionId });
    if (notifyChannel) await presenceOf(ctx, notifyChannel)?.agentReplied(sessionId);
    return result;
  }

  // Staff ended human support in a thread.
  async function closeHuman(thread: string): Promise<CloseHumanResult> {
    if (ctx.agent?.acceptsThread?.(thread) === false) return { kind: "unknown-thread" };
    const sessionId = await store.sessionIdByThread(thread);
    if (!sessionId) return { kind: "unknown-thread" as const };
    return runSerially<CloseHumanResult>(sessionId, async () => {
      if (await store.sessionIdByThread(thread) !== sessionId) return { kind: "unknown-thread" };
      return { kind: (await ctx.handoffs.closeHumanMode(sessionId)) ? "closed" : "not-human", sessionId };
    }, { kind: "busy" as const, sessionId });
  }

  return { customerMessage, requestHandoff, agentReply, closeHuman };
}
