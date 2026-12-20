-- Events for the site (conversation started, handoff started, handoff closed), sent one after another to its events
-- URL by a background task of the service, signed with the shared secret and retried with backoff.
CREATE TABLE chat_site_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  -- the JSON body as sent
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CONSTRAINT chat_site_events_status_check CHECK (status IN ('pending', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  last_error TEXT,
  created_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
);

CREATE INDEX chat_site_events_due_idx ON chat_site_events (next_attempt_at, id) WHERE status = 'pending';
