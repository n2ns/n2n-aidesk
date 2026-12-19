import { randomUUID } from "node:crypto";
import { sessionFromRow, type SessionRow } from "@n2ns/chat-core/internal";
import type { Channel, Mode, Session } from "@n2ns/chat-core/store";
import type { ChatDatabase, ChatEventSink } from "@n2ns/chat-core/types";

export type TelegramSession = Session & { telegram_chat_id: number | null };

// human_since (milliseconds) binds an update to the handoff it was read under.
export type ThreadSession = {
  id: string;
  channel?: Channel;
  mode: Mode;
  human_since: number | null;
  telegram_chat_id?: number | null;
};

const SESSION_WITH_TELEGRAM = "s.id, s.channel, s.locale, s.mode, s.handoff_thread, tc.telegram_chat_id AS telegram_chat_id, s.shared_location, s.pending_action ->> 'version' AS draft_version, s.customer_contact, s.pending_handoff, s.last_message_at";

type RawTelegramSession = SessionRow & { telegram_chat_id: number | null };

function parseTelegramSession(row: RawTelegramSession | undefined): TelegramSession | undefined {
  if (!row) return undefined;
  return { ...sessionFromRow(row), telegram_chat_id: row.telegram_chat_id };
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


export type TelegramStore = ReturnType<typeof createTelegramStore>;

// The Telegram tables of one Chat, bound to its database. Each function is one short transaction.
export function createTelegramStore(db: ChatDatabase, hooks: { bumpSessionEpoch(sessionId: string): number; emit: ChatEventSink }) {
  const { bumpSessionEpoch } = hooks;

  const selectByChat = (telegramChatId: number) => db.get<RawTelegramSession>(
    `SELECT ${SESSION_WITH_TELEGRAM} FROM chat_sessions s JOIN chat_telegram_customers tc ON tc.session_id = s.id WHERE tc.telegram_chat_id = ?`,
    telegramChatId,
  );

  // Creates or reuses the customer's Telegram private chat session.
  async function ensureTelegramSession(telegramChatId: number, locale: string): Promise<TelegramSession> {
    const result = db.transaction(() => {
      const existing = selectByChat(telegramChatId);
      if (existing) {
        db.run("UPDATE chat_sessions SET locale = ? WHERE id = ?", locale, existing.id);
        return { session: parseTelegramSession(selectByChat(telegramChatId))!, created: false };
      }
      const id = randomUUID();
      const now = Date.now();
      db.run(
        "INSERT INTO chat_sessions (id, channel, locale, created_at, last_message_at) VALUES (?, 'telegram', ?, ?, ?)",
        id, locale, now, now,
      );
      db.run("INSERT INTO chat_telegram_customers (session_id, telegram_chat_id) VALUES (?, ?)", id, telegramChatId);
      return { session: parseTelegramSession(selectByChat(telegramChatId))!, created: true };
    });
    if (result.created) hooks.emit({ type: "session_created", sessionId: result.session.id, channel: "telegram", locale });
    return result.session;
  }

  async function getSessionByTelegramChat(telegramChatId: number): Promise<TelegramSession | undefined> {
    return parseTelegramSession(selectByChat(telegramChatId));
  }

  type RawCustomerTelegramUpdate = {
    telegram_update_id: number;
    session_id: string;
    status: CustomerTelegramUpdateStatus;
    kind: CustomerTelegramUpdateKind | null;
    reply: string | null;
    sent_parts: number | null;
    user_message_id: number | null;
  };

  function parseCustomerTelegramUpdate(row: RawCustomerTelegramUpdate | undefined): CustomerTelegramUpdate | undefined {
    if (!row) return undefined;
    return {
      telegram_update_id: row.telegram_update_id,
      session_id: row.session_id,
      status: row.status,
      kind: row.kind ?? null,
      reply: row.reply,
      sent_parts: row.sent_parts ?? 0,
      user_message_id: row.user_message_id ?? null,
    };
  }

  const UPDATE_COLUMNS = "telegram_update_id, session_id, status, kind, reply, sent_parts, user_message_id";

  async function getCustomerTelegramUpdate(updateId: number): Promise<CustomerTelegramUpdate | undefined> {
    return parseCustomerTelegramUpdate(db.get<RawCustomerTelegramUpdate>(
      `SELECT ${UPDATE_COLUMNS} FROM chat_telegram_customer_updates WHERE telegram_update_id = ?`, updateId,
    ));
  }

  // Records an inbound customer Telegram update_id as "processing" on first sight, or returns the existing state on retry.
  async function claimCustomerTelegramUpdate(sessionId: string, updateId: number): Promise<CustomerTelegramUpdate> {
    const row = db.transaction(() => {
      db.run(
        `INSERT INTO chat_telegram_customer_updates (telegram_update_id, session_id, status) VALUES (?, ?, 'processing')
         ON CONFLICT (telegram_update_id) DO NOTHING`,
        updateId, sessionId,
      );
      return db.get<RawCustomerTelegramUpdate>(
        `SELECT ${UPDATE_COLUMNS} FROM chat_telegram_customer_updates WHERE telegram_update_id = ?`, updateId,
      );
    });
    if (!row) throw new Error(`Customer Telegram update ${updateId} not found after insert conflict`);
    return parseCustomerTelegramUpdate(row)!;
  }

  async function setCustomerTelegramUpdateKind(updateId: number, kind: CustomerTelegramUpdateKind) {
    db.run("UPDATE chat_telegram_customer_updates SET kind = ? WHERE telegram_update_id = ? AND kind IS NULL", kind, updateId);
  }

  async function markCustomerTelegramHandoffDone(updateId: number) {
    db.run(
      "UPDATE chat_telegram_customer_updates SET kind = 'handoff_done', sent_parts = 0 WHERE telegram_update_id = ? AND kind = 'handoff'",
      updateId,
    );
  }

  async function saveCustomerTelegramReply(updateId: number, reply: string, userMessageId?: number | null) {
    db.run(
      `UPDATE chat_telegram_customer_updates SET reply = ?, user_message_id = COALESCE(user_message_id, ?)
       WHERE telegram_update_id = ? AND status = 'processing'`,
      reply, userMessageId ?? null, updateId,
    );
  }

  // Inserts a customer's user message, updates chat_sessions.last_message_id monotonically and binds user_message_id
  // on chat_telegram_customer_updates in one transaction. If user_message_id is already bound for this update_id,
  // returns the existing id without inserting a duplicate.
  async function addCustomerTelegramUserMessage(
    sessionId: string,
    updateId: number,
    content: string,
  ): Promise<number> {
    const id = db.transaction(() => {
      const target = db.get<{ user_message_id: number | null }>(
        "SELECT user_message_id FROM chat_telegram_customer_updates WHERE telegram_update_id = ?", updateId,
      );
      if (!target) return undefined;
      if (target.user_message_id !== null) return target.user_message_id;
      const now = Date.now();
      const messageId = db.run(
        "INSERT INTO chat_messages (session_id, role, content, created_at) VALUES (?, 'user', ?, ?)", sessionId, content, now,
      ).lastInsertRowid;
      db.run("UPDATE chat_telegram_customer_updates SET user_message_id = ? WHERE telegram_update_id = ?", messageId, updateId);
      db.run(
        "UPDATE chat_sessions SET last_message_at = ?, last_message_id = max(COALESCE(last_message_id, 0), ?) WHERE id = ?",
        now, messageId, sessionId,
      );
      return messageId;
    });
    if (id === undefined) {
      throw new Error(`Customer Telegram update ${updateId} not found when storing user message`);
    }
    return id;
  }

  async function recordCustomerTelegramSentParts(updateId: number, sentParts: number) {
    db.run(
      "UPDATE chat_telegram_customer_updates SET sent_parts = max(sent_parts, ?) WHERE telegram_update_id = ? AND status = 'processing'",
      sentParts, updateId,
    );
  }

  async function completeCustomerTelegramUpdate(updateId: number) {
    db.run("UPDATE chat_telegram_customer_updates SET status = 'done' WHERE telegram_update_id = ?", updateId);
  }

  async function failCustomerTelegramUpdate(updateId: number) {
    db.run("UPDATE chat_telegram_customer_updates SET status = 'failed' WHERE telegram_update_id = ?", updateId);
  }

  async function sessionByThread(thread: string): Promise<ThreadSession | undefined> {
    const row = db.get<ThreadSession & { telegram_chat_id: number | null }>(
      `SELECT s.id, s.channel, s.mode, s.human_since, tc.telegram_chat_id
       FROM chat_sessions s
       LEFT JOIN chat_telegram_customers tc ON tc.session_id = s.id
       WHERE s.handoff_thread = ?`,
      thread,
    );
    return row && { ...row };
  }

  // Ends the handoff the session has now (read under the session's serialized work): records the command only when it
  // closed something, so an update that closed nothing is not taken for a close and a redelivery never closes a later
  // handoff.
  async function closeFromTelegram(session: ThreadSession, updateId: number) {
    const closed = db.transaction(() => {
      if (db.get("SELECT 1 FROM chat_telegram_closes WHERE telegram_update_id = ?", updateId)) return false;
      const { changes } = db.run(
        `UPDATE chat_sessions SET mode = 'ai', shared_location = NULL, pending_action = NULL, pending_handoff = NULL,
           human_since = NULL, away_notice = NULL
         WHERE id = ? AND mode = 'human' AND human_since IS ?`,
        session.id, session.human_since,
      );
      if (!changes) return false;
      db.run("INSERT INTO chat_telegram_closes (session_id, telegram_update_id) VALUES (?, ?)", session.id, updateId);
      return true;
    });
    if (closed) {
      bumpSessionEpoch(session.id);
      hooks.emit({ type: "handoff_closed", sessionId: session.id });
    }
    return closed;
  }

  // True when a staff update was already handled (recorded, or rejected by an earlier version).
  async function agentUpdateSeen(updateId: number) {
    return db.get(
      `SELECT 1 FROM chat_telegram_agent_updates WHERE telegram_update_id = ?1
       UNION ALL SELECT 1 FROM chat_telegram_rejections WHERE telegram_update_id = ?1 LIMIT 1`,
      updateId,
    ) !== undefined;
  }

  // Remembers which stored staff reply a support-group update became.
  async function recordAgentUpdate(updateId: number, messageId: number, reopened: boolean) {
    db.run(
      `INSERT INTO chat_telegram_agent_updates (telegram_update_id, message_id, reopened) VALUES (?, ?, ?)
       ON CONFLICT (telegram_update_id) DO NOTHING`,
      updateId, messageId, reopened,
    );
  }

  // Stores a webhook update before it is handled; an update already stored keeps its row.
  async function storeInbound(updateId: number, payload: unknown) {
    const now = Date.now();
    db.run(
      `INSERT INTO chat_telegram_inbound (telegram_update_id, payload, next_attempt_at, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (telegram_update_id) DO NOTHING`,
      updateId, JSON.stringify(payload), now, now,
    );
  }

  // Takes a pending update for handling unless it is being handled now (lease of lockMinutes).
  // due: only when its retry is due (the sweeper); otherwise at once (a webhook delivery of the same update).
  async function claimInbound(updateId: number, lockMinutes: number, due: boolean) {
    const now = Date.now();
    const row = db.get<{ payload: string; attempts: number; age_ms: number }>(
      `UPDATE chat_telegram_inbound
       SET attempts = attempts + 1, locked_until = ?1
       WHERE telegram_update_id = ?2 AND status = 'pending'
         AND (locked_until IS NULL OR locked_until < ?3)
         AND (NOT ?4 OR next_attempt_at <= ?3)
       RETURNING payload, attempts, ?3 - created_at AS age_ms`,
      now + lockMinutes * 60_000, updateId, now, due,
    );
    return row && { payload: JSON.parse(row.payload) as unknown, attempts: row.attempts, age_ms: row.age_ms };
  }

  // The pending updates whose retry is due, oldest first (each is then claimed with claimInbound).
  async function dueInbound(limit: number) {
    const now = Date.now();
    return db.all<{ telegram_update_id: number }>(
      `SELECT telegram_update_id FROM chat_telegram_inbound
       WHERE status = 'pending' AND next_attempt_at <= ?1 AND (locked_until IS NULL OR locked_until < ?1)
       ORDER BY next_attempt_at, telegram_update_id LIMIT ?2`,
      now, limit,
    ).map((r) => r.telegram_update_id);
  }

  async function finishInbound(updateId: number, attempts?: number) {
    if (attempts !== undefined) {
      db.run(
        `UPDATE chat_telegram_inbound SET status = 'done', locked_until = NULL, last_error = NULL
         WHERE telegram_update_id = ? AND status = 'pending' AND attempts = ?`,
        updateId, attempts,
      );
      return;
    }
    db.run("UPDATE chat_telegram_inbound SET status = 'done', locked_until = NULL, last_error = NULL WHERE telegram_update_id = ?", updateId);
  }

  async function retryInbound(updateId: number, delaySeconds: number, error: string, attempts?: number) {
    const next = Date.now() + delaySeconds * 1000;
    if (attempts !== undefined) {
      db.run(
        `UPDATE chat_telegram_inbound SET next_attempt_at = ?, locked_until = NULL, last_error = ?
         WHERE telegram_update_id = ? AND status = 'pending' AND attempts = ?`,
        next, error, updateId, attempts,
      );
      return;
    }
    db.run(
      `UPDATE chat_telegram_inbound SET next_attempt_at = ?, locked_until = NULL, last_error = ?
       WHERE telegram_update_id = ? AND status = 'pending'`,
      next, error, updateId,
    );
  }

  async function failInbound(updateId: number, error: string, attempts?: number) {
    const { changes } = attempts !== undefined
      ? db.run(
        `UPDATE chat_telegram_inbound SET status = 'failed', locked_until = NULL, last_error = ?
         WHERE telegram_update_id = ? AND status = 'pending' AND attempts = ?`,
        error, updateId, attempts,
      )
      : db.run(
        "UPDATE chat_telegram_inbound SET status = 'failed', locked_until = NULL, last_error = ? WHERE telegram_update_id = ? AND status = 'pending'",
        error, updateId,
      );
    return changes === 1;
  }

  return {
    ensureTelegramSession, getSessionByTelegramChat, getCustomerTelegramUpdate, claimCustomerTelegramUpdate,
    setCustomerTelegramUpdateKind, markCustomerTelegramHandoffDone, saveCustomerTelegramReply, addCustomerTelegramUserMessage,
    recordCustomerTelegramSentParts, completeCustomerTelegramUpdate, failCustomerTelegramUpdate, sessionByThread, closeFromTelegram,
    agentUpdateSeen, recordAgentUpdate, storeInbound, claimInbound, dueInbound, finishInbound, retryInbound, failInbound,
  };
}
