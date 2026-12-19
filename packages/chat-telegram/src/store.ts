import { randomUUID } from "node:crypto";
import type { Channel, Mode, Session } from "@n2ns/chat-core/store";
import type { ChatDb, ChatEventSink } from "@n2ns/chat-core/types";

export type TelegramSession = Session & { telegram_chat_id: number | null };

// Preserve PostgreSQL's timestamp precision when binding an update to a handoff.
export type ThreadSession = {
  id: string;
  channel?: Channel;
  mode: Mode;
  human_since: string | null;
  telegram_chat_id?: number | null;
};

const SESSION_WITH_TELEGRAM = "s.id, s.channel, s.locale, s.mode, s.handoff_thread, tc.telegram_chat_id::bigint AS telegram_chat_id, s.shared_location, s.pending_action->>'version' AS draft_version, s.customer_contact, s.pending_handoff, s.last_message_at";

type RawTelegramSession = Omit<TelegramSession, "telegram_chat_id"> & { telegram_chat_id?: string | number | null };

function parseTelegramSession(row: RawTelegramSession | undefined): TelegramSession | undefined {
  if (!row) return undefined;
  return {
    ...row,
    telegram_chat_id: row.telegram_chat_id === null || row.telegram_chat_id === undefined ? null : Number(row.telegram_chat_id),
  };
}

export type CustomerTelegramUpdateStatus = "processing" | "done" | "failed";
export type CustomerTelegramUpdateKind = "ai" | "forward" | "handoff" | "handoff_done";

export type CustomerTelegramUpdate = {
  telegram_update_id: number;
  session_id: string;
  status: CustomerTelegramUpdateStatus;
  kind: CustomerTelegramUpdateKind | null;
  reply: string | null;
  sent_parts: number;
  user_message_id: number | null;
};

export type PendingAgentTelegramUpdate = {
  id: number;
  content: string;
  reopened: boolean;
  sentParts: number;
  failureNotified: boolean;
};

export type TelegramStore = ReturnType<typeof createTelegramStore>;

// The Telegram tables of one Chat, bound to its database.
export function createTelegramStore(db: Pick<ChatDb, "query">, hooks: { bumpSessionEpoch(sessionId: string): number; emit: ChatEventSink }) {
  const { bumpSessionEpoch } = hooks;

  // Creates or reuses the customer's Telegram private chat session.
  // On concurrent first messages for the same telegram_chat_id, the unique constraint rolls back the duplicate insert.
  async function ensureTelegramSession(telegramChatId: number, locale: string): Promise<TelegramSession> {
    const updateExisting = () => db.query<RawTelegramSession>(
      `UPDATE chat_sessions s
       SET locale = $2
       FROM chat_telegram_customers tc
       WHERE tc.session_id = s.id AND tc.telegram_chat_id = $1
       RETURNING ${SESSION_WITH_TELEGRAM}`,
      [telegramChatId, locale],
    );
    const existing = await updateExisting();
    if (existing.rows[0]) return parseTelegramSession(existing.rows[0])!;
    try {
      const { rows } = await db.query<RawTelegramSession>(
        `WITH s AS (
           INSERT INTO chat_sessions (id, channel, locale) VALUES ($1, 'telegram', $2)
           RETURNING id, channel, locale, mode, handoff_thread, shared_location, pending_action->>'version' AS draft_version, customer_contact, pending_handoff, last_message_at
         ), tc AS (
           INSERT INTO chat_telegram_customers (session_id, telegram_chat_id)
           SELECT id, $3 FROM s
           RETURNING telegram_chat_id
         )
         SELECT s.*, tc.telegram_chat_id::bigint AS telegram_chat_id FROM s, tc`,
        [randomUUID(), locale, telegramChatId],
      );
      const created = parseTelegramSession(rows[0])!;
      hooks.emit({ type: "session_created", sessionId: created.id, channel: "telegram", locale });
      return created;
    } catch (err) {
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr.code === "23505" && pgErr.constraint === "chat_telegram_customers_telegram_chat_id_key") {
        const winner = await updateExisting();
        if (winner.rows[0]) return parseTelegramSession(winner.rows[0])!;
      }
      throw err;
    }
  }

  async function getSessionByTelegramChat(telegramChatId: number): Promise<TelegramSession | undefined> {
    const { rows } = await db.query<RawTelegramSession>(
      `SELECT ${SESSION_WITH_TELEGRAM} FROM chat_sessions s JOIN chat_telegram_customers tc ON tc.session_id = s.id WHERE tc.telegram_chat_id = $1`,
      [telegramChatId],
    );
    return parseTelegramSession(rows[0]);
  }


  type RawCustomerTelegramUpdate = {
    telegram_update_id: string | number;
    session_id: string;
    status: CustomerTelegramUpdateStatus;
    kind: CustomerTelegramUpdateKind | null;
    reply: string | null;
    sent_parts?: string | number | null;
    user_message_id: string | number | null;
  };

  function parseCustomerTelegramUpdate(row: RawCustomerTelegramUpdate | undefined): CustomerTelegramUpdate | undefined {
    if (!row) return undefined;
    return {
      telegram_update_id: Number(row.telegram_update_id),
      session_id: row.session_id,
      status: row.status,
      kind: row.kind ?? null,
      reply: row.reply,
      sent_parts: row.sent_parts === null || row.sent_parts === undefined ? 0 : Number(row.sent_parts),
      user_message_id: row.user_message_id === null || row.user_message_id === undefined ? null : Number(row.user_message_id),
    };
  }

  async function getCustomerTelegramUpdate(updateId: number): Promise<CustomerTelegramUpdate | undefined> {
    const { rows } = await db.query<RawCustomerTelegramUpdate>(
      `SELECT telegram_update_id, session_id, status, kind, reply, sent_parts, user_message_id
       FROM chat_telegram_customer_updates
       WHERE telegram_update_id = $1`,
      [updateId],
    );
    return parseCustomerTelegramUpdate(rows[0]);
  }

  // Records an inbound customer Telegram update_id as "processing" on first sight, or returns the existing state on retry.
  async function claimCustomerTelegramUpdate(sessionId: string, updateId: number): Promise<CustomerTelegramUpdate> {
    const { rows } = await db.query<RawCustomerTelegramUpdate>(
      `INSERT INTO chat_telegram_customer_updates (telegram_update_id, session_id, status)
       VALUES ($1, $2, 'processing')
       ON CONFLICT (telegram_update_id) DO NOTHING
       RETURNING telegram_update_id, session_id, status, kind, reply, sent_parts, user_message_id`,
      [updateId, sessionId],
    );
    if (rows[0]) return parseCustomerTelegramUpdate(rows[0])!;
    const existing = await getCustomerTelegramUpdate(updateId);
    if (!existing) throw new Error(`Customer Telegram update ${updateId} not found after insert conflict`);
    return existing;
  }

  async function setCustomerTelegramUpdateKind(updateId: number, kind: CustomerTelegramUpdateKind) {
    await db.query(
      `UPDATE chat_telegram_customer_updates
       SET kind = $2
       WHERE telegram_update_id = $1 AND kind IS NULL`,
      [updateId, kind],
    );
  }

  async function markCustomerTelegramHandoffDone(updateId: number) {
    await db.query(
      `UPDATE chat_telegram_customer_updates
       SET kind = 'handoff_done',
           sent_parts = 0
       WHERE telegram_update_id = $1 AND kind = 'handoff'`,
      [updateId],
    );
  }

  async function saveCustomerTelegramReply(updateId: number, reply: string, userMessageId?: number | null) {
    await db.query(
      `UPDATE chat_telegram_customer_updates
       SET reply = $2,
           user_message_id = COALESCE(user_message_id, $3)
       WHERE telegram_update_id = $1 AND status = 'processing'`,
      [updateId, reply, userMessageId ?? null],
    );
  }

  // Atomically inserts a customer's user message, updates chat_sessions.last_message_id monotonically,
  // and binds user_message_id on chat_telegram_customer_updates in one statement.
  // If user_message_id is already bound for this update_id, returns the existing id without inserting a duplicate.
  async function addCustomerTelegramUserMessage(
    sessionId: string,
    updateId: number,
    content: string,
  ): Promise<number> {
    const { rows } = await db.query<{ id: string | number | null }>(
      `WITH target AS (
         SELECT telegram_update_id, user_message_id
         FROM chat_telegram_customer_updates
         WHERE telegram_update_id = $4
         FOR UPDATE
       ), m AS (
         INSERT INTO chat_messages (session_id, role, content)
         SELECT $1, $2, $3
         FROM target
         WHERE user_message_id IS NULL
         RETURNING id
       ), u AS (
         UPDATE chat_telegram_customer_updates
         SET user_message_id = (SELECT id FROM m)
         WHERE telegram_update_id = $4 AND EXISTS (SELECT 1 FROM m)
       ), s AS (
         UPDATE chat_sessions
         SET last_message_at = now(),
             last_message_id = GREATEST(COALESCE(last_message_id, 0), (SELECT id FROM m))
         WHERE id = $1 AND EXISTS (SELECT 1 FROM m)
       )
       SELECT COALESCE((SELECT id FROM m), (SELECT user_message_id FROM target))::bigint AS id`,
      [sessionId, "user", content, updateId],
    );
    const id = rows[0]?.id;
    if (id === null || id === undefined) {
      throw new Error(`Customer Telegram update ${updateId} not found when storing user message`);
    }
    return Number(id);
  }

  async function recordCustomerTelegramSentParts(updateId: number, sentParts: number) {
    await db.query(
      `UPDATE chat_telegram_customer_updates
       SET sent_parts = GREATEST(sent_parts, $2)
       WHERE telegram_update_id = $1 AND status = 'processing'`,
      [updateId, sentParts],
    );
  }

  async function completeCustomerTelegramUpdate(updateId: number) {
    await db.query(
      `UPDATE chat_telegram_customer_updates
       SET status = 'done'
       WHERE telegram_update_id = $1`,
      [updateId],
    );
  }

  async function failCustomerTelegramUpdate(updateId: number) {
    await db.query(
      `UPDATE chat_telegram_customer_updates
       SET status = 'failed'
       WHERE telegram_update_id = $1`,
      [updateId],
    );
  }

  async function sessionByThread(thread: string) {
    const { rows } = await db.query<Omit<ThreadSession, "telegram_chat_id"> & { telegram_chat_id?: string | number | null }>(
      `SELECT s.id, s.channel, s.mode, s.human_since::text, tc.telegram_chat_id::bigint AS telegram_chat_id
       FROM chat_sessions s
       LEFT JOIN chat_telegram_customers tc ON tc.session_id = s.id
       WHERE s.handoff_thread = $1`,
      [thread],
    );
    const row = rows[0];
    if (!row) return undefined;
    return {
      ...row,
      telegram_chat_id: row.telegram_chat_id === null || row.telegram_chat_id === undefined ? null : Number(row.telegram_chat_id),
    } as ThreadSession;
  }

  // Consume the command even while AI is active so a retry cannot close a later handoff.
  async function closeFromTelegram(session: ThreadSession, updateId: number) {
    const { rowCount } = await db.query(
      `WITH received AS (
         INSERT INTO chat_telegram_closes (session_id, telegram_update_id) VALUES ($1, $2)
         ON CONFLICT (telegram_update_id) DO NOTHING RETURNING session_id
       )
       UPDATE chat_sessions SET mode='ai', shared_location=NULL, pending_action=NULL, pending_handoff=NULL,
         human_since=NULL, away_notice=NULL
       WHERE id=(SELECT session_id FROM received) AND mode='human' AND mode=$3
         AND human_since IS NOT DISTINCT FROM $4::timestamptz`,
      [session.id, updateId, session.mode, session.human_since],
    );
    const closed = rowCount === 1;
    if (closed) {
      bumpSessionEpoch(session.id);
      hooks.emit({ type: "handoff_closed", sessionId: session.id });
    }
    return closed;
  }

  // Lock the session row before inserting so a staff reply after an idle handback or /close
  // atomically reopens the session to human mode. Retries of an already recorded (or legacy
  // rejected) update_id do not insert a duplicate chat_messages row or reopen again; callers
  // check getPendingAgentTelegramUpdate() to recover an unfinished outbound delivery.
  async function addAgentMessage(session: ThreadSession, content: string, updateId: number) {
    try {
      const { rows } = await db.query<{ id: string | number | null; reopened: boolean }>(
        `WITH target AS (
           SELECT id, mode FROM chat_sessions WHERE id=$1 FOR UPDATE
         ), eligible AS (
           SELECT id, mode FROM target
           WHERE NOT EXISTS (SELECT 1 FROM chat_telegram_rejections WHERE telegram_update_id=$3)
             AND NOT EXISTS (SELECT 1 FROM chat_telegram_agent_updates WHERE telegram_update_id=$3)
         ), m AS (
           INSERT INTO chat_messages (session_id, role, content)
           SELECT id, 'agent', $2 FROM eligible
           RETURNING id
         ), u AS (
           INSERT INTO chat_telegram_agent_updates (telegram_update_id, message_id, reopened)
           SELECT $3, id, ((SELECT mode FROM target) = 'ai') FROM m
           RETURNING message_id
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
           WHERE id = $1 AND EXISTS (SELECT 1 FROM u)
         )
         SELECT (SELECT id::bigint FROM m) AS id,
                (EXISTS (SELECT 1 FROM u) AND (SELECT mode FROM target) = 'ai') AS reopened`,
        [session.id, content, updateId],
      );
      const row = rows[0];
      if (row?.id == null) return null;
      if (row.reopened) bumpSessionEpoch(session.id);
      return { id: Number(row.id), reopened: row.reopened };
    } catch (err) {
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr.code === "23505" && pgErr.constraint === "chat_telegram_agent_updates_pkey") return null;
      throw err;
    }
  }


  async function getPendingAgentTelegramUpdate(
    sessionId: string,
    updateId: number,
  ): Promise<PendingAgentTelegramUpdate | null> {
    const { rows } = await db.query<{
      id: string | number;
      content: string;
      reopened: boolean;
      sent_parts: string | number;
      failure_notified: boolean;
    }>(
      `SELECT u.message_id::bigint AS id, m.content, u.reopened, u.sent_parts, u.failure_notified
       FROM chat_telegram_agent_updates u
       JOIN chat_messages m ON m.id = u.message_id
       WHERE u.telegram_update_id = $1
         AND m.session_id = $2
         AND u.delivery_status = 'pending'`,
      [updateId, sessionId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: Number(row.id),
      content: row.content,
      reopened: row.reopened,
      sentParts: Number(row.sent_parts),
      failureNotified: row.failure_notified,
    };
  }

  async function recordAgentTelegramSentParts(updateId: number, sentParts: number) {
    await db.query(
      `UPDATE chat_telegram_agent_updates
       SET sent_parts = GREATEST(sent_parts, $2)
       WHERE telegram_update_id = $1 AND delivery_status = 'pending'`,
      [updateId, sentParts],
    );
  }

  async function claimAgentTelegramFailureNotice(updateId: number): Promise<boolean> {
    const { rowCount } = await db.query(
      `UPDATE chat_telegram_agent_updates
       SET failure_notified = true
       WHERE telegram_update_id = $1 AND failure_notified = false`,
      [updateId],
    );
    return rowCount === 1;
  }

  async function resetAgentTelegramFailureNotice(updateId: number) {
    await db.query(
      `UPDATE chat_telegram_agent_updates
       SET failure_notified = false
       WHERE telegram_update_id = $1`,
      [updateId],
    );
  }

  async function completeAgentTelegramUpdate(updateId: number) {
    await db.query(
      `UPDATE chat_telegram_agent_updates
       SET delivery_status = 'sent'
       WHERE telegram_update_id = $1`,
      [updateId],
    );
  }

  async function failAgentTelegramUpdate(updateId: number) {
    await db.query(
      `UPDATE chat_telegram_agent_updates
       SET delivery_status = 'failed'
       WHERE telegram_update_id = $1`,
      [updateId],
    );
  }

  async function purgeTelegramUpdates(retentionDays: number) {
    await db.query("DELETE FROM chat_telegram_customer_updates WHERE created_at < now() - make_interval(days => $1)", [retentionDays]);
  }

  return { ensureTelegramSession, getSessionByTelegramChat, getCustomerTelegramUpdate, claimCustomerTelegramUpdate, setCustomerTelegramUpdateKind, markCustomerTelegramHandoffDone, saveCustomerTelegramReply, addCustomerTelegramUserMessage, recordCustomerTelegramSentParts, completeCustomerTelegramUpdate, failCustomerTelegramUpdate, sessionByThread, closeFromTelegram, addAgentMessage, getPendingAgentTelegramUpdate, recordAgentTelegramSentParts, claimAgentTelegramFailureNotice, resetAgentTelegramFailureNotice, completeAgentTelegramUpdate, failAgentTelegramUpdate, purgeTelegramUpdates };
}
