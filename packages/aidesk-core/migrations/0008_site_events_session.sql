-- Match the session ID collation used by chat_sessions, including events queued before the upgrade.
CREATE INDEX chat_site_events_session_pending_idx
  ON chat_site_events ((payload ->> 'sessionId') COLLATE NOCASE, id)
  WHERE status = 'pending';
