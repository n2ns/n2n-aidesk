import type { ChatDb, ChatEventSink, Place } from "./types.js";

export type { Place };
// the id of the customer channel that created the session ("web", "telegram", …)
export type Channel = string;
export type Mode = "ai" | "human";
export type PendingHandoff = {
  locale: string;
  source: "ai" | "button";
  note?: string;
  label?: string;
  leadReply?: string;
  createdAt?: number;
  // told to the customer when the handoff starts, instead of the plugin's connecting text
  connecting?: string;
};
export type Session = {
  id: string;
  channel?: Channel;
  locale: string;
  mode: Mode;
  handoff_thread: string | null;
  shared_location: Place | null;
  draft_version: string | null;
  customer_contact?: string | null;
  pending_handoff?: PendingHandoff | null;
  last_message_at?: Date | null;
};
export type StoredMessage = { id: number; role: "user" | "assistant" | "agent"; content: string };

const SESSION = "id, channel, locale, mode, handoff_thread, shared_location, pending_action->>'version' AS draft_version, customer_contact, pending_handoff, last_message_at";

// asksContact: the session's channel asks for contact details before a handoff (only then a handoff can be pending)
export function isPendingHandoffActive(
  session: Pick<Session, "pending_handoff" | "last_message_at"> | null | undefined,
  idleMinutes: number,
  asksContact: boolean,
  now = Date.now(),
): boolean {
  if (!session || !asksContact || !session.pending_handoff) return false;
  const createdAt = typeof session.pending_handoff.createdAt === "number"
    ? session.pending_handoff.createdAt
    : session.last_message_at
      ? new Date(session.last_message_at).getTime()
      : now;
  return now - createdAt < idleMinutes * 60_000;
}

export const AGENT_PAGE_SIZE = 100;

export type Queryable = Pick<ChatDb, "query">;
export type ChannelPurge = (db: Queryable, retentionDays: number) => Promise<void>;
export type ChatStore = ReturnType<typeof createStore>;

// The storage functions of one Chat instance, bound to its database (or to a connection that holds a session lock).
export function createStore(db: Queryable, hooks: { bumpSessionEpoch(sessionId: string): number; emit: ChatEventSink }) {
  const { bumpSessionEpoch } = hooks;
  // Creates a web session on its first message; the id comes from the client. The visitor's IP address is kept
  // from that first message only: a later message from another address does not change it.
  // Returns undefined without modifying the row if the id already belongs to a non-web channel.
  async function ensureSession(id: string, locale: string, ip: string | null, channel: Channel = "web"): Promise<Session | undefined> {
    const { rows } = await db.query<Session & { created: boolean }>(
      `INSERT INTO chat_sessions (id, channel, locale, ip) VALUES ($1, $4, $2, $3)
       ON CONFLICT (id) DO UPDATE SET locale = EXCLUDED.locale
       WHERE chat_sessions.channel = $4
       RETURNING ${SESSION}, (xmax = 0) AS created`,
      [id, locale, ip, channel],
    );
    const row = rows[0];
    if (!row) return undefined;
    const { created, ...session } = row;
    if (created) hooks.emit({ type: "session_created", sessionId: session.id, channel, locale });
    return session;
  }

  // The session a handoff thread belongs to.
  async function sessionIdByThread(thread: string): Promise<string | undefined> {
    const { rows } = await db.query<{ id: string }>("SELECT id FROM chat_sessions WHERE handoff_thread = $1", [thread]);
    return rows[0]?.id;
  }

  async function getSession(id: string): Promise<Session | undefined> {
    const { rows } = await db.query<Session>(
      `SELECT ${SESSION} FROM chat_sessions WHERE id = $1`,
      [id],
    );
    return rows[0];
  }

  // A correction must invalidate the displayed draft even if the model never answers.
  async function invalidateDraft(id: string, version: string) {
    await db.query("UPDATE chat_sessions SET pending_action=NULL WHERE id=$1 AND pending_action->>'version'=$2", [id, version]);
  }

  // human_since and away_notice (see presence.ts) only mean something while a person answers
  async function setMode(id: string, mode: Mode) {
    await db.query(
      "UPDATE chat_sessions SET mode = $2, shared_location = NULL, pending_action = NULL, pending_handoff = NULL, human_since = CASE WHEN $2 = 'human' THEN now() END, away_notice = NULL WHERE id = $1",
      [id, mode],
    );
    bumpSessionEpoch(id);
  }

  // Atomically ends human mode if the session is currently in human mode and has a handoff thread.
  // Returns null if the session does not exist, or { closed, hasThread } otherwise.
  async function closeHumanSession(id: string): Promise<{ closed: boolean; hasThread: boolean; channel: Channel } | null> {
    const { rows } = await db.query<{ closed: boolean; has_thread: boolean; channel: Channel }>(
      `WITH target AS (
         SELECT id, mode, handoff_thread, channel FROM chat_sessions WHERE id = $1 FOR UPDATE
       ), u AS (
         UPDATE chat_sessions
         SET mode = 'ai', shared_location = NULL, pending_action = NULL, pending_handoff = NULL,
             human_since = NULL, away_notice = NULL
         WHERE id = (SELECT id FROM target WHERE mode = 'human' AND handoff_thread IS NOT NULL)
         RETURNING id
       )
       SELECT (EXISTS (SELECT 1 FROM u)) AS closed,
              (target.handoff_thread IS NOT NULL) AS has_thread,
              target.channel
       FROM target`,
      [id],
    );
    const row = rows[0];
    if (!row) return null;
    if (row.closed) bumpSessionEpoch(id);
    return { closed: row.closed, hasThread: row.has_thread, channel: row.channel };
  }

  // Atomically appends an agent reply and reopens the session to human mode if it was in AI mode,
  // requiring the session to already have a handoff_thread.
  // idempotencyKey (stored as client_message_id): a second reply with the same key stores nothing (duplicate).
  async function addAgentReply(
    sessionId: string,
    content: string,
    idempotencyKey?: string,
  ): Promise<{ id: number | null; channel: Channel; reopened: boolean; hasThread: boolean; duplicate: boolean } | null> {
    const { rows } = await db.query<{ id: string | null; channel: Channel; reopened: boolean; has_thread: boolean; duplicate: boolean }>(
      `WITH target AS (
         SELECT id, channel, mode, handoff_thread FROM chat_sessions WHERE id = $1 FOR UPDATE
       ), m AS (
         INSERT INTO chat_messages (session_id, role, content, client_message_id)
         SELECT id, 'agent', $2, $3 FROM target WHERE handoff_thread IS NOT NULL
         ON CONFLICT (session_id, client_message_id) WHERE client_message_id IS NOT NULL DO NOTHING
         RETURNING id
       ), d AS (
         INSERT INTO chat_deliveries (session_id, message_id, channel)
         SELECT $1, m.id, target.channel FROM m, target
       ), s AS (
         UPDATE chat_sessions
         SET last_message_at = now(),
             last_message_id = GREATEST(COALESCE(last_message_id, 0), (SELECT id FROM m)),
             mode = 'human',
             shared_location = CASE WHEN mode = 'ai' THEN NULL ELSE shared_location END,
             pending_action = CASE WHEN mode = 'ai' THEN NULL ELSE pending_action END,
             pending_handoff = CASE WHEN mode = 'ai' THEN NULL ELSE pending_handoff END,
             human_since = CASE WHEN mode = 'ai' THEN now() ELSE human_since END,
             away_notice = CASE WHEN mode = 'ai' THEN NULL ELSE away_notice END
         WHERE id = $1 AND EXISTS (SELECT 1 FROM m)
       )
       SELECT (SELECT id::bigint FROM m) AS id,
              target.channel,
              (target.mode = 'ai') AS reopened,
              (target.handoff_thread IS NOT NULL) AS has_thread,
              ($3::text IS NOT NULL AND target.handoff_thread IS NOT NULL AND NOT EXISTS (SELECT 1 FROM m)) AS duplicate
       FROM target`,
      [sessionId, content, idempotencyKey ?? null],
    );
    const row = rows[0];
    if (!row) return null;
    if (row.id !== null && row.reopened) bumpSessionEpoch(sessionId);
    return {
      id: row.id === null ? null : Number(row.id), channel: row.channel, reopened: row.id !== null && row.reopened,
      hasThread: row.has_thread, duplicate: row.duplicate,
    };
  }

  // Conditionally inserts an assistant reply only if the session is still in AI mode and last_message_id still matches
  // this turn's user message. Locks the chat_sessions row with FOR UPDATE so PostgreSQL READ COMMITTED re-evaluates
  // both mode = 'ai' and last_message_id = $8 against the latest committed row after any concurrent writer commits.
  async function addAssistantMessageIfAi(
    sessionId: string,
    afterMessageId: number,
    content: string,
    reply: { status: "complete" | "aborted" | "error"; model: string; promptTokens?: number; completionTokens?: number; staffNote?: string },
  ): Promise<number | null> {
    const { rows } = await db.query<{ id: string }>(
      `WITH s AS (
         SELECT id FROM chat_sessions
         WHERE id = $1 AND mode = 'ai' AND last_message_id = $8
         FOR UPDATE
       ), m AS (
         INSERT INTO chat_messages (session_id, role, content, status, model, prompt_tokens, completion_tokens, staff_note)
         SELECT s.id, 'assistant', $2, $3, $4, $5, $6, $7
         FROM s
         RETURNING id
       ), u AS (
         UPDATE chat_sessions
         SET last_message_at = now(),
             last_message_id = GREATEST(COALESCE(last_message_id, 0), (SELECT id FROM m))
         WHERE id = $1 AND EXISTS (SELECT 1 FROM m)
       )
       SELECT id::bigint AS id FROM m`,
      [sessionId, content, reply.status, reply.model, reply.promptTokens ?? null, reply.completionTokens ?? null, reply.staffNote ?? null, afterMessageId],
    );
    return rows[0] ? Number(rows[0].id) : null;
  }

  // Checks whether a session has left AI mode or recorded any newer message after an in-flight turn's user message.
  async function hasSessionMovedPast(
    sessionId: string,
    afterMessageId: number,
  ): Promise<{ mode: Mode; advanced: boolean } | undefined> {
    const { rows } = await db.query<{ mode: Mode; advanced: boolean }>(
      `SELECT mode,
              (mode <> 'ai' OR last_message_id IS DISTINCT FROM $2) AS advanced
       FROM chat_sessions
       WHERE id = $1`,
      [sessionId, afterMessageId],
    );
    return rows[0];
  }

  async function setPendingHandoff(id: string, pending: PendingHandoff | null): Promise<boolean> {
    if (pending === null) {
      await db.query("UPDATE chat_sessions SET pending_handoff = NULL WHERE id = $1", [id]);
      return true;
    }
    const stamped: PendingHandoff = { ...pending, createdAt: pending.createdAt ?? Date.now() };
    const { rows } = await db.query(
      `UPDATE chat_sessions
       SET pending_handoff = $2::jsonb, pending_action = NULL
       WHERE id = $1 AND mode = 'ai'
       RETURNING id`,
      [id, JSON.stringify(stamped)],
    );
    return rows.length > 0;
  }

  // Clears pending_handoff only if the stored row is still expired, so a stale reader never deletes a fresh handoff written concurrently.
  async function clearExpiredPendingHandoff(id: string, idleMinutes: number): Promise<boolean> {
    const staleBefore = Date.now() - idleMinutes * 60_000;
    const { rows } = await db.query(
      `UPDATE chat_sessions
       SET pending_handoff = NULL
       WHERE id = $1
         AND pending_handoff IS NOT NULL
         AND COALESCE((pending_handoff->>'createdAt')::bigint, (EXTRACT(EPOCH FROM last_message_at) * 1000)::bigint, 0) <= $2
       RETURNING id`,
      [id, staleBefore],
    );
    return rows.length > 0;
  }

  // Atomically claims a pending handoff while the session is still in AI mode with no active (non-expired) pending handoff.
  async function claimPendingHandoff(id: string, pending: PendingHandoff, idleMinutes: number): Promise<boolean> {
    const now = Date.now();
    const stamped: PendingHandoff = { ...pending, createdAt: pending.createdAt ?? now };
    const staleBefore = now - idleMinutes * 60_000;
    const { rows } = await db.query(
      `UPDATE chat_sessions
       SET pending_handoff = $2::jsonb, pending_action = NULL
       WHERE id = $1 AND mode = 'ai'
         AND (
           pending_handoff IS NULL
           OR COALESCE((pending_handoff->>'createdAt')::bigint, (EXTRACT(EPOCH FROM last_message_at) * 1000)::bigint, 0) <= $3
         )
       RETURNING id`,
      [id, JSON.stringify(stamped), staleBefore],
    );
    return rows.length > 0;
  }

  async function setCustomerContact(id: string, contact: string) {
    await db.query("UPDATE chat_sessions SET customer_contact = $2 WHERE id = $1", [id, contact]);
  }

  async function setThread(id: string, thread: string) {
    await db.query("UPDATE chat_sessions SET handoff_thread = $2 WHERE id = $1", [id, thread]);
  }

  async function addMessage(
    sessionId: string,
    role: StoredMessage["role"],
    content: string,
    reply?: { status: "complete" | "aborted" | "error"; model: string; promptTokens?: number; completionTokens?: number; staffNote?: string },
    clearAction = false,
    place?: Place,
    clientMessageId?: string,
  ) {
    const { rows } = await db.query<{ id: string }>(
      `WITH m AS (
         INSERT INTO chat_messages (session_id, role, content, status, model, prompt_tokens, completion_tokens, staff_note, client_message_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $9, $11) RETURNING id
       ), s AS (UPDATE chat_sessions SET last_message_at = now(),
           last_message_id = GREATEST(COALESCE(last_message_id, 0), (SELECT id FROM m)),
           shared_location = COALESCE($10::jsonb, shared_location),
           pending_action = CASE WHEN $8 THEN NULL ELSE pending_action END WHERE id = $1)
       SELECT id::bigint AS id FROM m`,
      [sessionId, role, content, reply?.status ?? null, reply?.model ?? null, reply?.promptTokens ?? null, reply?.completionTokens ?? null, clearAction, reply?.staffNote ?? null, place ?? null, clientMessageId ?? null],
    );
    return Number(rows[0].id);
  }

  // Per-session serialization protects the lookup, and the unique index backs
  // it up. Never resend a keyed message with an unknown delivery outcome.
  // The stored row for a keyed message: delivered once forwarding was confirmed, rejected when the
  // channel definitely did not post it. Neither means the outcome is unknown.
  async function priorForward(sessionId: string, clientId: string) {
    const { rows } = await db.query<{ id: string; delivered: boolean; rejected: boolean }>(
      `SELECT id, forwarded_at IS NOT NULL AS delivered, forward_rejected_at IS NOT NULL AS rejected
       FROM chat_messages WHERE session_id = $1 AND client_message_id = $2`,
      [sessionId, clientId],
    );
    const row = rows[0];
    return row && { id: Number(row.id), delivered: row.delivered, rejected: row.rejected };
  }

  // The channel answered that it did not post this keyed message, so a retry may forward it again.
  async function rejectForward(id: number) {
    await db.query("UPDATE chat_messages SET forward_rejected_at = now() WHERE id = $1 AND forwarded_at IS NULL", [id]);
  }

  // A rejected keyed message whose session left human mode stays stored; its key is freed for a new turn.
  async function releaseForwardKey(id: number) {
    await db.query("UPDATE chat_messages SET client_message_id = NULL WHERE id = $1", [id]);
  }

  // An AI turn already has a stored user message when it switches to human mode.
  async function bindForward(sessionId: string, id: number, clientId: string) {
    const { rows } = await db.query(
      "UPDATE chat_messages SET client_message_id = $3 WHERE session_id = $1 AND id = $2 AND role = 'user' RETURNING id",
      [sessionId, id, clientId],
    );
    if (!rows.length) throw new Error("Missing customer message for handoff");
  }

  async function confirmForward(id: number) {
    await db.query("UPDATE chat_messages SET forwarded_at = now(), forward_rejected_at = NULL WHERE id = $1", [id]);
  }

  type MessageRow = Omit<StoredMessage, "id"> & { id: string };

  function numericId<T extends MessageRow>(row: T) {
    const { id, ...rest } = row;
    return { ...rest, id: Number(id) };
  }

  function listHandoffMessages(sessionId: string) {
    return listMessages(sessionId, 100);
  }

  async function listMessages(sessionId: string, limit?: number) {
    const { rows } = await db.query<MessageRow & { staff_note: string | null }>(
      `SELECT id::bigint AS id, role, content, staff_note FROM (
         SELECT id, role, content, staff_note FROM chat_messages WHERE session_id = $1 ORDER BY id DESC LIMIT $2
       ) recent ORDER BY id`,
      [sessionId, limit ?? null],
    );
    return rows.map(numericId);
  }

  // Returns the newest N stored messages in chronological order (for supplying context to the model),
  // excluding failed or aborted assistant rows (such as "(no text)").
  async function listRecentMessages(sessionId: string, limit: number) {
    const { rows } = await db.query<MessageRow>(
      `SELECT id::bigint AS id, role, content FROM (
         SELECT id, role, content FROM chat_messages
         WHERE session_id = $1 AND (role <> 'assistant' OR status = 'complete')
         ORDER BY id DESC LIMIT $2
       ) recent ORDER BY id ASC`,
      [sessionId, limit],
    );
    return rows.map(numericId);
  }

  // Returns up to the newest `limit` non-error messages (user, complete assistant, agent) in chronological order.
  async function listPublicMessages(sessionId: string, limit = 200) {
    const { rows } = await db.query<MessageRow & { created_at: Date }>(
      `SELECT id::bigint AS id, role, content, created_at FROM (
         SELECT id, role, content, created_at
         FROM chat_messages
         WHERE session_id = $1 AND (role <> 'assistant' OR status = 'complete')
         ORDER BY id DESC
         LIMIT $2
       ) recent
       ORDER BY id ASC`,
      [sessionId, limit],
    );
    return rows.map(numericId);
  }

  async function lastCompletedReply(sessionId: string) {
    const { rows } = await db.query(
      `SELECT CASE WHEN role = 'assistant' AND status = 'complete' THEN content END AS content
       FROM chat_messages WHERE session_id = $1 ORDER BY id DESC LIMIT 1`,
      [sessionId],
    );
    return rows[0]?.content ?? null;
  }

  async function agentMessagesAfter(sessionId: string, afterId: number) {
    const { rows } = await db.query<MessageRow>(
      "SELECT id::bigint AS id, role, content FROM chat_messages WHERE session_id = $1 AND role = 'agent' AND id > $2 ORDER BY id LIMIT $3",
      [sessionId, afterId, AGENT_PAGE_SIZE],
    );
    return rows.map(numericId);
  }

  // The staff messages after afterId that open chat windows may show, oldest first: those whose delivery was sent
  // (or that have no delivery row), plus inFlight, the ones being delivered right now. The outbox delivers a
  // session's rows strictly in order, so a message is never returned while an earlier one is still pending.
  async function deliveredAgentMessagesAfter(sessionId: string, afterId: number, inFlight: readonly number[] = []) {
    const { rows } = await db.query<MessageRow>(
      `SELECT m.id::bigint AS id, m.role, m.content FROM chat_messages m
       WHERE m.session_id = $1 AND m.role = 'agent' AND m.id > $2
         AND (m.id = ANY($3::bigint[])
           OR NOT EXISTS (SELECT 1 FROM chat_deliveries d WHERE d.message_id = m.id AND d.status <> 'sent'))
       ORDER BY m.id LIMIT $4`,
      [sessionId, afterId, [...inFlight], AGENT_PAGE_SIZE],
    );
    return rows.map(numericId);
  }

  // Expire messages even in long-running chats. A ticket can outlive its chat.
  async function purge(retentionDays: number, channelPurges: readonly ChannelPurge[] = []) {
    await db.query(`UPDATE chat_sessions SET shared_location = NULL
      WHERE (shared_location->>'timestamp')::double precision < extract(epoch from now() - make_interval(days => $1)) * 1000`, [retentionDays]);
    for (const channelPurge of channelPurges) await channelPurge(db, retentionDays);
    await db.query("DELETE FROM chat_messages WHERE created_at < now() - make_interval(days => $1)", [retentionDays]);
    await db.query(`DELETE FROM chat_sessions s
      WHERE last_message_at < now() - make_interval(days => $1)
        AND NOT EXISTS (SELECT FROM chat_messages WHERE session_id = s.id)`, [retentionDays]);
  }

  return { ensureSession, sessionIdByThread, getSession, invalidateDraft, setMode, closeHumanSession, addAgentReply, addAssistantMessageIfAi, hasSessionMovedPast, setPendingHandoff, clearExpiredPendingHandoff, claimPendingHandoff, setCustomerContact, setThread, addMessage, priorForward, rejectForward, releaseForwardKey, bindForward, confirmForward, listHandoffMessages, listMessages, listRecentMessages, listPublicMessages, lastCompletedReply, agentMessagesAfter, deliveredAgentMessagesAfter, purge };
}
