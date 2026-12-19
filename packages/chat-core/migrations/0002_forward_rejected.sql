-- Set when the handoff channel definitely rejected forwarding a keyed customer message,
-- so a retry with the same clientMessageId forwards the stored row again.
ALTER TABLE chat_messages ADD COLUMN forward_rejected_at timestamptz;
