ALTER TABLE chat_sessions ADD COLUMN handoff_summary_pending INTEGER NOT NULL DEFAULT 0 CHECK (handoff_summary_pending IN (0, 1));
