-- Previously, sites could already have custom migrations numbered 7 and higher.
CREATE TABLE aidesk_core_migrations (number INTEGER PRIMARY KEY);

-- Successful site calls survive a failed turn. The result includes the provider's reply hints.
CREATE TABLE chat_tool_results (
  session_id TEXT COLLATE NOCASE NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE,
  client_message_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  arguments_hash TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, client_message_id, tool_name, arguments_hash)
) WITHOUT ROWID;

CREATE INDEX chat_tool_results_created_idx ON chat_tool_results (created_at);
