-- Every webhook update is stored before it is processed; processing that fails is retried from here.
CREATE TABLE chat_telegram_inbound (
  telegram_update_id INTEGER PRIMARY KEY,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CONSTRAINT chat_telegram_inbound_status_check CHECK (status IN ('pending', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  -- set while the update is being handled, so it is not handled twice at the same time
  locked_until INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
);

CREATE INDEX chat_telegram_inbound_due_idx ON chat_telegram_inbound (next_attempt_at) WHERE status = 'pending';
