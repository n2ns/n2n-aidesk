# `@n2ns/chat-telegram`

Telegram handoff and private customer-bot adapter built on `@n2ns/chat-core`, providing a Telegram Bot API client, a forum-topic `HandoffChannel`, Telegram mapping and idempotency storage, and a Fastify webhook plugin.

## Installation

Requires Node.js 24 or later. Install the package with `@n2ns/chat-core` (a dependency, installed with it) and the peer dependencies `fastify` (`^5.0.0`) and `pg` (`^8.0.0`):

```bash
npm i @n2ns/chat-core @n2ns/chat-telegram fastify pg
```

The package ships compiled ESM (`.js` and `.d.ts` in `dist/`) and its SQL migration. Install `fastify` and `pg` once in the host application so both packages share them.

## Database Migrations

Apply `@n2ns/chat-core` migrations first, then apply [`migrations/0001_telegram.sql`](./migrations/0001_telegram.sql) on a fresh database (creates `chat_telegram_customers`, `chat_telegram_agent_updates` with `reopened`, `delivery_status`, `sent_parts`, and `failure_notified`, `chat_telegram_closes`, `chat_telegram_rejections`, and `chat_telegram_customer_updates` with `status`, `kind`, `reply`, `sent_parts`, and `user_message_id`).

## Deployment Requirements

- **Non-empty webhook secret, support group ID, and valid bot**: `setTelegramChat()` validates at startup that `bot` implements all required methods (`call`, `createTopic`, `editTopic`, `sendToTopic`, `sendToChat`, `sendLocationToTopic`), and that `webhookSecret` and `supportChatId` are non-empty strings. Configure Telegram's `setWebhook` with the exact same `secret_token`. Calling `setTelegramChat()` again with a different settings object throws; passing the same object is a no-op (`resetTelegramChat()` is exported for tests).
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
   - Pass `telegramChannel` from `@n2ns/chat-telegram/channel` into `setChatRuntime({ ..., channel: telegramChannel })`. Its errors follow the core delivery contract: a `TelegramApiError` with a 4xx status (Telegram rejected the request) carries `notDelivered: true`; a 5xx answer, a timeout, a network failure or an error after part of a long message was posted does not.
   - Register `telegramWebhook` from `@n2ns/chat-telegram/webhook` on Fastify (mounts `POST /telegram/webhook`).
   - Pass `purgeTelegramUpdates` from `@n2ns/chat-telegram/store` into `purgeChat()` for scheduled cleanup.

## Delivery Semantics and Concurrency

### Private Customer Updates

Inbound private customer updates are tracked in `chat_telegram_customer_updates` with `status` (`processing`, `done`, or `failed`), `kind` (`ai`, `forward`, `handoff`, `handoff_done`, or `NULL`), `reply`, `sent_parts`, and `user_message_id`:

- Malformed webhook update bodies (missing or non-integer `update_id`, invalid `message` or `message.chat.id`, invalid field types, out-of-range coordinates outside lat `-90..90` / lon `-180..180`, negative or non-finite accuracy, or NUL `U+0000` characters in `message.text`) are logged as warnings and acknowledged with HTTP 200 without touching the database or sending replies so Telegram does not redeliver them.
- On first receipt, the update is recorded with `status = 'processing'`, `kind = NULL`, and `sent_parts = 0`. Once first-time admission passes rate limiting and selects a processing path, `kind` is persisted as `'ai'`, `'forward'`, or `'handoff'`.
- Before sending an outbound reply to Telegram, the reply text is persisted in `reply`. Long texts are split on whole Unicode code points without empty parts, and `sent_parts` is updated after each delivered chunk so retries send only the remaining chunks. After all chunks succeed, `status` is updated to `'done'`. Permanent customer-delivery Telegram errors (`TelegramApiError` 400 or 403, such as chat not found or bot blocked) mark `status = 'failed'` and return HTTP 200 so Telegram stops redelivering; retryable errors (401, 404, 408, 429, 5xx, network/timeout) return HTTP 500 for retry.
- In human mode (`kind = 'forward'`) and AI-mode `/human <note>` (`kind = 'handoff'`), inserting the user message into `chat_messages` and binding `user_message_id` on `chat_telegram_customer_updates` happen atomically in one statement before forwarding or handoff. Chunk progress is persisted in `sent_parts` as each forwarded part is delivered. A storage failure never forwards to staff or leaves an unbound duplicate row, and retries skip storing when `user_message_id` is already set and skip any chunks already recorded in `sent_parts`.
- On Telegram redelivery:
  - `status = 'done'` or `'failed'`: returns HTTP 200 immediately without reprocessing or resending.
  - `status = 'processing'` with non-null `reply`: resumes sending from `sent_parts` and marks the row `'done'` without re-running the model, applying rate limits, resending earlier chunks, or writing duplicate messages, regardless of the session's current mode (including if the session has switched to human mode). Note that a redelivered reply may arrive late and its content may already be stale.
  - `status = 'processing'` with null `reply`: skips rate limiting when `kind` is already set and routes by the persisted `kind` rather than the session's current mode:
    - `kind = 'ai'` (for example, the model finished but saving `reply` failed): does not infer a reply from other turns and does not re-run the model; saves and sends `botTexts.unavailable` and marks `'done'`.
    - `kind = 'handoff'` (AI-mode `/human` command had not yet completed handoff/note delivery): atomically stores and binds any note if `user_message_id` is still null, runs `handoff()`, re-reads the live `handoff_thread` and forwards the note with `sent_parts` tracking if `handoff()` returned `false` and `user_message_id` was not already covered by a handoff summary, transitions `kind` to `'handoff_done'`, then saves and sends the connecting reply and marks `'done'`.
    - `kind = 'handoff_done'` (handoff and note delivery already completed for this update, but saving the connecting reply failed): never re-runs `handoff()` and never reopens a session that was closed after the handoff; saves and sends the connecting reply and marks `'done'`.
    - `kind = 'forward'` (human-mode storage or forwarding failed): atomically stores and binds the user message if `user_message_id` is still null, resumes forwarding remaining parts from `sent_parts`, then marks `'done'`; storage or forwarding failures propagate as HTTP 500 so Telegram retries.
    - `kind IS NULL` (failed before deciding a path): treated as a first-time delivery.
- **At-least-once delivery (not exactly-once)**: This adapter does **not** guarantee exactly-once delivery. At-least-once recovery relies on Telegram redelivering failed webhook requests and does not guarantee that the original AI answer will always be delivered (for example, if saving `reply` fails, redelivery falls back to `botTexts.unavailable`). For an ordinary outbound `sendToChat()` or `sendToTopic()` failure on a later chunk, redelivery skips already-recorded chunks without re-running the model or writing duplicate rows. However, if the process crashes or a database write fails right after an external Telegram send succeeds (before `sent_parts` or `status = 'done'` is persisted), redelivery is at-least-once: the customer or support group may receive a duplicate chunk.
- **Concurrent duplicate deliveries**: Because deployment is single-process, `privatePending` serializes all private updates for the same `chatId`. If two webhook requests with the same `update_id` arrive concurrently, the second waits for the first to finish and then handles the resulting row state (`'done'`, `'processing'` with saved `reply`, or `'processing'` with null `reply`).

### Support Group Staff Replies

In support forum topics, `addAgentMessage()` atomically inserts the agent message into `chat_messages` and records `telegram_update_id`, `reopened`, `delivery_status = 'pending'`, `sent_parts = 0`, and `failure_notified = false` in `chat_telegram_agent_updates` before delivering the reply to the customer. As each chunk is sent to a Telegram customer, `sent_parts` is updated, and once delivery succeeds (to Telegram or via SSE for web sessions) `delivery_status` is updated to `'sent'`.

- If outbound Telegram delivery fails with a retryable error (401, 404, 408, 429, 5xx, or network/timeout), the webhook leaves `delivery_status = 'pending'`, atomically claims `failure_notified = true` before releasing the per-topic lock to post a single failure notice in the support topic (using the live session mode to choose `reopenedDeliveryFailed` vs `deliveryFailed`, and resetting `failure_notified = false` if posting the notice fails), and returns HTTP 500 so Telegram redelivers and resumes remaining chunks from `sent_parts`. Concurrent or repeated failures for the same `update_id` keep returning HTTP 500 without posting duplicate notices.
- If outbound Telegram delivery fails with a permanent customer-delivery Telegram error (`TelegramApiError` 400 or 403, such as chat not found or bot blocked), the webhook marks terminal `delivery_status = 'failed'`, notifies staff once if not yet notified, and returns HTTP 200 so Telegram does not loop forever.
- If the process crashes after `addAgentMessage()` commits (or an earlier delivery did not finish) and Telegram redelivers the same staff `update_id`, `chat_telegram_agent_updates` prevents duplicate `chat_messages` inserts and duplicate reopens while resuming delivery from `sent_parts` until `delivery_status` reaches `'sent'` or `'failed'`. On recovery, the webhook inspects the live database session mode and never replays a stale `mode = 'human'` SSE switch or reopen notice after a later `/close` (republishing the message event itself is safe because clients deduplicate by message ID).
- Once `delivery_status` is `'sent'` or `'failed'`, any further redelivery of the same staff `update_id` returns HTTP 200 as an idempotent no-op and never sends the reply twice.

## Exports

- `@n2ns/chat-telegram/bot`, `channel`, `settings`, `store`, `webhook`
- `@n2ns/chat-telegram/migrations/0001_telegram.sql`

## Testing

Run from the root of the [n2n-chat repository](https://github.com/n2ns/n2n-chat) after `npm ci` and `npm run build` (this package compiles against `@n2ns/chat-core`). Database tests run when `CHAT_TELEGRAM_TEST_DATABASE_URL` points to an empty PostgreSQL database:

```bash
npm test -w packages/chat-telegram

createdb chat_telegram_test
CHAT_TELEGRAM_TEST_DATABASE_URL="postgres:///chat_telegram_test?host=/var/run/postgresql" npm test -w packages/chat-telegram
dropdb chat_telegram_test
```

Tests cover Bot API splitting, multi-part progress resumption, location accuracy filtering, and call timeouts; startup configuration, duplicate-registration rejection, and locale-coverage validation; malformed webhook payload handling; store-before-forward human-mode retries; bigint agent message IDs; private-chat delivery retries, concurrent duplicates, and support-group agent update idempotency against a temporary PostgreSQL database initialized with `@n2ns/chat-core` and `@n2ns/chat-telegram` migrations.

## License

[Apache-2.0](./LICENSE)
