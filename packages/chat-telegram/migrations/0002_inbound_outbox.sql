-- Schema migration for @n2ns/chat-telegram. Apply after 0001_telegram.sql and @n2ns/chat-core's 0003_deliveries.sql.

-- Every webhook update is stored before it is processed; processing that fails is retried from here.
CREATE TABLE chat_telegram_inbound (
  telegram_update_id bigint PRIMARY KEY,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT chat_telegram_inbound_status_check CHECK (status IN ('pending', 'done', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  -- set while a process handles the update, so a second one does not handle it at the same time
  locked_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX chat_telegram_inbound_due_idx ON chat_telegram_inbound (next_attempt_at) WHERE status = 'pending';

-- Staff replies not yet delivered move to the core delivery outbox, keeping the parts already sent.
INSERT INTO chat_deliveries (session_id, message_id, channel, sent_parts)
SELECT m.session_id, u.message_id, s.channel, u.sent_parts
FROM chat_telegram_agent_updates u
JOIN chat_messages m ON m.id = u.message_id
JOIN chat_sessions s ON s.id = m.session_id
WHERE u.delivery_status = 'pending'
ORDER BY u.message_id;

-- The table keeps only what makes a redelivered staff update a no-op.
ALTER TABLE chat_telegram_agent_updates
  DROP COLUMN delivery_status,
  DROP COLUMN sent_parts,
  DROP COLUMN failure_notified;
