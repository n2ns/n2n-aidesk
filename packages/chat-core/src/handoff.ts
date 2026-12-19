import { extractCustomerContact, stripContactFromLabel } from "./contact.js";
import { agentOf, capabilitiesOf, customerOf, presenceOf, type ChatContext } from "./context.js";
import type { Channel, Place, StoredMessage } from "./store.js";

// Passes a customer's message to the person answering the conversation (its handoff thread).
// Throws if the session has no handoff thread instead of passing null to the channel adapter.
// True when a HandoffChannel call failed with notDelivered: the channel answered that nothing was posted.
export function isNotDelivered(err: unknown): boolean {
  return (err as { notDelivered?: unknown } | null)?.notDelivered === true;
}

export type Handoffs = ReturnType<typeof createHandoffs>;

export function createHandoffs(ctx: ChatContext) {
  const {
    addAgentReply, closeHumanSession, getSession, listHandoffMessages, setCustomerContact, setMode, setThread,
  } = ctx.store;
  const publish = ctx.live.publish;

  async function forwardToAgent(thread: string | null, message: { text: string } | { place: Place }) {
    if (!thread) throw new Error("Cannot forward message: session has no handoff thread");
    const channel = agentOf(ctx);
    const { staff } = ctx.handoff;
    if ("place" in message) {
      await channel.postLocation(thread, message.place);
      try {
        await channel.post(thread, staff.customerLocation(message.place));
      } catch (err) {
        // the map point is already posted, so the message as a whole was partly delivered
        throw new Error("Forwarding the location text failed after the map point was posted", { cause: err });
      }
    } else {
      await channel.post(thread, staff.customer(message.text));
    }
  }

  // one handoff at a time per session, so a double click cannot open two topics
  const running = new Map<string, Promise<boolean>>();

  // Highest chat_messages.id already posted in a handoff summary per session (single-process only),
  // so a superseded AI turn skips duplicate forwarding when handoff() already included its user message.
  const summaryMaxMessageId = new Map<string, number>();
  const MAX_TRACKED_SUMMARIES = 10_000;

  function recordHandoffSummaryUpTo(sessionId: string, maxId: number) {
    if (maxId <= 0) return;
    const key = sessionId.toLowerCase();
    const next = Math.max(summaryMaxMessageId.get(key) ?? 0, maxId);
    if (summaryMaxMessageId.has(key)) summaryMaxMessageId.delete(key);
    else if (summaryMaxMessageId.size >= MAX_TRACKED_SUMMARIES) {
      const oldest = summaryMaxMessageId.keys().next().value;
      if (oldest !== undefined) summaryMaxMessageId.delete(oldest);
    }
    summaryMaxMessageId.set(key, next);
  }

  function handoffSummaryMaxMessageId(sessionId: string): number {
    return summaryMaxMessageId.get(sessionId.toLowerCase()) ?? 0;
  }

  // Hands the conversation to a person: opens (or reuses) its handoff thread, posts recent history and stops the AI.
  // Returns true if this invocation actually transitioned the session and sent the opening summary (false if already human or joined an in-flight handoff).
  function handoff(
    sessionId: string,
    note?: string,
    pendingReply?: string,
    labelHint?: string,
    sourceOverride?: string,
    pendingUserMessage?: string,
  ): Promise<boolean> {
    const id = sessionId.toLowerCase();
    const existing = running.get(id);
    if (existing) return existing.then(() => false);
    const job = run(id, note, pendingReply, labelHint, sourceOverride, pendingUserMessage)
      .finally(() => running.delete(id));
    running.set(id, job);
    return job;
  }

  async function run(
    sessionId: string,
    note?: string,
    pendingReply?: string,
    labelHint?: string,
    sourceOverride?: string,
    pendingUserMessage?: string,
  ): Promise<boolean> {
    const session = await getSession(sessionId);
    if (!session) throw new Error(`Unknown chat session ${sessionId}`);
    if (session.mode === "human") return false;

    const channel = agentOf(ctx);
    const { handoff: plugin, turn } = ctx;
    const { staff } = plugin;
    const asksContact = capabilitiesOf(ctx, session.channel).asksContactBeforeHandoff;
    const history = await listHandoffMessages(sessionId);
    const userTexts = [
      ...history.filter((m) => m.role === "user").map((m) => m.content),
      ...(pendingUserMessage ? [pendingUserMessage] : []),
    ];
    const contact = asksContact
      ? extractCustomerContact(userTexts, session.customer_contact, turn.contact)
      : null;
    if (contact && contact !== session.customer_contact) {
      await setCustomerContact(sessionId, contact);
    }
    const labelHistory: StoredMessage[] = pendingUserMessage
      ? [...history, { id: 0, role: "user", content: pendingUserMessage }]
      : history;
    const label = await plugin.handoffLabel(labelHistory, note, labelHint, { sessionId, store: ctx.store });
    const title = formatTopicTitle(session.locale, sessionId, label, session.channel);

    let thread = session.handoff_thread;
    if (thread === null) {
      thread = await channel.openThread(title);
      await setThread(sessionId, thread);
    } else if (label) {
      // Best-effort title update when reusing a thread that was opened before a label was known.
      await channel.renameThread(thread, title).catch(() => {});
    }

    const lines = history.flatMap((m) => [
      staff.historyLine(m.role, m.content),
      ...(m.staff_note && m.staff_note !== note ? [m.staff_note] : []),
    ]);
    if (pendingUserMessage) lines.push(staff.customer(pendingUserMessage));
    if (pendingReply) lines.push(staff.historyLine("assistant", pendingReply));
    const source = sourceOverride ?? (pendingReply ? staff.source.system : staff.source.button);
    await channel.post(thread, formatHandoffBody(session.locale, source, label, note, lines, session.channel, contact));
    recordHandoffSummaryUpTo(sessionId, history.at(-1)?.id ?? 0);
    await setMode(sessionId, "human");
    publish(sessionId, { type: "mode", mode: "human" });
    presenceOf(ctx, session.channel)?.handedOver(sessionId);
    ctx.emit({ type: "handoff_started", sessionId, channel: session.channel ?? "web", thread, source });
    return true;
  }

  function formatTopicTitle(
    locale: string,
    sessionId: string,
    labelRaw: string | null,
    channel?: Channel,
  ) {
    const handoffChannel = agentOf(ctx);
    const { handoff: { staff }, turn } = ctx;
    const shortId = sessionId.slice(0, 8);
    const client = staff.client(channel);
    const language = staff.languageName[locale] ?? locale;
    const label = labelRaw ? stripContactFromLabel(labelRaw, turn.contact) : "";
    if (!label) return `${client} \u00b7 ${language} \u00b7 ${shortId}`;
    const prefix = `${client} \u00b7 ${language} \u00b7 `;
    const suffix = ` \u00b7 ${shortId}`;
    const budget = Math.max(1, handoffChannel.maxTitleLength - prefix.length - suffix.length);
    return `${prefix}${label.slice(0, budget)}${suffix}`;
  }

  function formatHandoffBody(
    locale: string,
    source: string,
    labelRaw: string | null,
    note: string | undefined,
    lines: string[],
    channel?: Channel,
    contact?: string | null,
  ) {
    const { staff } = ctx.handoff;
    const label = labelRaw?.trim() || null;
    const hasLabelLine = label !== null && note !== undefined && staff.noteHasLabel(note, label);
    const heading = staff.heading(channel);
    const language = staff.languageName[locale] ?? locale;
    return [
      `${heading} \u00b7 ${language} \u00b7 ${source}`,
      staff.replyHint,
      ...(contact ? [staff.contact(contact)] : []),
      ...(label && !hasLabelLine ? [staff.label(label)] : []),
      ...(note ? ["", note] : []),
      "",
      staff.history,
      ...(lines.length ? lines : [staff.noHistory]),
    ].join("\n");
  }

  // Records a staff reply: atomically stores it (reopening the session to human mode if it was with the AI), then
  // delivers it through the session's customer channel and updates presence. Throws if the session has no handoff thread.
  async function recordAgentReply(
    sessionId: string,
    content: string,
    idempotencyKey?: string,
  ): Promise<{ id: number; reopened: boolean; duplicate?: false } | { duplicate: true } | null> {
    const id = sessionId.toLowerCase();
    const saved = await addAgentReply(id, content, idempotencyKey);
    if (!saved) return null;
    if (saved.duplicate) return { duplicate: true };
    if (!saved.hasThread || saved.id === null) {
      throw new Error(`Cannot record agent reply: session ${id} has no handoff thread`);
    }
    const presence = presenceOf(ctx, saved.channel);
    if (saved.reopened) {
      publish(id, { type: "mode", mode: "human" });
      presence?.handedOver(id);
    }
    const customer = customerOf(ctx, saved.channel);
    if (customer) {
      try {
        await customer.deliver({ sessionId: id }, { id: saved.id, content }, { sentParts: 0, onPart: async () => {} });
        ctx.emit({ type: "agent_reply_delivered", sessionId: id, channel: saved.channel, messageId: saved.id });
      } catch (err) {
        ctx.logger.error(err);
        ctx.emit({
          type: "delivery_failed", sessionId: id, channel: saved.channel, messageId: saved.id,
          error: String((err as Error)?.message ?? err).slice(0, 200),
        });
      }
    }
    if (!saved.reopened) await presence?.agentReplied(id);
    return { id: saved.id, reopened: saved.reopened };
  }

  // Ends human mode for custom handoff channels and notifies open web SSE streams that AI handling resumed.
  // Throws if the session exists without a handoff_thread.
  async function closeHumanMode(sessionId: string): Promise<boolean> {
    const id = sessionId.toLowerCase();
    const result = await closeHumanSession(id);
    if (!result) return false;
    if (!result.hasThread) {
      throw new Error(`Cannot close human mode: session ${id} has no handoff thread`);
    }
    if (result.closed) {
      // the channel's pending notices end; nothing here waits for notices already being posted
      void presenceOf(ctx, result.channel)?.handedBack(id).catch((err) => ctx.logger.error(err));
      publish(id, { type: "mode", mode: "ai" });
      ctx.emit({ type: "handoff_closed", sessionId: id });
    }
    return result.closed;
  }

  return { forwardToAgent, handoffSummaryMaxMessageId, handoff, formatTopicTitle, formatHandoffBody, recordAgentReply, closeHumanMode };
}
