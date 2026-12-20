import { createHash } from "node:crypto";
import type { ChatDatabase } from "./db.js";
import type { ToolResult, TurnInput } from "./types.js";

const TOOL_RESULT_TTL_MS = 10 * 60_000;

export function purgeExpiredToolResults(db: ChatDatabase) {
  db.run("DELETE FROM chat_tool_results WHERE created_at <= ?", Date.now() - TOOL_RESULT_TTL_MS);
}

// Object key order and whitespace can change when the model repeats a call. Array order matters.
function argumentsHash(args: unknown) {
  const canonical = JSON.stringify(args, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value);
  return createHash("sha256").update(canonical).digest("hex");
}

export function toolResults(db: ChatDatabase, sessionId: string, clientId: string): NonNullable<TurnInput["toolResult"]> {
  // Calls made by this attempt remain independent, even if the model repeats a call.
  const written = new Set<string>();
  return (name, args) => {
    const hash = argumentsHash(args);
    const localKey = name + ":" + hash;
    const key = [sessionId, clientId, name, hash];
    const row = written.has(localKey) ? undefined : db.get<{ result: string }>(
      `SELECT result FROM chat_tool_results
       WHERE session_id = ? AND client_message_id = ? AND tool_name = ? AND arguments_hash = ? AND created_at > ?`,
      ...key, Date.now() - TOOL_RESULT_TTL_MS,
    );
    return {
      cached: row ? JSON.parse(row.result) as ToolResult : undefined,
      save(result: ToolResult) {
        db.run(
          `INSERT INTO chat_tool_results (session_id, client_message_id, tool_name, arguments_hash, result, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET result = excluded.result, created_at = excluded.created_at`,
          ...key, JSON.stringify(result), Date.now(),
        );
        written.add(localKey);
      },
    };
  };
}

export function clearToolResults(db: ChatDatabase, sessionId: string, clientId: string) {
  db.run("DELETE FROM chat_tool_results WHERE session_id = ? AND client_message_id = ?", sessionId, clientId);
}
