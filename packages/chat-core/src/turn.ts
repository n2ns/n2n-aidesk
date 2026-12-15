import { extractCustomerContact } from "./contact.js";
import { forwardToAgent, handoff } from "./handoff.js";
import { chatRuntime } from "./runtime.js";
import {
  addMessage, clearExpiredPendingHandoff, getSession, isPendingHandoffActive, lastCompletedReply, listMessages,
  setCustomerContact, setPendingHandoff, type Place, type Session,
} from "./store.js";
import type { ChatLogger, ChatMessage, CoreChatSettings, StreamEvent, ToolCall, TurnInput, TurnResult } from "./types.js";

export type { ChatLogger };
export type ChatSettings = CoreChatSettings;
export type AiTurnResult = TurnResult;


// Runs one AI turn for both website chat and the customer-facing Telegram bot using the exact same rules.
export async function runAiTurn(params: {
  session: Session;
  siteLocale: string;
  language: string;
  messages: ChatMessage[];
  lastContent: string;
  stored: string;
  place?: Place;
  settings: CoreChatSettings;
  signal: AbortSignal;
  log: ChatLogger;
}): Promise<AiTurnResult> {
  const { session, siteLocale, language, messages, lastContent, stored, place, settings, signal, log } = params;
  const { llm, turn: plugin, handoff: handoffPlugin } = chatRuntime();
  const id = session.id;

  // Complete a paused website handoff once the customer replies to ASK_CONTACT (whether they gave contact info or declined).
  // Expire stale pending handoffs after chat_idle_minutes so returning visitors start normal AI chat cleanly.
  // Persist the reply only after the handoff channel accepts the handoff/forward so 502 retries never duplicate messages.
  if (session.pending_handoff && session.channel !== "telegram") {
    if (!isPendingHandoffActive(session, settings.idleMinutes)) {
      await clearExpiredPendingHandoff(id, settings.idleMinutes).catch((e) => log.error(e));
    } else {
      const pending = session.pending_handoff;
      const handoffLang = pending.locale;
      const connecting = plugin.text.connecting[handoffLang];
      let startedHandoff: boolean;
      try {
        startedHandoff = await handoff(
          id,
          pending.note,
          connecting,
          pending.label,
          pending.source === "button" ? handoffPlugin.staff.source.button : handoffPlugin.staff.source.system,
          stored,
        );
      } catch (err) {
        log.error(err);
        return { kind: "error", statusCode: 502, error: "No agent could be reached" };
      }
      if (startedHandoff) {
        await addMessage(id, "user", stored, undefined, true);
        await addMessage(id, "assistant", connecting, { status: "complete", model: "server" });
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
          await forwardToAgent(live.handoff_thread, place ? { place } : { text: lastContent });
        } catch (err) {
          log.error(err);
          return { kind: "error", statusCode: 502, error: "The message could not be passed on" };
        }
        await addMessage(id, "user", stored, undefined, true);
        return { kind: "forwarded" };
      }
      return { kind: "error", statusCode: 502, error: "No agent could be reached" };
    }
  }

  const previous = await lastCompletedReply(id);
  const turn: TurnInput = { session, siteLocale, language, messages, lastContent, stored, place, previous, settings, signal, log };
  const before = await plugin.beforeModel(turn);
  if ("result" in before) return before.result;
  const { state } = before;

  let stream: AsyncGenerator<StreamEvent>;
  try {
    const request = await plugin.modelRequest(turn, state);
    const raw = await llm.stream({ ...request, messages }, signal);
    const filtered = selectTools(raw, (calls) => plugin.selectCalls(state, calls));
    const first = await filtered.next();
    if (first.done) throw new Error("LLM returned nothing");
    stream = (async function* () {
      yield first.value;
      yield* filtered;
    })();
  } catch (err) {
    log.error(err);
    return { kind: "error", statusCode: 502, error: "The assistant is unavailable" };
  }

  const userMessageId = await addMessage(id, "user", stored, undefined, !plugin.keepsPendingAction(turn, state));
  let action: string | undefined;
  const text = await relay(session, turn, state, stream, userMessageId, (nextAction) => { action = nextAction; });
  if (text === null || !text.trim()) return { kind: "error", statusCode: 502, error: "No agent could be reached" };
  return { kind: "reply", text, ...(action ? { action } : {}) };
}

async function* selectTools(
  stream: AsyncGenerator<StreamEvent>,
  select: (calls: ToolCall[]) => ToolCall[],
): AsyncGenerator<StreamEvent> {
  for await (const event of stream) {
    if (event.type !== "tools") {
      yield event;
      continue;
    }
    const calls = select(event.calls);
    if (calls.length > 0) yield { type: "tools", calls };
  }
}

// Review the full draft through the site plugin before sending it, then handle contact/handoff and persistence.
async function relay(
  session: Session,
  turn: TurnInput,
  state: unknown,
  stream: AsyncGenerator<StreamEvent>,
  userMessageId: number,
  setAction: (action: string) => void,
) {
  const { llm, turn: plugin } = chatRuntime();
  const { signal, log } = turn;
  const id = session.id;
  const priorCustomerMessages = turn.messages.slice(0, -1).filter((m) => m.role === "user").map((m) => m.content);
  let text: string | null = "";
  let usage: { prompt: number; completion: number } | undefined;
  let wantsPerson = false;
  let note: string | undefined;
  let label: string | undefined;
  let staffNote: string | undefined;
  let raw = "";
  let replyLang = turn.language;
  let calls: ToolCall[] = [];
  let keepOnAbort = false;
  let status: "complete" | "aborted" | "error" = "complete";
  try {
    for await (const e of stream) {
      if (e.type === "text") raw += e.text;
      else if (e.type === "handoff") wantsPerson = true;
      else if (e.type === "tools") calls = e.calls;
      else if (e.type === "usage") usage = e;
    }
    if (signal.aborted) {
      text = null;
      return null;
    }
    const final = await plugin.finalize(turn, state, { text: raw, handoff: wantsPerson, calls }, userMessageId);
    if (signal.aborted) {
      if (final.keepOnAbort && final.text.trim()) {
        text = final.text;
        keepOnAbort = true;
        return text;
      }
      text = null;
      return null;
    }
    if (final.locale) replyLang = final.locale;
    if (final.usage) {
      usage = { prompt: (usage?.prompt ?? 0) + final.usage.prompt, completion: (usage?.completion ?? 0) + final.usage.completion };
    }
    status = final.status;
    note = final.note;
    label = final.label;
    staffNote = final.staffNote;
    wantsPerson = final.handoff;
    if (final.action) setAction(final.action);
    text = final.text;
  } catch (err) {
    status = signal.aborted ? "aborted" : "error";
    if (signal.aborted) {
      text = null;
    } else {
      log.error(err);
      wantsPerson = true;
      note = plugin.failureNote(turn);
      text = plugin.text.connecting[turn.language];
    }
  } finally {
    // Do not send or record a promise to connect until the topic is ready and the mode has changed.
    // For website/app sessions without any phone or Telegram handle yet, pause and ask for contact first.
    if (wantsPerson && !signal.aborted) {
      let deferForContact = false;
      if (session.channel !== "telegram") {
        let contact = extractCustomerContact([...priorCustomerMessages, turn.lastContent], session.customer_contact, plugin.contact);
        if (!contact) {
          const allMessages = await listMessages(id).catch(() => []);
          contact = extractCustomerContact(allMessages.filter((m) => m.role === "user").map((m) => m.content), session.customer_contact, plugin.contact);
        }
        if (contact) {
          if (contact !== session.customer_contact) {
            await setCustomerContact(id, contact).catch((e) => log.error(e));
          }
        } else {
          const lead = plugin.text.withoutHandoffAnnouncement(text ?? "", replyLang);
          const askText = lead ? `${lead}\n${plugin.text.askContact[replyLang]}` : plugin.text.askContact[replyLang];
          const savedPending = await setPendingHandoff(id, {
            locale: replyLang as Session["locale"],
            source: "ai",
            note,
            label,
            leadReply: lead || undefined,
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
          await handoff(id, note, text ?? undefined, label);
        } catch (err) {
          log.error(err);
          text = null;
          status = "error";
        }
      }
    }
    await addMessage(id, "assistant", text || "(no text)", {
      status: signal.aborted && !keepOnAbort ? "aborted" : status,
      model: llm.model,
      promptTokens: usage?.prompt,
      completionTokens: usage?.completion,
      staffNote,
    }).catch((e) => log.error(e));
  }
  return text;
}
