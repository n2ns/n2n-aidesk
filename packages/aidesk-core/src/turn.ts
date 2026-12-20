import { extractCustomerContact } from "./contact.js";
import { capabilitiesOf, type ChatContext } from "./context.js";
import { toolResults } from "./tool-results.js";
import { isPendingHandoffActive, type Place, type Session } from "./store.js";
import type { ChatLogger, ChatMessage, CoreChatSettings, StreamEvent, ToolCall, TurnInput, TurnResult } from "./types.js";

export type { ChatLogger };
export type ChatSettings = CoreChatSettings;
export type AiTurnResult = TurnResult;

type RelayOutcome =
  | { kind: "reply"; text: string; action?: string }
  | { kind: "self-handoff-empty" }
  | { kind: "superseded" }
  | { kind: "save-error" }
  | { kind: "error"; unavailable?: true };

export type RunAiTurnParams = {
  session: Session;
  siteLocale: string;
  language: string;
  messages: ChatMessage[];
  clientPreviousReply?: string;
  sessionLocale?: string;
  clientMessageId?: string;
  lastContent: string;
  stored: string;
  place?: Place;
  settings: CoreChatSettings;
  signal: AbortSignal;
  lockSignal?: AbortSignal;
  log: ChatLogger;
};

export type Turns = ReturnType<typeof createTurns>;

export function createTurns(ctx: ChatContext) {
  const {
    addAssistantMessageIfAi, addMessage, bindForward, clearExpiredPendingHandoff, confirmForward, getSession, hasSessionMovedPast,
    lastCompletedReply, listHandoffMessages, setCustomerContact, setPendingHandoff,
  } = ctx.store;
  const { pinSessionEpoch, sessionEpoch } = ctx.queue;
  const { forwardToAgent, handoff, handoffSummaryMaxMessageId } = ctx.handoffs;

  // Resolves a turn that was superseded by an external takeover (or mode cycle):
  // if the session is currently in human mode, forwards this turn's customer message unless handoff()
  // already included userMessageId in its posted summary. Missing handoff_thread fails explicitly with 502.
  async function resolveExternalTakeover(
    turn: TurnInput,
    userMessageId?: number,
    clientMessageId?: string,
  ): Promise<AiTurnResult> {
    const { lastContent, stored, place, log, session: { id } } = turn;
    const live = await getSession(id);
    if (live?.mode === "human") {
      if (!live.handoff_thread) {
        log.error(new Error("Cannot forward message for externally taken over session: missing handoff_thread"));
        return { kind: "error", statusCode: 502, error: "The message could not be passed on" };
      }
      try {
        if (clientMessageId) {
          if (userMessageId === undefined) {
            userMessageId = await addMessage(id, "user", stored, undefined, false, turn.placeCleared ? undefined : place, clientMessageId);
          } else {
            await bindForward(id, userMessageId, clientMessageId);
          }
        }
        if (userMessageId === undefined || userMessageId > handoffSummaryMaxMessageId(id)) {
          await forwardToAgent(live.handoff_thread, place ? { place } : { text: lastContent }, id, userMessageId);
        }
        if (clientMessageId && userMessageId !== undefined) await confirmForward(userMessageId);
      } catch (err) {
        log.error(err);
        return { kind: "error", statusCode: 502, error: "The message could not be passed on" };
      }
      return { kind: "forwarded" };
    }
    return { kind: "error", statusCode: 409, error: "The session mode changed" };
  }


  // Runs one AI turn for both website chat and customer-facing messaging adapters using the same rules.
  async function runAiTurn(params: RunAiTurnParams): Promise<AiTurnResult> {
    const releasePin = pinSessionEpoch(params.session.id);
    const started = Date.now();
    // model: "server" when the plugin gave the reply without the model (as the stored reply says)
    const usage: { prompt: number; completion: number; model?: string } = { prompt: 0, completion: 0 };
    try {
      const result = await executeAiTurn(params, usage);
      ctx.emit({
        type: "turn_completed",
        sessionId: params.session.id,
        channel: params.session.channel ?? "web",
        status: result.kind,
        model: usage.model ?? ctx.llm.model,
        promptTokens: usage.prompt,
        completionTokens: usage.completion,
        latencyMs: Date.now() - started,
      });
      return result;
    } finally {
      releasePin();
    }
  }

  async function executeAiTurn(params: RunAiTurnParams, usageTotal: { prompt: number; completion: number; model?: string }): Promise<AiTurnResult> {
    const { session, siteLocale, language, messages, clientPreviousReply, sessionLocale, clientMessageId, lastContent, stored, place, settings, signal, log } = params;
    const { llm, turn: plugin, handoff: handoffPlugin } = ctx;
    const id = session.id;
    const startEpoch = sessionEpoch(id);

    // Complete a paused website handoff once the customer replies to askContact (whether they gave contact info or declined).
    // Expire stale pending handoffs after idleMinutes so returning visitors start normal AI chat cleanly.
    // Store first so the handoff summary includes the reply exactly once.
    const asksContact = capabilitiesOf(ctx, session.channel).asksContactBeforeHandoff;
    // without an agent channel no handoff can start: a pending one (from an earlier configuration) is ignored
    if (session.pending_handoff && asksContact && ctx.agent) {
      if (!isPendingHandoffActive(session, settings.idleMinutes, asksContact)) {
        await clearExpiredPendingHandoff(id, settings.idleMinutes).catch((e) => log.error(e));
      } else {
        const pending = session.pending_handoff;
        const handoffLang = pending.locale;
        const connecting = pending.connecting ?? plugin.text.connecting[handoffLang];
        let startedHandoff: boolean;
        let messageId: number;
        try {
          messageId = await addMessage(id, "user", stored, undefined, true, place, clientMessageId);
          startedHandoff = await handoff(
            id,
            pending.note,
            connecting,
            pending.label,
            pending.sourceOverride ?? (pending.source === "button" ? handoffPlugin.staff.source.button : handoffPlugin.staff.source.system),
          );
        } catch (err) {
          log.error(err);
          return { kind: "error", statusCode: 502, error: "No agent could be reached" };
        }
        if (startedHandoff) {
          try {
            if (clientMessageId) await confirmForward(messageId);
            await addMessage(id, "assistant", connecting, { status: "complete", model: "server" });
          } catch (err) {
            log.error(err);
            return { kind: "error", statusCode: 502, error: "The reply could not be saved" };
          }
          return { kind: "reply", text: connecting };
        }
        // Another request already initiated this handoff concurrently; forward this message to the live topic instead of dropping it.
        const live = await getSession(id);
        if (live?.mode === "human" && live.handoff_thread !== null) {
          const mergedContact = extractCustomerContact([lastContent], live.customer_contact, plugin.contact);
          if (mergedContact && mergedContact !== live.customer_contact) {
            await setCustomerContact(id, mergedContact).catch((e) => log.error(e));
          }
          try {
            if (messageId > handoffSummaryMaxMessageId(id)) {
              await forwardToAgent(live.handoff_thread, place ? { place } : { text: lastContent }, id, messageId);
            }
            if (clientMessageId) await confirmForward(messageId);
          } catch (err) {
            log.error(err);
            return { kind: "error", statusCode: 502, error: "The message could not be passed on" };
          }
          return { kind: "forwarded" };
        }
        return { kind: "error", statusCode: 502, error: "No agent could be reached" };
      }
    }

    const previous = await lastCompletedReply(id);
    const turn: TurnInput = {
      session, store: ctx.store, llm: ctx.llm, siteLocale, language, messages,
      toolResult: clientMessageId ? toolResults(ctx.db, ctx.retentionDays, id, clientMessageId) : undefined,
      ...(clientPreviousReply !== undefined ? { clientPreviousReply } : {}),
      ...(sessionLocale !== undefined ? { sessionLocale } : {}),
      lastContent, stored, place, previous, settings, signal, lockSignal: params.lockSignal, log,
    };
    const before = await plugin.beforeModel(turn);
    params.lockSignal?.throwIfAborted();
    if ("result" in before) {
      if (before.result.kind === "reply") {
        const live = await getSession(id);
        if (!live || live.mode !== "ai" || sessionEpoch(id) !== startEpoch) {
          return resolveExternalTakeover(turn, before.userMessageId, clientMessageId);
        }
      }
      return before.result;
    }
    const { state } = before;

    // the plugin gives this turn's reply itself (in finalize): only the customer message is stored before it
    if ("withoutModel" in before && before.withoutModel) {
      usageTotal.model = "server";
      const userMessageId = await addMessage(id, "user", stored, undefined, !plugin.keepsPendingAction(turn, state), turn.placeCleared ? undefined : place);
      const outcome = await relay(session, turn, state, (async function* (): AsyncGenerator<StreamEvent> {})(), userMessageId, startEpoch, usageTotal, clientMessageId, "server");
      return turnResult(outcome, turn, userMessageId, clientMessageId);
    }

    let raw: AsyncGenerator<StreamEvent> | undefined;
    let filtered: AsyncGenerator<StreamEvent>;
    let first: IteratorResult<StreamEvent>;
    try {
      const request = await plugin.modelRequest(turn, state);
      raw = await llm.stream({ ...request, messages }, signal);
      filtered = selectTools(raw, (calls) => plugin.selectCalls(state, calls));
      first = await filtered.next();
      params.lockSignal?.throwIfAborted();
      if (first.done) throw new Error("LLM returned nothing");
    } catch (err) {
      await raw?.return(undefined).catch(() => {});
      log.error(err);
      const status = (err as { status?: unknown } | null)?.status;
      ctx.emit({ type: "llm_error", sessionId: id, ...(typeof status === "number" ? { status } : {}) });
      return { kind: "error", statusCode: 502, error: "The assistant is unavailable" };
    }

    let userMessageId: number;
    try {
      userMessageId = await addMessage(id, "user", stored, undefined, !plugin.keepsPendingAction(turn, state), turn.placeCleared ? undefined : place);
    } catch (err) {
      await filtered.return(undefined).catch(() => {});
      throw err;
    }

    const stream = (async function* () {
      try {
        yield first.value;
        yield* filtered;
      } finally {
        await filtered.return(undefined);
      }
    })();

    const outcome = await relay(session, turn, state, stream, userMessageId, startEpoch, usageTotal, clientMessageId);
    return turnResult(outcome, turn, userMessageId, clientMessageId);
  }

  async function turnResult(outcome: RelayOutcome, turn: TurnInput, userMessageId: number, clientMessageId?: string): Promise<AiTurnResult> {
    if (outcome.kind === "superseded") {
      return resolveExternalTakeover(turn, userMessageId, clientMessageId);
    }
    if (outcome.kind === "self-handoff-empty") {
      return { kind: "forwarded" };
    }
    if (outcome.kind === "save-error") {
      return { kind: "error", statusCode: 502, error: "The reply could not be saved" };
    }
    if (outcome.kind === "error" && outcome.unavailable) {
      return { kind: "error", statusCode: 502, error: "The assistant is unavailable" };
    }
    if (outcome.kind === "error" || !outcome.text.trim()) {
      return { kind: "error", statusCode: 502, error: "No agent could be reached" };
    }
    return { kind: "reply", text: outcome.text, ...(outcome.action ? { action: outcome.action } : {}) };
  }

  async function* selectTools(
    stream: AsyncGenerator<StreamEvent>,
    select: (calls: ToolCall[]) => ToolCall[],
  ): AsyncGenerator<StreamEvent> {
    try {
      for await (const event of stream) {
        if (event.type !== "tools") {
          yield event;
          continue;
        }
        const calls = select(event.calls);
        if (calls.length > 0) yield { type: "tools", calls };
      }
    } finally {
      await stream.return?.(undefined);
    }
  }

  // Review the full draft through the site plugin before sending it, then handle contact/handoff and conditional persistence.
  async function relay(
    session: Session,
    turn: TurnInput,
    state: unknown,
    stream: AsyncGenerator<StreamEvent>,
    userMessageId: number,
    startEpoch: number,
    usageTotal: { prompt: number; completion: number },
    clientMessageId?: string,
    // the model kept with the reply: "server" for a reply no model wrote
    model = ctx.llm.model,
  ): Promise<RelayOutcome> {
    const { turn: plugin } = ctx;
    const { signal, log } = turn;
    const id = session.id;
    let text: string | null = "";
    let action: string | undefined;
    let usage: { prompt: number; completion: number } | undefined;
    let wantsPerson = false;
    let note: string | undefined;
    let label: string | undefined;
    let connecting: string | undefined;
    let staffNote: string | undefined;
    let raw = "";
    let replyLang = turn.language;
    let calls: ToolCall[] = [];
    let keepOnAbort = false;
    let superseded = false;
    let selfHandedOff = false;
    let status: "complete" | "aborted" | "error" = "complete";
    let unavailable = false;

    const isSuperseded = async (): Promise<boolean> => {
      if (sessionEpoch(id) !== startEpoch) return true;
      const live = await hasSessionMovedPast(id, userMessageId);
      return !live || live.advanced;
    };

    try {
      for await (const e of stream) {
        if (e.type === "text") raw += e.text;
        else if (e.type === "handoff") wantsPerson = true;
        else if (e.type === "tools") calls = e.calls;
        else if (e.type === "usage") usage = e;
      }
      if (signal.aborted) {
        text = null;
        status = "aborted";
      } else if (await isSuperseded()) {
        superseded = true;
        status = "aborted";
        wantsPerson = false;
        text = null;
      } else {
        const final = await plugin.finalize(turn, state, { text: raw, handoff: wantsPerson, calls }, userMessageId);
        if (final.usage) {
          usage = { prompt: (usage?.prompt ?? 0) + final.usage.prompt, completion: (usage?.completion ?? 0) + final.usage.completion };
        }
        if (signal.aborted) {
          if (final.keepOnAbort && final.text.trim()) {
            text = final.text;
            action = final.action;
            staffNote = final.staffNote;
            status = final.status;
            keepOnAbort = true;
            wantsPerson = false;
          } else {
            text = null;
            status = "aborted";
            wantsPerson = false;
          }
        } else if (await isSuperseded()) {
          superseded = true;
          status = "aborted";
          wantsPerson = false;
          text = null;
        } else {
          if (final.locale) replyLang = final.locale;
          status = final.status;
          note = final.note;
          label = final.label;
          connecting = final.connecting;
          staffNote = final.staffNote;
          wantsPerson = final.handoff;
          action = final.action;
          text = final.text;
        }
      }
    } catch (err) {
      if (signal.aborted) {
        status = "aborted";
        text = null;
        wantsPerson = false;
      } else if (await isSuperseded().catch(() => false)) {
        superseded = true;
        status = "aborted";
        wantsPerson = false;
        text = null;
      } else {
        status = "error";
        log.error(err);
        wantsPerson = true;
        note = plugin.failureNote(turn);
        text = plugin.text.connecting[turn.language];
      }
    }

    // Without an agent channel nobody can take over: a requested handoff becomes a normal reply, and a failed turn
    // answers that the assistant is unavailable.
    if (wantsPerson && !ctx.agent) {
      wantsPerson = false;
      if (status === "error") {
        text = null;
        unavailable = true;
      } else if (!signal.aborted && !superseded) {
        ctx.logger.warn("The model asked for a person, but this chat has no agent channel. Replying without a handoff.");
      }
    }

    // Handle self-initiated handoff (or contact deferral) before persisting the assistant message.
    if (wantsPerson && !signal.aborted && !superseded) {
      let deferForContact = false;
      if (capabilitiesOf(ctx, session.channel).asksContactBeforeHandoff) {
        const history = await listHandoffMessages(id).catch(() => []);
        const dbUserMessages = history.filter((m) => m.role === "user").map((m) => m.content);
        const contact = extractCustomerContact(
          dbUserMessages.length ? dbUserMessages : [turn.lastContent],
          session.customer_contact,
          plugin.contact,
        );
        if (contact) {
          if (contact !== session.customer_contact) {
            await setCustomerContact(id, contact).catch((e) => log.error(e));
          }
        } else {
          const lead = plugin.text.withoutHandoffAnnouncement(text ?? "", replyLang, connecting ? [connecting] : []);
          const askText = lead ? `${lead}\n${plugin.text.askContact[replyLang]}` : plugin.text.askContact[replyLang];
          const savedPending = await setPendingHandoff(id, {
            locale: replyLang as Session["locale"],
            source: "ai",
            note,
            label,
            leadReply: lead || undefined,
            ...(connecting ? { connecting } : {}),
            createdAt: Date.now(),
          }).catch((e) => {
            log.error(e);
            return false;
          });
          if (savedPending) {
            deferForContact = true;
            text = askText;
            status = "complete";
          }
        }
      }
      if (!deferForContact) {
        try {
          const pendingReply = text?.trim() ? text : undefined;
          if (clientMessageId) await bindForward(id, userMessageId, clientMessageId);
          const started = await handoff(id, note, pendingReply, label);
          if (started) {
            if (clientMessageId) await confirmForward(userMessageId);
            selfHandedOff = true;
          } else {
            // Another path already switched this session to human mode before our handoff ran.
            superseded = true;
            status = "aborted";
            text = null;
          }
        } catch (err) {
          log.error(err);
          text = null;
          status = "error";
        }
      }
    }

    if (usage) {
      usageTotal.prompt = usage.prompt;
      usageTotal.completion = usage.completion;
    }
    const replyMeta = {
      model,
      promptTokens: usage?.prompt,
      completionTokens: usage?.completion,
      staffNote,
    };

    // The queue has already released this turn. A late placeholder would supersede a newer reply.
    if (turn.lockSignal?.aborted) return { kind: "error" };

    // Self-initiated handoff already switched mode to human: persist directly (skip dummy row if tool-only with no text).
    if (selfHandedOff) {
      if (text && text.trim()) {
        try {
          await addMessage(id, "assistant", text, { ...replyMeta, status });
        } catch (err) {
          log.error(err);
          return { kind: "save-error" };
        }
        return { kind: "reply", text, ...(action ? { action } : {}) };
      }
      return { kind: "self-handoff-empty" };
    }

    // Aborted / superseded / error without reply: store an aborted/error row unconditionally.
    if (superseded || (signal.aborted && !keepOnAbort) || text === null) {
      const finalStatus = superseded || (signal.aborted && !keepOnAbort) ? "aborted" : status;
      await addMessage(id, "assistant", "(no text)", { ...replyMeta, status: finalStatus }).catch((e) => log.error(e));
      if (superseded) return { kind: "superseded" };
      return unavailable ? { kind: "error", unavailable: true } : { kind: "error" };
    }

    // Normal AI reply (including keepOnAbort and contact-deferral prompt):
    // atomically insert only if the session is still in AI mode and no newer messages exist.
    if (sessionEpoch(id) !== startEpoch) {
      await addMessage(id, "assistant", "(no text)", { ...replyMeta, status: "aborted" }).catch((e) => log.error(e));
      return { kind: "superseded" };
    }

    let insertedId: number | null = null;
    try {
      insertedId = await addAssistantMessageIfAi(id, userMessageId, text || "(no text)", { ...replyMeta, status });
    } catch (err) {
      log.error(err);
      if (await isSuperseded().catch(() => false)) {
        await addMessage(id, "assistant", "(no text)", { ...replyMeta, status: "aborted" }).catch((e) => log.error(e));
        return { kind: "superseded" };
      }
      return { kind: "save-error" };
    }

    if (insertedId === null) {
      // Mode changed (or a newer message arrived) concurrently before the conditional insert ran.
      await addMessage(id, "assistant", "(no text)", { ...replyMeta, status: "aborted" }).catch((e) => log.error(e));
      return { kind: "superseded" };
    }

    return { kind: "reply", text, ...(action ? { action } : {}) };
  }

  return { runAiTurn };
}
