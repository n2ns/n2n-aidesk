# `@n2ns/chat-telegram`

Telegram handoff and private customer-bot adapter built on `@n2ns/chat-core`, providing a Telegram Bot API client, a forum-topic `HandoffChannel`, Telegram mapping and idempotency storage, and a Fastify webhook plugin.

## Installation and Build

Build `@n2ns/chat-core` first, then install and build this package (the host application must provide `fastify` `^5.0.0` and `pg` `^8.0.0`):

```bash
npm ci
npm run build
```

Compiled output is emitted to `dist/` (`.js` and `.d.ts`). Host application dependencies:

```json
{
  "dependencies": {
    "@n2ns/chat-core": "file:../path/to/packages/chat-core",
    "@n2ns/chat-telegram": "file:../path/to/packages/chat-telegram"
  }
}
```

## Integration

1. **Initialize schema**: Apply `@n2ns/chat-core`'s `schema/core.sql` first, then apply [`schema/telegram.sql`](./schema/telegram.sql) (creates `chat_telegram_customers`, `chat_telegram_agent_updates`, `chat_telegram_closes`, `chat_telegram_rejections`, and `chat_telegram_customer_updates`).
2. **Create the bot and register settings**: At startup (alongside `setChatRuntime()`), call `createTelegramBot()` and `setTelegramChat()`:
   - `bot`: Created with `createTelegramBot({ token, chatId })` from `@n2ns/chat-telegram/bot`.
   - `webhookSecret`: Secret verified against the `X-Telegram-Bot-Api-Secret-Token` header.
   - `supportChatId`: Supergroup chat ID string with Forum Topics enabled.
   - `botTexts` (required, `TelegramBotTexts`): Localized customer-facing texts for the private Telegram customer bot (`welcome`, `unsupported`, `unavailable`, `humanActive`, `myLocation`, each a `Record<locale, string>`). The webhook looks up the current locale directly with no built-in defaults.
   - `notices` (optional, `Partial<TelegramSupportNotices>`): Overrides operational notices posted in the support group (`/close`, non-text messages, reopening human mode, failed Telegram delivery, anonymous admin reminder, and main-area reminder). Defaults to neutral English via `DEFAULT_TELEGRAM_NOTICES`.
3. **Wire into core and Fastify**:
   - Pass `telegramChannel` from `@n2ns/chat-telegram/channel` into `setChatRuntime({ ..., channel: telegramChannel })`.
   - Register `telegramWebhook` from `@n2ns/chat-telegram/webhook` on Fastify (mounts `POST /telegram/webhook`).
   - Pass `purgeTelegramUpdates` from `@n2ns/chat-telegram/store` into `purgeChat()` for scheduled cleanup.

## Exports

- `@n2ns/chat-telegram/bot`, `channel`, `settings`, `store`, `webhook`
- `@n2ns/chat-telegram/schema/telegram.sql`

## Testing

```bash
npm run build
npm test
```

Tests cover long-message splitting and location accuracy filtering, `setTelegramChat()` default English and custom `notices` merging, required `botTexts` lookup on `/start` and non-text webhook updates, and runtime singleton sharing with `@n2ns/chat-core/runtime`.
