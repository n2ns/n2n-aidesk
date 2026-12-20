-- Schema of the chat core: chat_sessions and chat_messages (SQLite).
-- Timestamps are milliseconds since the Unix epoch; JSON values are stored as text.
-- Session ids compare without regard to case (they are UUIDs, stored in lower case).

CREATE TABLE chat_sessions (
  id TEXT COLLATE NOCASE PRIMARY KEY,
  channel TEXT NOT NULL CONSTRAINT chat_sessions_channel_check CHECK (trim(channel) <> ''),
  locale TEXT NOT NULL CONSTRAINT chat_sessions_locale_check CHECK (trim(locale) <> ''),
  created_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  last_message_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  last_message_id INTEGER,
  mode TEXT NOT NULL DEFAULT 'ai' CONSTRAINT chat_sessions_mode_check CHECK (mode IN ('ai', 'human')),
  handoff_thread TEXT CONSTRAINT chat_sessions_handoff_thread_key UNIQUE,
  ip TEXT,
  human_since INTEGER,
  away_notice TEXT CONSTRAINT chat_sessions_away_notice_check CHECK (away_notice IN ('left', 'hinted')),
  pending_action TEXT,
  shared_location TEXT,
  customer_contact TEXT,
  pending_handoff TEXT
);

CREATE INDEX chat_sessions_human_idx ON chat_sessions (last_message_at DESC, id) WHERE mode = 'human';
CREATE INDEX chat_sessions_last_message_idx ON chat_sessions (last_message_at DESC, id);

CREATE TABLE chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT COLLATE NOCASE NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE,
  client_message_id TEXT,
  forwarded_at INTEGER,
  role TEXT NOT NULL CONSTRAINT chat_messages_role_check CHECK (role IN ('user', 'assistant', 'agent')),
  content TEXT NOT NULL,
  status TEXT CONSTRAINT chat_messages_status_check CHECK (status IN ('complete', 'aborted', 'error')),
  model TEXT,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  created_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  staff_note TEXT,
  CONSTRAINT chat_messages_check CHECK (
    role = 'assistant'
    OR (status IS NULL AND model IS NULL AND prompt_tokens IS NULL AND completion_tokens IS NULL)
  )
);

CREATE INDEX chat_messages_session_id_id_idx ON chat_messages (session_id, id);
CREATE UNIQUE INDEX chat_messages_client_id_idx ON chat_messages (session_id, client_message_id)
  WHERE client_message_id IS NOT NULL;
