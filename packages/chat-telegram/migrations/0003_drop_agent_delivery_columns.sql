-- Schema migration for @n2ns/chat-telegram. Apply after 0002_inbound_outbox.sql, once no process of a version before
-- 0002 runs (they still read and write these columns).

-- The table keeps only what makes a redelivered staff update a no-op.
ALTER TABLE chat_telegram_agent_updates
  DROP COLUMN delivery_status,
  DROP COLUMN sent_parts,
  DROP COLUMN failure_notified;
