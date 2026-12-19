-- The delivery outbox: every staff reply (and any other message the core sends to a customer outside the request
-- that produced it) is a row here, written in the same statement as the message. Workers in every process take due
-- rows with FOR UPDATE SKIP LOCKED, only the oldest pending row of each session.
CREATE TABLE chat_deliveries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE,
  message_id bigint NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE,
  channel text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT chat_deliveries_status_check CHECK (status IN ('pending', 'sent', 'failed')),
  sent_parts integer NOT NULL DEFAULT 0 CONSTRAINT chat_deliveries_sent_parts_check CHECK (sent_parts >= 0),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX chat_deliveries_pending_idx ON chat_deliveries (session_id, id) WHERE status = 'pending';
CREATE INDEX chat_deliveries_due_idx ON chat_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX chat_deliveries_message_idx ON chat_deliveries (message_id);
