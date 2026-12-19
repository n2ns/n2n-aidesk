import type { ChatDb } from "@n2ns/chat-core/types";

// The Telegram records older than the chat's retention horizon (the conversations themselves are purged by the core).
export async function purgeTelegramRecords(db: Pick<ChatDb, "query">, retentionDays: number) {
  await db.query("DELETE FROM chat_telegram_customer_updates WHERE created_at < now() - make_interval(days => $1)", [retentionDays]);
  await db.query("DELETE FROM chat_telegram_inbound WHERE created_at < now() - make_interval(days => $1)", [retentionDays]);
}
