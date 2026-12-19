// The numbered SQL files of @n2ns/chat-telegram, numbered after @n2ns/chat-core's; pass it to
// createChat({ migrations }) whether or not a Telegram role is configured.
export const TELEGRAM_MIGRATIONS = new URL("../migrations/", import.meta.url);
