-- NULL follows the configured default, including conversations created before this upgrade.
ALTER TABLE chat_sessions ADD COLUMN idle_minutes INTEGER CHECK (idle_minutes > 0);
