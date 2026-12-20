import { clearToolResults, purgeExpiredToolResults } from "./tool-results.js";
import type { ChatDatabase } from "./db.js";
import type { ChatEventSink, Place } from "./types.js";

export type { Place };
// the id of the customer channel that created the session ("web", "telegram", …)
export type Channel = string;
export type Mode = "ai" | "human";
export type PendingHandoff = {
  locale: string;
  source: "ai" | "button";
  sourceOverride?: string;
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

const SESSION = "id, channel, locale, mode, handoff_thread, shared_location, pending_action ->> 'version' AS draft_version, customer_contact, pending_handoff, last_message_at";

// A chat_sessions row selected with SESSION, as SQLite returns it.
export type SessionRow = {
  id: string;
  channel: string;
  locale: string;
  mode: Mode;
  handoff_thread: string | null;
  shared_location: string | null;
  draft_version: string | number | null;
  customer_contact: string | null;
  pending_handoff: string | null;
  last_message_at: number | null;
};

const parseJson = (value: string | null) => (value === null ? null : JSON.parse(value));

export function sessionFromRow(row: SessionRow): Session {
  return {
    id: row.id,
    channel: row.channel,
    locale: row.locale,
    mode: row.mode,
    handoff_thread: row.handoff_thread,
    shared_location: parseJson(row.shared_location),
    draft_version: row.draft_version === null ? null : String(row.draft_version),
    customer_contact: row.customer_contact,
    pending_handoff: parseJson(row.pending_handoff),
    last_message_at: row.last_message_at === null ? null : new Date(row.last_message_at),
  };
}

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

export type ChannelPurge = (db: ChatDatabase, retentionDays: number) => Promise<void>;
export type ChatStore = ReturnType<typeof createStore>;

const DAY_MS = 86_400_000;

// The storage functions of one Chat instance, bound to its database. Each function is one short transaction.
export function createStore(db: ChatDatabase, hooks: { bumpSessionEpoch(sessionId: string): number; emit: ChatEventSink }) {
  const { bumpSessionEpoch } = hooks;
  // Creates a web session on its first message; the id comes from the client. The visitor's IP address is kept
  // from that first message only: a later message from another address does not change it.
  // Returns undefined without modifying the row if the id already belongs to a non-web channel.
  async function ensureSession(id: string, locale: string, ip: string | null, channel: Channel = "web"): Promise<Session | undefined> {
    const key = id.toLowerCase();
    return db.transaction(() => {
      const existing = db.get<{ channel: string }>("SELECT channel FROM chat_sessions WHERE id = ?", key);
      if (existing && existing.channel !== channel) return undefined;
      if (existing) {
        db.run("UPDATE chat_sessions SET locale = ? WHERE id = ?", locale, key);
      } else {
        const now = Date.now();
        db.run(
          "INSERT INTO chat_sessions (id, channel, locale, ip, created_at, last_message_at) VALUES (?, ?, ?, ?, ?, ?)",
          key, channel, locale, ip, now, now,
        );
      }
      const row = db.get<SessionRow>(`SELECT ${SESSION} FROM chat_sessions WHERE id = ?`, key)!;
      if (!existing) hooks.emit({ type: "session_created", sessionId: row.id, channel, locale });
      return sessionFromRow(row);
    });
  }

  // The session a handoff thread belongs to.
  async function sessionIdByThread(thread: string): Promise<string | undefined> {
    return db.get<{ id: string }>("SELECT id FROM chat_sessions WHERE handoff_thread = ?", thread)?.id;
  }

  async function getSession(id: string): Promise<Session | undefined> {
    const row = db.get<SessionRow>(`SELECT ${SESSION} FROM chat_sessions WHERE id = ?`, id);
    return row && sessionFromRow(row);
  }

  // A correction must invalidate the displayed draft even if the model never answers.
  async function invalidateDraft(id: string, version: string) {
    db.run("UPDATE chat_sessions SET pending_action = NULL WHERE id = ? AND CAST(pending_action ->> 'version' AS TEXT) = ?", id, version);
  }

  // human_since and away_notice (see presence.ts) only mean something while a person answers
  async function setMode(id: string, mode: Mode, handoff?: { channel: Channel; thread: string; source: string }) {
    db.transaction(() => {
      db.run(
        `UPDATE chat_sessions SET mode = ?, shared_location = NULL, pending_action = NULL, pending_handoff = NULL,
           human_since = CASE WHEN ? = 'human' THEN ? END, away_notice = NULL WHERE id = ?`,
        mode, mode, Date.now(), id,
      );
      if (handoff) hooks.emit({ type: "handoff_started", sessionId: id, ...handoff });
    });
    bumpSessionEpoch(id);
  }

  // Staff closes require a thread. Startup also recovers sessions with a missing thread.
  // Returns null if the session is missing or the expected thread changed, or { closed, hasThread } otherwise.
  async function closeHumanSession(id: string, reason?: "disabled" | "unreachable", expectedThread?: string): Promise<{ closed: boolean; hasThread: boolean; channel: Channel } | null> {
    const row = db.transaction(() => {
      const target = db.get<{ mode: Mode; handoff_thread: string | null; channel: Channel }>(
        "SELECT mode, handoff_thread, channel FROM chat_sessions WHERE id = ?", id,
      );
      if (!target || (expectedThread !== undefined && target.handoff_thread !== expectedThread)) return null;
      const closed = target.mode === "human" && (target.handoff_thread !== null || reason !== undefined);
      if (closed) {
        db.run(
          `UPDATE chat_sessions SET mode = 'ai', shared_location = NULL, pending_action = NULL, pending_handoff = NULL,
             human_since = NULL, away_notice = NULL WHERE id = ?`,
          id,
        );
        hooks.emit({ type: "handoff_closed", sessionId: id, ...(reason ? { reason } : {}) });
      }
      return { closed, hasThread: target.handoff_thread !== null, channel: target.channel };
    });
    if (row?.closed) bumpSessionEpoch(id);
    return row;
  }

  // Atomically appends an agent reply (with its delivery row) and reopens the session to human mode if it was in AI
  // mode, requiring the session to already have a handoff_thread.
  // idempotencyKey (stored as client_message_id): a second reply with the same key stores nothing (duplicate).
  async function addAgentReply(
    sessionId: string,
    content: string,
    idempotencyKey?: string,
  ): Promise<{ id: number | null; channel: Channel; reopened: boolean; hasThread: boolean; duplicate: boolean } | null> {
    const row = db.transaction(() => {
      const target = db.get<{ id: string; channel: Channel; mode: Mode; handoff_thread: string | null }>(
        "SELECT id, channel, mode, handoff_thread FROM chat_sessions WHERE id = ?", sessionId,
      );
      if (!target) return null;
      const hasThread = target.handoff_thread !== null;
      const key = idempotencyKey ?? null;
      let id: number | null = null;
      if (hasThread && !(key !== null && db.get(
        "SELECT 1 FROM chat_messages WHERE session_id = ? AND client_message_id = ?", target.id, key,
      ))) {
        const now = Date.now();
        id = db.run(
          "INSERT INTO chat_messages (session_id, role, content, client_message_id, created_at) VALUES (?, 'agent', ?, ?, ?)",
          target.id, content, key, now,
        ).lastInsertRowid;
        db.run("INSERT INTO chat_deliveries (session_id, message_id, channel) VALUES (?, ?, ?)", target.id, id, target.channel);
        db.run(
          `UPDATE chat_sessions
           SET last_message_at = ?1,
               last_message_id = max(COALESCE(last_message_id, 0), ?2),
               shared_location = CASE WHEN mode = 'ai' THEN NULL ELSE shared_location END,
               pending_action = CASE WHEN mode = 'ai' THEN NULL ELSE pending_action END,
               pending_handoff = CASE WHEN mode = 'ai' THEN NULL ELSE pending_handoff END,
               human_since = CASE WHEN mode = 'ai' THEN ?1 ELSE human_since END,
               away_notice = CASE WHEN mode = 'ai' THEN NULL ELSE away_notice END,
               mode = 'human'
           WHERE id = ?3`,
          now, id, target.id,
        );
        if (target.mode === "ai") {
          hooks.emit({ type: "handoff_started", sessionId: target.id, channel: target.channel, thread: target.handoff_thread!, source: "staff" });
        }
      }
      return {
        id, channel: target.channel, reopened: id !== null && target.mode === "ai", hasThread,
        duplicate: key !== null && hasThread && id === null,
      };
    });
    if (row?.reopened) bumpSessionEpoch(sessionId);
    return row;
  }

  // Inserts an assistant reply only if the session is still in AI mode and last_message_id still matches this turn's
  // user message (checked and written in one transaction).
  async function addAssistantMessageIfAi(
    sessionId: string,
    afterMessageId: number,
    content: string,
    reply: { status: "complete" | "aborted" | "error"; model: string; promptTokens?: number; completionTokens?: number; staffNote?: string },
  ): Promise<number | null> {
    return db.transaction(() => {
      const session = db.get<{ id: string }>(
        "SELECT id FROM chat_sessions WHERE id = ? AND mode = 'ai' AND last_message_id = ?", sessionId, afterMessageId,
      );
      if (!session) return null;
      const now = Date.now();
      const id = db.run(
        `INSERT INTO chat_messages (session_id, role, content, status, model, prompt_tokens, completion_tokens, staff_note, created_at)
         VALUES (?, 'assistant', ?, ?, ?, ?, ?, ?, ?)`,
        session.id, content, reply.status, reply.model, reply.promptTokens ?? null, reply.completionTokens ?? null, reply.staffNote ?? null, now,
      ).lastInsertRowid;
      db.run(
        "UPDATE chat_sessions SET last_message_at = ?, last_message_id = max(COALESCE(last_message_id, 0), ?) WHERE id = ?",
        now, id, session.id,
      );
      return id;
    });
  }

  // Checks whether a session has left AI mode or recorded any newer message after an in-flight turn's user message.
  async function hasSessionMovedPast(
    sessionId: string,
    afterMessageId: number,
  ): Promise<{ mode: Mode; advanced: boolean } | undefined> {
    const row = db.get<{ mode: Mode; advanced: number }>(
      "SELECT mode, (mode <> 'ai' OR last_message_id IS NOT ?) AS advanced FROM chat_sessions WHERE id = ?",
      afterMessageId, sessionId,
    );
    return row && { mode: row.mode, advanced: row.advanced === 1 };
  }

  async function setPendingHandoff(id: string, pending: PendingHandoff | null): Promise<boolean> {
    if (pending === null) {
      db.run("UPDATE chat_sessions SET pending_handoff = NULL WHERE id = ?", id);
      return true;
    }
    const stamped: PendingHandoff = { ...pending, createdAt: pending.createdAt ?? Date.now() };
    return db.run(
      "UPDATE chat_sessions SET pending_handoff = ?, pending_action = NULL WHERE id = ? AND mode = 'ai'",
      JSON.stringify(stamped), id,
    ).changes > 0;
  }

  // Clears pending_handoff only if the stored row is still expired, so a stale reader never deletes a fresh handoff written concurrently.
  async function clearExpiredPendingHandoff(id: string, idleMinutes: number): Promise<boolean> {
    const staleBefore = Date.now() - idleMinutes * 60_000;
    return db.run(
      `UPDATE chat_sessions SET pending_handoff = NULL
       WHERE id = ? AND pending_handoff IS NOT NULL
         AND COALESCE(CAST(pending_handoff ->> 'createdAt' AS INTEGER), last_message_at, 0) <= ?`,
      id, staleBefore,
    ).changes > 0;
  }

  // Claims a pending handoff while the session is still in AI mode with no active (non-expired) pending handoff.
  async function claimPendingHandoff(id: string, pending: PendingHandoff, idleMinutes: number): Promise<boolean> {
    const now = Date.now();
    const stamped: PendingHandoff = { ...pending, createdAt: pending.createdAt ?? now };
    const staleBefore = now - idleMinutes * 60_000;
    return db.run(
      `UPDATE chat_sessions SET pending_handoff = ?, pending_action = NULL
       WHERE id = ? AND mode = 'ai'
         AND (pending_handoff IS NULL OR COALESCE(CAST(pending_handoff ->> 'createdAt' AS INTEGER), last_message_at, 0) <= ?)`,
      JSON.stringify(stamped), id, staleBefore,
    ).changes > 0;
  }

  async function setCustomerContact(id: string, contact: string) {
    db.run("UPDATE chat_sessions SET customer_contact = ? WHERE id = ?", contact, id);
  }

  async function setThread(id: string, thread: string, expected?: string) {
    if (expected === undefined) {
      db.run("UPDATE chat_sessions SET handoff_thread = ?, handoff_summary_pending = 0, handoff_summary_hash = NULL, handoff_summary_parts = 0 WHERE id = ?", thread, id);
      return;
    }
    db.transaction(() => {
      const row = db.get<{ channel: Channel }>(
        `UPDATE chat_sessions SET handoff_thread = ?, handoff_summary_pending = 1,
           handoff_summary_hash = NULL, handoff_summary_parts = 0
         WHERE id = ? AND handoff_thread = ? RETURNING channel`, thread, id, expected,
      );
      if (!row) throw new Error("The handoff thread changed during replacement");
      hooks.emit({ type: "handoff_thread_changed", sessionId: id, channel: row.channel, thread });
    });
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
    return db.transaction(() => {
      const now = Date.now();
      const id = db.run(
        `INSERT INTO chat_messages (session_id, role, content, status, model, prompt_tokens, completion_tokens, staff_note, client_message_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        sessionId, role, content, reply?.status ?? null, reply?.model ?? null, reply?.promptTokens ?? null, reply?.completionTokens ?? null,
        reply?.staffNote ?? null, clientMessageId ?? null, now,
      ).lastInsertRowid;
      db.run(
        `UPDATE chat_sessions SET last_message_at = ?, last_message_id = max(COALESCE(last_message_id, 0), ?),
           shared_location = COALESCE(?, shared_location),
           pending_action = CASE WHEN ? THEN NULL ELSE pending_action END
         WHERE id = ?`,
        now, id, place ? JSON.stringify(place) : null, clearAction, sessionId,
      );
      return id;
    });
  }

  // Per-session serialization protects the lookup, and the unique index backs
  // it up. Never resend a keyed message with an unknown delivery outcome.
  // The stored row for a keyed message: delivered once forwarding was confirmed, rejected when the
  // channel definitely did not post it. Neither means the outcome is unknown.
  async function priorForward(sessionId: string, clientId: string) {
    const row = db.get<{ id: number; delivered: number; rejected: number }>(
      `SELECT id, forwarded_at IS NOT NULL AS delivered, forward_rejected_at IS NOT NULL AS rejected
       FROM chat_messages WHERE session_id = ? AND client_message_id = ?`,
      sessionId, clientId,
    );
    return row && { id: row.id, delivered: row.delivered === 1, rejected: row.rejected === 1 };
  }

  // The channel answered that it did not post this keyed message, so a retry may forward it again.
  async function rejectForward(id: number) {
    db.run("UPDATE chat_messages SET forward_rejected_at = ? WHERE id = ? AND forwarded_at IS NULL", Date.now(), id);
  }

  // Before attempting delivery again, an interrupted send must be treated as uncertain.
  async function beginForwardRetry(id: number) {
    const { changes } = db.run(
      "UPDATE chat_messages SET forward_rejected_at = NULL WHERE id = ? AND forward_rejected_at IS NOT NULL AND forwarded_at IS NULL", id,
    );
    return changes === 1;
  }

  // Only rejected messages in the history actually posted to staff are now delivered.
  async function confirmSummary(sessionId: string, first: number, last: number) {
    db.transaction(() => {
      const delivered = db.all<{ client_message_id: string }>(
        `UPDATE chat_messages SET forwarded_at = ?, forward_rejected_at = NULL
         WHERE session_id = ? AND id BETWEEN ? AND ? AND forward_rejected_at IS NOT NULL AND client_message_id IS NOT NULL
         RETURNING client_message_id`,
        Date.now(), sessionId, first, last,
      );
      for (const row of delivered) clearToolResults(db, sessionId, row.client_message_id);
    });
  }

  // A rejected keyed message whose session left human mode stays stored; its key is freed for a new turn.
  async function releaseForwardKey(id: number) {
    db.run("UPDATE chat_messages SET client_message_id = NULL WHERE id = ?", id);
  }

  // An AI turn already has a stored user message when it switches to human mode.
  async function bindForward(sessionId: string, id: number, clientId: string) {
    const { changes } = db.run(
      "UPDATE chat_messages SET client_message_id = ? WHERE session_id = ? AND id = ? AND role = 'user'",
      clientId, sessionId, id,
    );
    if (!changes) throw new Error("Missing customer message for handoff");
  }

  async function confirmForward(id: number) {
    db.run("UPDATE chat_messages SET forwarded_at = ?, forward_rejected_at = NULL WHERE id = ?", Date.now(), id);
  }

  function listHandoffMessages(sessionId: string) {
    return listMessages(sessionId, 100);
  }

  async function listMessages(sessionId: string, limit?: number) {
    return db.all<StoredMessage & { staff_note: string | null }>(
      `SELECT id, role, content, staff_note FROM (
         SELECT id, role, content, staff_note FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT ?
       ) ORDER BY id`,
      sessionId, limit ?? -1,
    ).map((row) => ({ ...row }));
  }

  // Returns the newest N stored messages in chronological order (for supplying context to the model),
  // excluding failed or aborted assistant rows (such as "(no text)").
  async function listRecentMessages(sessionId: string, limit: number) {
    return db.all<StoredMessage>(
      `SELECT id, role, content FROM (
         SELECT id, role, content FROM chat_messages
         WHERE session_id = ? AND (role <> 'assistant' OR status = 'complete')
         ORDER BY id DESC LIMIT ?
       ) ORDER BY id ASC`,
      sessionId, limit,
    ).map((row) => ({ ...row }));
  }

  // Returns up to the newest `limit` non-error messages (user, complete assistant, agent) in chronological order.
  async function listPublicMessages(sessionId: string, limit = 200) {
    return db.all<StoredMessage & { created_at: number }>(
      `SELECT id, role, content, created_at FROM (
         SELECT id, role, content, created_at FROM chat_messages
         WHERE session_id = ? AND (role <> 'assistant' OR status = 'complete')
         ORDER BY id DESC LIMIT ?
       ) ORDER BY id ASC`,
      sessionId, limit,
    ).map((row) => ({ ...row, created_at: new Date(row.created_at) }));
  }

  // Sets the conversation's language (a turn's language the site decided).
  async function setSessionLocale(sessionId: string, locale: string): Promise<void> {
    db.run("UPDATE chat_sessions SET locale = ? WHERE id = ?", locale, sessionId);
  }

  // Forgets the conversation's shared location (a site tool's clearPlace hint).
  async function clearSharedLocation(sessionId: string): Promise<void> {
    db.run("UPDATE chat_sessions SET shared_location = NULL WHERE id = ?", sessionId);
  }

  async function lastCompletedReply(sessionId: string): Promise<string | null> {
    const row = db.get<{ content: string | null }>(
      `SELECT CASE WHEN role = 'assistant' AND status = 'complete' THEN content END AS content
       FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT 1`,
      sessionId,
    );
    return row?.content ?? null;
  }

  async function agentMessagesAfter(sessionId: string, afterId: number) {
    return db.all<StoredMessage>(
      "SELECT id, role, content FROM chat_messages WHERE session_id = ? AND role = 'agent' AND id > ? ORDER BY id LIMIT ?",
      sessionId, afterId, AGENT_PAGE_SIZE,
    ).map((row) => ({ ...row }));
  }

  // The staff messages after afterId that open chat windows may show, oldest first: those whose delivery was sent
  // (or that have no delivery row), plus inFlight, the ones being delivered right now. The outbox delivers a
  // session's rows strictly in order, so a message is never returned while an earlier one is still pending.
  async function deliveredAgentMessagesAfter(sessionId: string, afterId: number, inFlight: readonly number[] = []) {
    return db.all<StoredMessage>(
      `SELECT m.id, m.role, m.content FROM chat_messages m
       WHERE m.session_id = ? AND m.role = 'agent' AND m.id > ?
         AND (m.id IN (SELECT value FROM json_each(?))
           OR NOT EXISTS (SELECT 1 FROM chat_deliveries d WHERE d.message_id = m.id AND d.status <> 'sent'))
       ORDER BY m.id LIMIT ?`,
      sessionId, afterId, JSON.stringify([...inFlight]), AGENT_PAGE_SIZE,
    ).map((row) => ({ ...row }));
  }

  // Expire messages even in long-running chats. A ticket can outlive its chat.
  async function purge(retentionDays: number, channelPurges: readonly ChannelPurge[] = []) {
    const horizon = Date.now() - retentionDays * DAY_MS;
    db.run("UPDATE chat_sessions SET shared_location = NULL WHERE CAST(shared_location ->> 'timestamp' AS REAL) < ?", horizon);
    for (const channelPurge of channelPurges) await channelPurge(db, retentionDays);
    db.run("DELETE FROM chat_messages WHERE created_at < ?", horizon);
    db.run("DELETE FROM chat_site_events WHERE created_at < ?", horizon);
    purgeExpiredToolResults(db);
    db.run(
      `DELETE FROM chat_sessions WHERE last_message_at < ?
         AND NOT EXISTS (SELECT 1 FROM chat_messages WHERE session_id = chat_sessions.id)`,
      horizon,
    );
  }

  // Conversations for an admin list, newest activity first: by locale, mode, and a keyword in any message (q).
  async function listConversations(filter: { locale?: string; mode?: Mode; q?: string; limit: number; offset: number }) {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.locale) {
      where.push("s.locale = ?");
      params.push(filter.locale);
    }
    if (filter.mode) {
      where.push("s.mode = ?");
      params.push(filter.mode);
    }
    if (filter.q) {
      where.push("EXISTS (SELECT 1 FROM chat_messages k WHERE k.session_id = s.id AND k.content LIKE ? ESCAPE '\\')");
      params.push(`%${filter.q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = db.get<{ n: number }>(`SELECT count(*) AS n FROM chat_sessions s ${clause}`, ...params)!.n;
    const items = db.all<{
      id: string; channel: string; locale: string; mode: Mode; created_at: number; last_message_at: number; message_count: number;
      first_user_message: string | null; prompt_tokens: number; completion_tokens: number;
    }>(
      `SELECT s.id, s.channel, s.locale, s.mode, s.created_at, s.last_message_at,
         (SELECT count(*) FROM chat_messages m WHERE m.session_id = s.id) AS message_count,
         (SELECT u.content FROM chat_messages u WHERE u.session_id = s.id AND u.role = 'user' ORDER BY u.id LIMIT 1) AS first_user_message,
         (SELECT coalesce(sum(t.prompt_tokens), 0) FROM chat_messages t WHERE t.session_id = s.id) AS prompt_tokens,
         (SELECT coalesce(sum(t.completion_tokens), 0) FROM chat_messages t WHERE t.session_id = s.id) AS completion_tokens
       FROM chat_sessions s ${clause}
       ORDER BY s.last_message_at DESC, s.id LIMIT ? OFFSET ?`,
      ...params, filter.limit, filter.offset,
    ).map((row) => ({
      id: row.id, channel: row.channel, locale: row.locale, mode: row.mode,
      createdAt: new Date(row.created_at).toISOString(), lastMessageAt: new Date(row.last_message_at).toISOString(),
      messageCount: row.message_count, firstUserMessage: row.first_user_message,
      tokens: { prompt: row.prompt_tokens, completion: row.completion_tokens },
    }));
    return { total, items };
  }

  // One conversation for an admin page: the session, all its messages and the tokens the model used.
  async function conversationRecord(id: string) {
    const session = db.get<{
      id: string; channel: string; locale: string; mode: Mode; created_at: number; last_message_at: number;
      handoff_thread: string | null; customer_contact: string | null; ip: string | null;
    }>(
      "SELECT id, channel, locale, mode, created_at, last_message_at, handoff_thread, customer_contact, ip FROM chat_sessions WHERE id = ?",
      id,
    );
    if (!session) return undefined;
    const messages = db.all<{
      id: number; role: StoredMessage["role"]; content: string; status: string | null; model: string | null;
      prompt_tokens: number | null; completion_tokens: number | null; staff_note: string | null; created_at: number;
    }>(
      `SELECT id, role, content, status, model, prompt_tokens, completion_tokens, staff_note, created_at
       FROM chat_messages WHERE session_id = ? ORDER BY id`,
      session.id,
    );
    return {
      id: session.id, channel: session.channel, locale: session.locale, mode: session.mode,
      createdAt: new Date(session.created_at).toISOString(), lastMessageAt: new Date(session.last_message_at).toISOString(),
      handoffThread: session.handoff_thread, customerContact: session.customer_contact,
      // the visitor's address when the conversation started, and the models that answered, in order of first use
      ip: session.ip,
      models: [...new Set(messages.flatMap((m) => (m.model ? [m.model] : [])))],
      messages: messages.map((m) => ({
        id: m.id, role: m.role, content: m.content, status: m.status, model: m.model,
        promptTokens: m.prompt_tokens, completionTokens: m.completion_tokens, staffNote: m.staff_note,
        createdAt: new Date(m.created_at).toISOString(),
      })),
      tokens: {
        prompt: messages.reduce((sum, m) => sum + (m.prompt_tokens ?? 0), 0),
        completion: messages.reduce((sum, m) => sum + (m.completion_tokens ?? 0), 0),
      },
    };
  }

  return { listConversations, conversationRecord, ensureSession, sessionIdByThread, getSession, invalidateDraft, setMode, closeHumanSession, addAgentReply, addAssistantMessageIfAi, hasSessionMovedPast, setPendingHandoff, clearExpiredPendingHandoff, claimPendingHandoff, setCustomerContact, setThread, addMessage, priorForward, rejectForward, beginForwardRetry, confirmSummary, releaseForwardKey, bindForward, confirmForward, listHandoffMessages, listMessages, listRecentMessages, listPublicMessages, lastCompletedReply, clearSharedLocation, setSessionLocale, agentMessagesAfter, deliveredAgentMessagesAfter, purge };
}
