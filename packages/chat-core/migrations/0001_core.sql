-- Standalone schema for the generic chat core (chat_sessions and chat_messages).
-- Channel and locale constraints are relaxed to non-empty text so any site can define its own values;
-- Host applications may apply stricter allowlists on chat_sessions_channel_check and chat_sessions_locale_check.
-- Excludes site-specific tables/triggers and channel-specific tables.

CREATE TABLE chat_sessions (
  id uuid PRIMARY KEY,
  channel text NOT NULL CONSTRAINT chat_sessions_channel_check CHECK (btrim(channel) <> ''),
  locale text NOT NULL CONSTRAINT chat_sessions_locale_check CHECK (btrim(locale) <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_message_at timestamptz NOT NULL DEFAULT now(),
  last_message_id bigint,
  mode text NOT NULL DEFAULT 'ai' CONSTRAINT chat_sessions_mode_check CHECK (mode IN ('ai', 'human')),
  handoff_thread text CONSTRAINT chat_sessions_handoff_thread_key UNIQUE,
  ip inet,
  human_since timestamptz,
  away_notice text CONSTRAINT chat_sessions_away_notice_check CHECK (away_notice IN ('left', 'hinted')),
  pending_action jsonb,
  shared_location jsonb,
  customer_contact text,
  pending_handoff jsonb
);

CREATE INDEX chat_sessions_human_idx ON chat_sessions (last_message_at DESC, id) WHERE mode = 'human';
CREATE INDEX chat_sessions_last_message_idx ON chat_sessions (last_message_at DESC, id);

CREATE TABLE chat_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE,
  client_message_id text,
  forwarded_at timestamptz,
  role text NOT NULL CONSTRAINT chat_messages_role_check CHECK (role IN ('user', 'assistant', 'agent')),
  content text NOT NULL,
  status text CONSTRAINT chat_messages_status_check CHECK (status IN ('complete', 'aborted', 'error')),
  model text,
  prompt_tokens integer,
  completion_tokens integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  staff_note text,
  CONSTRAINT chat_messages_check CHECK (
    role = 'assistant'
    OR (status IS NULL AND model IS NULL AND prompt_tokens IS NULL AND completion_tokens IS NULL)
  )
);

CREATE INDEX chat_messages_session_id_id_idx ON chat_messages (session_id, id);
CREATE UNIQUE INDEX chat_messages_client_id_idx ON chat_messages (session_id, client_message_id)
  WHERE client_message_id IS NOT NULL;
