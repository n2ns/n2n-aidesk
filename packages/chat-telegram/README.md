# `@n2ns/chat-telegram`

Telegram handoff and private customer-bot adapter built on `@n2ns/chat-core`, providing a Telegram Bot API client, a forum-topic `AgentChannel`, Telegram mapping and idempotency storage, and a Fastify webhook plugin.

## Installation

Requires Node.js 24 or later. Install the package with `@n2ns/chat-core` (a dependency, installed with it) and the peer dependencies `fastify` (`^5.0.0`) and `pg` (`^8.0.0`):

```bash
npm i @n2ns/chat-core @n2ns/chat-telegram fastify pg
```

The package ships compiled ESM (`.js` and `.d.ts` in `dist/`) and its SQL migration. Install `fastify` and `pg` once in the host application so both packages share them.

## Database Migrations

Apply the `@n2ns/chat-core` migrations first (`0001` to `0003`), then this package's files in order:

- [`migrations/0001_telegram.sql`](./migrations/0001_telegram.sql): `chat_telegram_customers`, `chat_telegram_agent_updates`, `chat_telegram_closes`, `chat_telegram_rejections` and `chat_telegram_customer_updates` (`status`, `kind`, `reply`, `sent_parts`, `user_message_id`).
- [`migrations/0002_inbound_outbox.sql`](./migrations/0002_inbound_outbox.sql) (needs the core's `0003_deliveries.sql`): adds `chat_telegram_inbound` (every webhook update, stored before it is handled), moves staff replies still pending in `chat_telegram_agent_updates` into the core outbox `chat_deliveries` (keeping the parts already sent), and drops that table's delivery columns, so it only records which update became which staff reply.

## Deployment Requirements

- **Non-empty webhook secret, support group ID, and valid bot**: `telegramWebhook(chat, settings)` validates when it is created that `bot` implements all required methods (`call`, `createTopic`, `editTopic`, `sendToTopic`, `sendToChat`, `sendLocationToTopic`), and that `webhookSecret` and `supportChatId` are non-empty strings. Configure Telegram's `setWebhook` with the exact same `secret_token`.
- **Multiple processes**: every update is stored and handled once whichever process receives it (the stored update is leased while it is handled), and staff replies are serialized per session through the core. Within a process, updates of one private chat or one topic are handled one after another; reminder cooldowns are kept per process.
- **Complete `botTexts` for every configured locale**: `botTexts` must provide non-empty strings for all five keys (`welcome`, `unsupported`, `unavailable`, `humanActive`, `myLocation`) across every locale configured in `turn.locales`. `telegramWebhook(chat, settings)` checks the coverage against the chat's `turn.locales` and throws if any locale is missing.

## Integration

1. **Apply migrations**: Run `@n2ns/chat-core` migrations first, then apply [`migrations/0001_telegram.sql`](./migrations/0001_telegram.sql).
2. **Create the bot and the settings** passed to `telegramWebhook(chat, settings)`:
   - `bot`: Created with `createTelegramBot({ token, chatId, timeoutMs })` from `@n2ns/chat-telegram/bot`. Every Bot API call enforces a per-request timeout defaulting to `DEFAULT_TELEGRAM_TIMEOUT_MS` (10,000 ms). `timeoutMs` must be a positive integer <= `2147483647`.
   - `webhookSecret`: Non-empty secret verified against the `X-Telegram-Bot-Api-Secret-Token` header.
   - `supportChatId`: Non-empty supergroup chat ID string with Forum Topics enabled.
   - `botTexts` (required, `TelegramBotTexts`): Localized customer-facing texts for the private Telegram customer bot (`welcome`, `unsupported`, `unavailable`, `humanActive`, `myLocation`), covering every locale in `turn.locales`.
   - `notices` (optional, `Partial<TelegramSupportNotices>`): Overrides operational notices posted in the support group (`/close`, non-text messages, reopening human mode, anonymous admin reminder, and main-area reminder). The notice for a staff reply that could not be delivered is `HandoffPlugin.staff.deliveryFailed` of the core. Defaults to neutral English via `DEFAULT_TELEGRAM_NOTICES`.
3. **Wire into core and Fastify**:
   - Pass `telegramChannel({ bot })` from `@n2ns/chat-telegram/channel` as `createChat({ agent: telegramChannel({ bot }), ... })`. It also purges the Telegram update records older than the chat's `retentionDays` in the daily purge. Its errors follow the core delivery contract: a `TelegramApiError` with a 4xx status (Telegram rejected the request) carries `notDelivered: true`; a 5xx answer, a timeout, a network failure or an error after part of a long message was posted does not.
   - Pass `telegramCustomerChannel({ bot })` from `@n2ns/chat-telegram/channel` in `createChat({ customers: [...] })`, so staff replies reach Telegram customers through the core outbox.
   - Register `telegramWebhook(chat, settings)` from `@n2ns/chat-telegram/webhook` on Fastify (`await app.register(telegramWebhook(chat, settings))` mounts `POST /telegram/webhook` and runs the retry sweep of stored updates while the app is up).

## Delivery Semantics and Concurrency

### Stored Updates

Every webhook update is stored in `chat_telegram_inbound` (by `update_id`) before it is handled:

- Only a failed store answers HTTP 500 (then nothing was stored, and Telegram's redelivery is wanted). Once stored, the webhook handles the update in the same request and answers 200, also when the handling fails: one failing update never holds up the bot's queue.
- A failed handling is retried from the stored copy with backoff (2 s doubling to 5 min) by a sweep that runs every 5 seconds while the Fastify app is up; an update still failing after 24 hours is given up (`status = 'failed'`) and reported as an `inbound_failed` event.
- The same `update_id` (a Telegram redelivery or a retry) is handled once: an update being handled by any process is left alone for up to 5 minutes, and a finished one is not handled again.
- Malformed webhook update bodies (missing or non-integer `update_id`, invalid `message` or `message.chat.id`, invalid field types, out-of-range coordinates outside lat `-90..90` / lon `-180..180`, negative or non-finite accuracy, or NUL `U+0000` characters in `message.text`) are logged as warnings and acknowledged with HTTP 200 without being stored.

### Private Customer Updates

Inbound private customer updates are tracked in `chat_telegram_customer_updates` with `status` (`processing`, `done`, or `failed`), `kind` (`ai`, `forward`, `handoff`, `handoff_done`, or `NULL`), `reply`, `sent_parts`, and `user_message_id`:

- On first handling, the update is recorded with `status = 'processing'`, `kind = NULL`, and `sent_parts = 0`. Once admission passes rate limiting and selects a processing path, `kind` is persisted as `'ai'`, `'forward'`, or `'handoff'`.
- Before sending a reply to the customer, its text is persisted in `reply`. Long texts are split on whole Unicode code points without empty parts, and `sent_parts` is updated after each delivered chunk so a retry sends only the remaining chunks. After all chunks succeed, `status` is updated to `'done'`. Permanent Telegram errors (`TelegramApiError` 400 or 403, such as chat not found or bot blocked) mark `status = 'failed'`; retryable errors (401, 404, 408, 429, 5xx, network/timeout) fail the handling, which is retried from the stored update.
- In human mode (`kind = 'forward'`) and AI-mode `/human <note>` (`kind = 'handoff'`), inserting the user message into `chat_messages` and binding `user_message_id` happen atomically in one statement before forwarding or handoff. Chunk progress is persisted in `sent_parts` as each forwarded part is delivered, so a retry skips the chunks already sent.
- On a retry:
  - `status = 'done'` or `'failed'`: nothing is handled or sent again.
  - `status = 'processing'` with non-null `reply`: resumes sending from `sent_parts` and marks the row `'done'` without re-running the model, applying rate limits or writing duplicate messages, regardless of the session's current mode. A resent reply may arrive late and its content may already be stale.
  - `status = 'processing'` with null `reply`: skips rate limiting when `kind` is already set and routes by the persisted `kind` rather than the session's current mode:
    - `kind = 'ai'` (for example, the model finished but saving `reply` failed): does not re-run the model; saves and sends `botTexts.unavailable` and marks `'done'`.
    - `kind = 'handoff'`: atomically stores and binds any note if `user_message_id` is still null, runs `handoff()`, re-reads the live `handoff_thread` and forwards the note with `sent_parts` tracking if `handoff()` returned `false` and `user_message_id` was not already covered by a handoff summary, transitions `kind` to `'handoff_done'`, then saves and sends the connecting reply and marks `'done'`.
    - `kind = 'handoff_done'`: never re-runs `handoff()` and never reopens a session that was closed after the handoff; saves and sends the connecting reply and marks `'done'`.
    - `kind = 'forward'`: atomically stores and binds the user message if `user_message_id` is still null, resumes forwarding remaining parts from `sent_parts`, then marks `'done'`.
    - `kind IS NULL` (failed before deciding a path): handled as a first-time update.
- **At-least-once delivery (not exactly-once)**: if the process crashes or a database write fails right after a Telegram send succeeds (before `sent_parts` or `status = 'done'` is persisted), the retry may send a chunk twice.
- **Concurrent updates of one chat**: updates of the same private chat are handled one after another in a process.

### Support Group Staff Replies

A staff text in a support forum topic is stored with `chat.agentReply(thread, text, "telegram:<update_id>")`: the agent message and its row in the core delivery outbox (`chat_deliveries`) are written in one statement (reopening the session if it was with the AI), and `chat_telegram_agent_updates` records which update became which reply. The request never waits for the customer:

- The outbox sends the reply to a Telegram customer through `telegramCustomerChannel` (with `sent_parts` progress, so a retry continues after the parts already sent) or to an open web chat window through the web channel. Retryable errors (401, 404, 408, 429 with its `retry_after`, 5xx, network/timeout) are retried with backoff; a permanent error (400 or 403) or 24 hours of failures ends the delivery and posts `HandoffPlugin.staff.deliveryFailed` once in the topic (see `@n2ns/chat-core`).
- A redelivered or retried staff update stores nothing new (the update was recorded, or the core already stored a reply with the same key), so a reply is never stored or sent twice and a reopen is never repeated.
- When the reply reopened the session, the topic is told `reopenedTelegram` or `reopenedWeb`; notices in the support group never fail the update.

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
