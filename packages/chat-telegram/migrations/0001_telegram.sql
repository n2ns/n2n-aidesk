-- Schema migration for @n2ns/chat-telegram.
-- Apply after @n2ns/chat-core migrations on a fresh database.

CREATE TABLE chat_telegram_customers (
  session_id uuid PRIMARY KEY REFERENCES chat_sessions (id) ON DELETE CASCADE,
  telegram_chat_id bigint NOT NULL CONSTRAINT chat_telegram_customers_telegram_chat_id_key UNIQUE
);

CREATE TABLE chat_telegram_agent_updates (
  telegram_update_id bigint PRIMARY KEY,
  message_id bigint NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE,
  reopened boolean NOT NULL DEFAULT false,
  delivery_status text NOT NULL DEFAULT 'pending'
    CONSTRAINT chat_telegram_agent_updates_delivery_status_check CHECK (delivery_status IN ('pending', 'sent', 'failed')),
  sent_parts integer NOT NULL DEFAULT 0
    CONSTRAINT chat_telegram_agent_updates_sent_parts_check CHECK (sent_parts >= 0),
  failure_notified boolean NOT NULL DEFAULT false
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
  status text NOT NULL DEFAULT 'processing'
    CONSTRAINT chat_telegram_customer_updates_status_check CHECK (status IN ('processing', 'done', 'failed')),
  kind text
    CONSTRAINT chat_telegram_customer_updates_kind_check CHECK (kind IN ('ai', 'forward', 'handoff', 'handoff_done')),
  reply text,
  sent_parts integer NOT NULL DEFAULT 0
    CONSTRAINT chat_telegram_customer_updates_sent_parts_check CHECK (sent_parts >= 0),
  user_message_id bigint REFERENCES chat_messages (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX chat_telegram_customer_updates_session_idx ON chat_telegram_customer_updates (session_id);

CREATE INDEX chat_telegram_customer_updates_user_message_idx
  ON chat_telegram_customer_updates (user_message_id)
  WHERE user_message_id IS NOT NULL;
