ALTER TABLE chat_sessions ADD COLUMN handoff_summary_hash TEXT;
ALTER TABLE chat_sessions ADD COLUMN handoff_summary_parts INTEGER NOT NULL DEFAULT 0;
