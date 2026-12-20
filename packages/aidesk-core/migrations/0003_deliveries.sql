-- The delivery outbox: every staff reply (and any other message the core sends to a customer outside the request
-- that produced it) is a row here, written in the same transaction as the message. The outbox takes due rows, only
-- the oldest pending row of each session.
CREATE TABLE chat_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT COLLATE NOCASE NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CONSTRAINT chat_deliveries_status_check CHECK (status IN ('pending', 'sent', 'failed')),
  sent_parts INTEGER NOT NULL DEFAULT 0 CONSTRAINT chat_deliveries_sent_parts_check CHECK (sent_parts >= 0),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  last_error TEXT,
  created_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
);

CREATE INDEX chat_deliveries_pending_idx ON chat_deliveries (session_id, id) WHERE status = 'pending';
CREATE INDEX chat_deliveries_due_idx ON chat_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX chat_deliveries_message_idx ON chat_deliveries (message_id);
