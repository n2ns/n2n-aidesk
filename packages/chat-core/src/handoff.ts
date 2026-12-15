import { extractCustomerContact, stripContactFromLabel } from "./contact.js";
import { publish } from "./events.js";
import { watch } from "./presence.js";
import { chatRuntime } from "./runtime.js";
import { getSession, listMessages, setCustomerContact, setMode, setThread, type Channel, type Place, type StoredMessage } from "./store.js";

// Passes a customer's message to the person answering the conversation (its handoff thread).
// A null thread is passed through as before; the channel decides what that means.
export async function forwardToAgent(thread: string | null, message: { text: string } | { place: Place }) {
  const { channel, handoff: { staff } } = chatRuntime();
  if ("place" in message) {
    await channel.postLocation(thread!, message.place);
    await channel.post(thread!, staff.customerLocation(message.place));
  } else {
    await channel.post(thread!, staff.customer(message.text));
  }
}

// one handoff at a time per session, so a double click cannot open two topics
const running = new Map<string, Promise<boolean>>();

// Hands the conversation to a person: opens (or reuses) its handoff thread, posts the history so far and stops the AI.
// Returns true if this invocation actually transitioned the session and sent the opening summary (false if already human or joined an in-flight handoff).
export function handoff(
  sessionId: string,
  note?: string,
  pendingReply?: string,
  labelHint?: string,
  sourceOverride?: string,
  pendingUserMessage?: string,
): Promise<boolean> {
  const existing = running.get(sessionId);
  if (existing) return existing.then(() => false);
  const job = run(sessionId, note, pendingReply, labelHint, sourceOverride, pendingUserMessage)
    .finally(() => running.delete(sessionId));
  running.set(sessionId, job);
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
  const history = await listMessages(sessionId);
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
