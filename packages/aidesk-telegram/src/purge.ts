import type { ChatDatabase } from "@n2ns/aidesk-core/types";

const DAY_MS = 86_400_000;

// The Telegram records older than the chat's retention horizon (the conversations themselves are purged by the core).
export async function purgeTelegramRecords(db: ChatDatabase, retentionDays: number) {
  const horizon = Date.now() - retentionDays * DAY_MS;
  db.run("DELETE FROM chat_telegram_customer_updates WHERE created_at < ?", horizon);
  db.run("DELETE FROM chat_telegram_inbound WHERE created_at < ?", horizon);
}
