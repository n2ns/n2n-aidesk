-- Open web chat windows (SSE streams) per session and process, refreshed every 15 seconds by each process.
-- A customer counts as away when no row of the session is newer than 45 seconds.
CREATE TABLE chat_web_streams (
  session_id uuid NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE,
  process_id uuid NOT NULL,
  streams integer NOT NULL CONSTRAINT chat_web_streams_streams_check CHECK (streams > 0),
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, process_id)
);

CREATE INDEX chat_web_streams_process_idx ON chat_web_streams (process_id);
