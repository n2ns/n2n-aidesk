import { createHash } from "node:crypto";
import { extractCustomerContact, stripContactFromLabel } from "./contact.js";
import { agentOf, capabilitiesOf, presenceOf, type ChatContext } from "./context.js";
import type { Channel, Place, Session, StoredMessage } from "./store.js";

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
  // A summary may still be posting after its session lock timed out.
  const replacing = new Set<string>();

  function pendingSummary(id: string, thread: string | null) {
    return ctx.db.get<{ hash: string | null; parts: number }>(
      `SELECT handoff_summary_hash AS hash, handoff_summary_parts AS parts FROM chat_sessions
       WHERE id = ? AND handoff_thread = ? AND handoff_summary_pending = 1`, id, thread,
    );
  }

  async function forwardToAgent(
    thread: string | null,
    message: { text: string } | { place: Place },
    sessionId?: string,
    messageId?: number,
    send = (target: string) => postCustomerMessage(target, message),
  ) {
    if (!thread) throw new Error("Cannot forward message: session has no handoff thread");
    const channel = agentOf(ctx);
    if (sessionId && replacing.has(sessionId)) {
      throw Object.assign(new Error("The replacement handoff summary is still pending"), { notDelivered: true });
    }
    if (!sessionId) return send(thread);
    const resume = pendingSummary(sessionId, thread);
    if (!resume) {
      try {
        await send(thread);
        return;
      } catch (err) {
        if (!channel.isThreadMissing?.(err)) throw err;
      }
    }
    let replacement: string;
    try {
      const session = await getSession(sessionId);
      if (session?.handoff_thread !== thread) throw new Error("The handoff thread changed during replacement");
      const summary = await postSummary(session, { replace: !resume, resume, exclude: messageId });
      replacement = summary.thread;
    } catch (cause) {
      // Only history was attempted. The new customer message is still safe to retry.
      throw Object.assign(new Error("Could not restore the missing handoff thread", { cause }), { notDelivered: true });
    }
    await send(replacement);
  }

  async function postCustomerMessage(thread: string, message: { text: string } | { place: Place }) {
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
    const release = ctx.queue.pinSessionEpoch(id);
    const job = run(id, note, pendingReply, labelHint, sourceOverride, pendingUserMessage)
      .finally(() => { release(); running.delete(id); });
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
    const epoch = ctx.queue.sessionEpoch(sessionId);
    const session = await getSession(sessionId);
    if (!session) throw new Error("Unknown chat session");
    if (session.mode === "human") return false;

    const { thread, source } = await postSummary(session, {
      note, pendingReply, labelHint, sourceOverride, pendingUserMessage, resume: pendingSummary(sessionId, session.handoff_thread),
    });
    // The summary may have outlived the session lock and a later staff action.
    if (ctx.queue.sessionEpoch(sessionId) !== epoch) return false;
    await setMode(sessionId, "human", { channel: session.channel ?? "web", thread, source });
    publish(sessionId, { type: "mode", mode: "human" });
    presenceOf(ctx, session.channel)?.handedOver(sessionId);
    return true;
  }

  async function postSummary(session: Session, options: {
    note?: string;
    pendingReply?: string;
    labelHint?: string;
    sourceOverride?: string;
    pendingUserMessage?: string;
    replace?: boolean;
    resume?: ReturnType<typeof pendingSummary>;
    exclude?: number;
  }) {
    const { note, pendingReply, labelHint, sourceOverride, pendingUserMessage } = options;
    const sessionId = session.id;
    const channel = agentOf(ctx);
    const { handoff: plugin, turn } = ctx;
    const { staff } = plugin;
    const asksContact = capabilitiesOf(ctx, session.channel).asksContactBeforeHandoff;
    let history = (await listHandoffMessages(sessionId)).filter(m => m.id !== options.exclude);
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

    const source = sourceOverride ?? (pendingReply || options.replace || options.resume ? staff.source.system : staff.source.button);
    const body = () => {
      const lines = history.flatMap((m) => [
        staff.historyLine(m.role, m.content),
        ...(m.staff_note && m.staff_note !== note ? [m.staff_note] : []),
      ]);
      if (pendingUserMessage) lines.push(staff.customer(pendingUserMessage));
      if (pendingReply) lines.push(staff.historyLine("assistant", pendingReply));
      return formatHandoffBody(session.locale, source, label, note, lines, session.channel, contact);
    };
    if (replacing.has(sessionId)) throw new Error("The replacement handoff summary is still pending");
    let thread = session.handoff_thread;
    if (thread === null || channel.acceptsThread?.(thread) === false) {
      thread = await channel.openThread(title);
      await setThread(sessionId, thread);
      await channel.post(thread, body());
    } else {
      let replace = options.replace;
      if (!replace && !options.resume) {
        if (label) await channel.renameThread(thread, title).catch(() => {});
        try {
          await channel.post(thread, body());
        } catch (err) {
          if (!channel.isThreadMissing?.(err)) throw err;
          replace = true;
        }
      }
      if (replace || options.resume) {
        if (replacing.has(sessionId)) throw new Error("The replacement handoff summary is still pending");
        replacing.add(sessionId);
        try {
          const postHistory = async (target: string) => {
            const pending = channel.prepareThreadReplacement?.(sessionId);
            if (pending?.size) history = history.filter(m => !pending.has(m.id));
            const text = body();
            const hash = createHash("sha256").update(text).digest("hex");
            const resume = target === session.handoff_thread ? options.resume : undefined;
            await channel.post(target, text, {
              skipParts: resume?.hash === hash ? resume.parts : 0,
              onPartSent: (parts) => {
                ctx.db.run(
                  `UPDATE chat_sessions SET handoff_summary_hash = ?, handoff_summary_parts = ?
                   WHERE id = ? AND handoff_thread = ? AND handoff_summary_pending = 1`,
                  hash, parts, sessionId, target,
                );
              },
            });
          };
          if (options.resume) {
            try {
              await postHistory(thread);
            } catch (err) {
              if (!channel.isThreadMissing?.(err)) throw err;
              replace = true;
            }
          }
          if (replace) {
            const deleted = thread;
            thread = await channel.openThread(title);
            await setThread(sessionId, thread, deleted);
            await postHistory(thread);
          }
        } finally {
          replacing.delete(sessionId);
        }
      }
    }
    if (history.length) {
      const last = history.at(-1)!.id;
      recordHandoffSummaryUpTo(sessionId, last);
      await ctx.store.confirmSummary(sessionId, history[0].id, last);
    }
    ctx.db.run(
      `UPDATE chat_sessions SET handoff_summary_pending = 0, handoff_summary_hash = NULL, handoff_summary_parts = 0
       WHERE id = ? AND handoff_thread = ? AND handoff_summary_pending = 1`,
      sessionId, thread,
    );
    return { thread, source };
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

  // Records a staff reply: atomically stores it with its delivery row (reopening the session to human mode if it was
  // with the AI), wakes the outbox and updates presence. Throws if the session has no handoff thread.
  async function recordAgentReply(
    sessionId: string,
    content: string,
    idempotencyKey?: string,
    options?: { notifyPresence?: boolean },
  ): Promise<{ id: number; reopened: boolean; channel: Channel; duplicate?: false } | { duplicate: true } | null> {
    const id = sessionId.toLowerCase();
    const saved = await addAgentReply(id, content, idempotencyKey);
    if (!saved) return null;
    if (saved.duplicate) return { duplicate: true };
    if (!saved.hasThread || saved.id === null) {
      throw new Error("Cannot record agent reply: session has no handoff thread");
    }
    const presence = presenceOf(ctx, saved.channel);
    if (saved.reopened) {
      publish(id, { type: "mode", mode: "human" });
      presence?.handedOver(id);
    }
    // the reply was stored with its delivery row; the outbox sends it
    ctx.outbox.kick();
    if (!saved.reopened && options?.notifyPresence !== false) {
      await presence?.agentReplied(id);
    }
    return { id: saved.id, reopened: saved.reopened, channel: saved.channel };
  }

  // Ends human mode for custom handoff channels and notifies open web SSE streams that AI handling resumed.
  // Throws if the session exists without a handoff_thread.
  async function closeHumanMode(sessionId: string): Promise<boolean> {
    const id = sessionId.toLowerCase();
    const result = await closeHumanSession(id);
    if (!result) return false;
    if (!result.hasThread) {
      throw new Error("Cannot close human mode: session has no handoff thread");
    }
    if (result.closed) {
      // the channel's pending notices end; nothing here waits for notices already being posted
      void presenceOf(ctx, result.channel)?.handedBack(id).catch((err) => ctx.logger.error(err));
      publish(id, { type: "mode", mode: "ai" });
    }
    return result.closed;
  }

  return { forwardToAgent, handoffSummaryMaxMessageId, handoff, formatTopicTitle, formatHandoffBody, recordAgentReply, closeHumanMode };
}
