import { extractCustomerContact, stripContactFromLabel } from "./contact.js";
import { publish } from "./events.js";
import { agentReplied, watch } from "./presence.js";
import { chatRuntime } from "./runtime.js";
import {
  addAgentReply, closeHumanSession, getSession, listHandoffMessages, setCustomerContact, setMode, setThread,
  type Channel, type Place, type StoredMessage,
} from "./store.js";

// Passes a customer's message to the person answering the conversation (its handoff thread).
// Throws if the session has no handoff thread instead of passing null to the channel adapter.
// True when a HandoffChannel call failed with notDelivered: the channel answered that nothing was posted.
export function isNotDelivered(err: unknown): boolean {
  return (err as { notDelivered?: unknown } | null)?.notDelivered === true;
}

export async function forwardToAgent(thread: string | null, message: { text: string } | { place: Place }) {
  if (!thread) throw new Error("Cannot forward message: session has no handoff thread");
  const { channel, handoff: { staff } } = chatRuntime();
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

export function handoffSummaryMaxMessageId(sessionId: string): number {
  return summaryMaxMessageId.get(sessionId.toLowerCase()) ?? 0;
}

// Hands the conversation to a person: opens (or reuses) its handoff thread, posts recent history and stops the AI.
// Returns true if this invocation actually transitioned the session and sent the opening summary (false if already human or joined an in-flight handoff).
export function handoff(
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

  const { channel, handoff: plugin, turn } = chatRuntime();
  const { staff } = plugin;
  const isTelegram = session.channel === "telegram";
  const history = await listHandoffMessages(sessionId);
  const userTexts = [
    ...history.filter((m) => m.role === "user").map((m) => m.content),
    ...(pendingUserMessage ? [pendingUserMessage] : []),
  ];
  const contact = isTelegram
    ? null
    : extractCustomerContact(userTexts, session.customer_contact, turn.contact);
  if (contact && contact !== session.customer_contact) {
    await setCustomerContact(sessionId, contact);
  }
  const labelHistory: StoredMessage[] = pendingUserMessage
    ? [...history, { id: 0, role: "user", content: pendingUserMessage }]
    : history;
  const label = await plugin.handoffLabel(labelHistory, note, labelHint);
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
  const source = sourceOverride ?? (pendingReply ? staff.source.system : isTelegram ? staff.source.customerRequest : staff.source.button);
  await channel.post(thread, formatHandoffBody(session.locale, source, label, note, lines, session.channel, contact));
  recordHandoffSummaryUpTo(sessionId, history.at(-1)?.id ?? 0);
  await setMode(sessionId, "human");
  publish(sessionId, { type: "mode", mode: "human" });
  if (!isTelegram) watch(sessionId);
  return true;
}

export function formatTopicTitle(
  locale: string,
  sessionId: string,
  labelRaw: string | null,
  channel?: Channel,
) {
  const { channel: handoffChannel, handoff: { staff }, turn } = chatRuntime();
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

export function formatHandoffBody(
  locale: string,
  source: string,
  labelRaw: string | null,
  note: string | undefined,
  lines: string[],
  channel?: Channel,
  contact?: string | null,
) {
  const { handoff: { staff } } = chatRuntime();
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

// Records a human agent reply for custom handoff channels, atomically reopening the session to human mode if needed,
// publishing live web SSE events, and updating away-notice presence state.
// Throws if the session exists without a handoff_thread.
export async function recordAgentReply(
  sessionId: string,
  content: string,
): Promise<{ id: number; reopened: boolean } | null> {
  const id = sessionId.toLowerCase();
  const saved = await addAgentReply(id, content);
  if (!saved) return null;
  if (!saved.hasThread || saved.id === null) {
    throw new Error(`Cannot record agent reply: session ${id} has no handoff thread`);
  }
  if (saved.channel !== "telegram") {
    if (saved.reopened) {
      publish(id, { type: "mode", mode: "human" });
      watch(id);
    }
    publish(id, { type: "message", id: saved.id, content });
    if (!saved.reopened) await agentReplied(id);
  }
  return { id: saved.id, reopened: saved.reopened };
}

// Ends human mode for custom handoff channels and notifies open web SSE streams that AI handling resumed.
// Throws if the session exists without a handoff_thread.
export async function closeHumanMode(sessionId: string): Promise<boolean> {
  const id = sessionId.toLowerCase();
  const result = await closeHumanSession(id);
  if (!result) return false;
  if (!result.hasThread) {
    throw new Error(`Cannot close human mode: session ${id} has no handoff thread`);
  }
  if (result.closed) publish(id, { type: "mode", mode: "ai" });
  return result.closed;
}
