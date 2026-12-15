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

## Database Migrations

Apply `@n2ns/chat-core` migrations first, then apply [`migrations/0001_telegram.sql`](./migrations/0001_telegram.sql) on a fresh database (creates `chat_telegram_customers`, `chat_telegram_agent_updates`, `chat_telegram_closes`, `chat_telegram_rejections`, and `chat_telegram_customer_updates` with `status`, `kind`, `reply`, and `user_message_id`).

## Deployment Requirements

- **Non-empty webhook secret, support group ID, and valid bot**: `setTelegramChat()` validates at startup that `bot` implements all required methods (`call`, `createTopic`, `editTopic`, `sendToTopic`, `sendToChat`, `sendLocationToTopic`), and that `webhookSecret` and `supportChatId` are non-empty strings. Configure Telegram's `setWebhook` with the exact same `secret_token`.
- **Single-process deployment only**: Per-chat turn serialization (`privatePending`), per-topic serialization (`topicPending`), and reminder cooldowns are kept in process memory. Running multiple API processes against the same bot and database is not supported.
- **Complete `botTexts` for every configured locale**: `botTexts` must provide non-empty strings for all five keys (`welcome`, `unsupported`, `unavailable`, `humanActive`, `myLocation`) across every locale configured in `turn.locales`. `setTelegramChat()` validates locale coverage immediately if the core runtime is already registered, and `telegramWebhook` validates it in Fastify's `onReady` hook so `app.ready()` fails at startup if any locale is missing.

## Integration

1. **Apply migrations**: Run `@n2ns/chat-core` migrations first, then apply [`migrations/0001_telegram.sql`](./migrations/0001_telegram.sql).
2. **Create the bot and register settings**: At startup (alongside `setChatRuntime()`), call `createTelegramBot()` and `setTelegramChat()`:
   - `bot`: Created with `createTelegramBot({ token, chatId, timeoutMs })` from `@n2ns/chat-telegram/bot`. Every Bot API call enforces a per-request timeout defaulting to `DEFAULT_TELEGRAM_TIMEOUT_MS` (10,000 ms). `timeoutMs` must be a positive integer <= `2147483647`.
   - `webhookSecret`: Non-empty secret verified against the `X-Telegram-Bot-Api-Secret-Token` header.
   - `supportChatId`: Non-empty supergroup chat ID string with Forum Topics enabled.
   - `botTexts` (required, `TelegramBotTexts`): Localized customer-facing texts for the private Telegram customer bot (`welcome`, `unsupported`, `unavailable`, `humanActive`, `myLocation`), covering every locale in `turn.locales`.
   - `notices` (optional, `Partial<TelegramSupportNotices>`): Overrides operational notices posted in the support group (`/close`, non-text messages, reopening human mode, failed Telegram delivery, anonymous admin reminder, and main-area reminder). Defaults to neutral English via `DEFAULT_TELEGRAM_NOTICES`.
3. **Wire into core and Fastify**:
   - Pass `telegramChannel` from `@n2ns/chat-telegram/channel` into `setChatRuntime({ ..., channel: telegramChannel })`.
   - Register `telegramWebhook` from `@n2ns/chat-telegram/webhook` on Fastify (mounts `POST /telegram/webhook`).
   - Pass `purgeTelegramUpdates` from `@n2ns/chat-telegram/store` into `purgeChat()` for scheduled cleanup.

## Delivery Semantics and Concurrency

### Private Customer Updates

Inbound private customer updates are tracked in `chat_telegram_customer_updates` with `status` (`processing` or `done`), `kind` (`ai`, `forward`, or `NULL`), `reply`, and `user_message_id`:

- On first receipt, the update is recorded with `status = 'processing'` and `kind = NULL`. Once first-time admission passes rate limiting and selects a processing path, `kind` is persisted as `'ai'` or `'forward'`.
- Before sending an outbound reply to Telegram, the reply text is persisted in `reply`. After `sendToChat()` succeeds (or when human-mode forwarding and storage succeed with no outbound reply), `status` is updated to `'done'`.
- On Telegram redelivery:
  - `status = 'done'`: returns HTTP 200 immediately without reprocessing or resending.
  - `status = 'processing'` with non-null `reply`: resends only the saved `reply` and marks the row `'done'` without re-running the model, applying rate limits, or writing duplicate messages, regardless of the session's current mode (including if the session has switched to human mode). Note that a redelivered reply may arrive late and its content may already be stale.
  - `status = 'processing'` with null `reply`: skips rate limiting when `kind` is already set and routes by the persisted `kind` rather than the session's current mode:
    - `kind = 'ai'` (for example, the model finished but saving `reply` failed): does not infer a reply from other turns and does not re-run the model; saves and sends `botTexts.unavailable` and marks `'done'`.
    - `kind = 'forward'` (human-mode forwarding failed or database storage failed): retries forwarding to the support topic and storing the user message (reusing `user_message_id` if already recorded), then marks `'done'`; forwarding or storage failures propagate as HTTP 500 so Telegram retries.
    - `kind IS NULL` (failed before deciding a path): treated as a first-time delivery.
- **At-least-once delivery (not exactly-once)**: This adapter does **not** guarantee exactly-once delivery. At-least-once recovery relies on Telegram redelivering failed webhook requests and does not guarantee that the original AI answer will always be delivered (for example, if saving `reply` fails, redelivery falls back to `botTexts.unavailable`). For an ordinary outbound `sendToChat()` failure after `reply` is saved, redelivery only resends the saved reply without re-running the model or writing duplicate rows. However, if the process crashes between steps, a database write fails after an external Telegram send succeeds (such as forwarding to the support group before `addMessage()` fails), a split multi-part message fails on a later chunk (chunk progress is not persisted), or `sendToChat()` succeeds before `status = 'done'` is persisted, redelivery is at-least-once: the customer may receive duplicate messages, the support group may receive a duplicate forwarded message, or `chat_messages` may contain a duplicate user message row.
- **Concurrent duplicate deliveries**: Because deployment is single-process, `privatePending` serializes all private updates for the same `chatId`. If two webhook requests with the same `update_id` arrive concurrently, the second waits for the first to finish and then handles the resulting row state (`'done'`, `'processing'` with saved `reply`, or `'processing'` with null `reply`).

### Support Group Staff Replies

In support forum topics, `addAgentMessage()` atomically inserts the agent message into `chat_messages` and records `telegram_update_id` in `chat_telegram_agent_updates` before delivering the reply to the customer's Telegram chat. If outbound Telegram delivery fails, the webhook posts a failure notice in the support topic so staff are informed. If Telegram redelivers the same staff `update_id`, `chat_telegram_agent_updates` deduplicates it and returns without inserting a duplicate message or resending.

## Exports

- `@n2ns/chat-telegram/bot`, `channel`, `settings`, `store`, `webhook`
- `@n2ns/chat-telegram/migrations/0001_telegram.sql`

## Testing

```bash
npm run build
npm test
```

Tests cover Bot API splitting, location accuracy filtering, and call timeouts; startup configuration and locale-coverage validation; private-chat delivery retries, human-mode forwarding retries, concurrent duplicates, and support-group agent update idempotency against a temporary PostgreSQL database initialized with `@n2ns/chat-core` and `@n2ns/chat-telegram` migrations.
