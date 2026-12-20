-- Tables of @n2ns/aidesk-telegram (SQLite). The numbering continues after @n2ns/aidesk-core's migrations.

CREATE TABLE chat_telegram_customers (
  session_id TEXT COLLATE NOCASE PRIMARY KEY REFERENCES chat_sessions (id) ON DELETE CASCADE,
  telegram_chat_id INTEGER NOT NULL CONSTRAINT chat_telegram_customers_telegram_chat_id_key UNIQUE
);

-- What makes a redelivered staff update a no-op.
CREATE TABLE chat_telegram_agent_updates (
  telegram_update_id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE,
  reopened INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX chat_telegram_agent_updates_message_id_idx ON chat_telegram_agent_updates (message_id);

CREATE TABLE chat_telegram_closes (
  telegram_update_id INTEGER PRIMARY KEY,
  session_id TEXT COLLATE NOCASE NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE
);

CREATE INDEX chat_telegram_closes_session_idx ON chat_telegram_closes (session_id);

CREATE TABLE chat_telegram_rejections (
  telegram_update_id INTEGER PRIMARY KEY,
  session_id TEXT COLLATE NOCASE NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE
);

CREATE INDEX chat_telegram_rejections_session_idx ON chat_telegram_rejections (session_id);

CREATE TABLE chat_telegram_customer_updates (
  telegram_update_id INTEGER PRIMARY KEY,
  session_id TEXT COLLATE NOCASE NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'processing'
    CONSTRAINT chat_telegram_customer_updates_status_check CHECK (status IN ('processing', 'done', 'failed')),
  kind TEXT
    CONSTRAINT chat_telegram_customer_updates_kind_check CHECK (kind IN ('ai', 'forward', 'handoff', 'handoff_done')),
  reply TEXT,
  sent_parts INTEGER NOT NULL DEFAULT 0
    CONSTRAINT chat_telegram_customer_updates_sent_parts_check CHECK (sent_parts >= 0),
  user_message_id INTEGER REFERENCES chat_messages (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
);

CREATE INDEX chat_telegram_customer_updates_session_idx ON chat_telegram_customer_updates (session_id);

CREATE INDEX chat_telegram_customer_updates_user_message_idx
  ON chat_telegram_customer_updates (user_message_id)
  WHERE user_message_id IS NOT NULL;
