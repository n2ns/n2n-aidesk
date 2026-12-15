-- Standalone schema for the Telegram chat channel adapter.
-- Apply after @n2ns/chat-core schema/core.sql.

CREATE TABLE chat_telegram_customers (
  session_id uuid PRIMARY KEY REFERENCES chat_sessions (id) ON DELETE CASCADE,
  telegram_chat_id bigint NOT NULL CONSTRAINT chat_telegram_customers_telegram_chat_id_key UNIQUE
);

CREATE TABLE chat_telegram_agent_updates (
  telegram_update_id bigint PRIMARY KEY,
  message_id bigint NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE
);

CREATE INDEX chat_telegram_agent_updates_message_id_idx ON chat_telegram_agent_updates (message_id);

CREATE TABLE chat_telegram_closes (
  telegram_update_id bigint PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE
);

CREATE INDEX chat_telegram_closes_session_idx ON chat_telegram_closes (session_id);

CREATE TABLE chat_telegram_rejections (
  telegram_update_id bigint PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE
);

CREATE INDEX chat_telegram_rejections_session_idx ON chat_telegram_rejections (session_id);

CREATE TABLE chat_telegram_customer_updates (
  telegram_update_id bigint PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX chat_telegram_customer_updates_session_idx ON chat_telegram_customer_updates (session_id);
