# `@n2ns/aidesk-telegram`

Telegram handoff and private customer-bot adapter built on `@n2ns/aidesk-core`, providing a Telegram Bot API client, a forum-topic `AgentChannel`, Telegram mapping and idempotency storage, and a Fastify webhook plugin.

## Installation

Requires Node.js 24 or later. Install the package with `@n2ns/aidesk-core` (a dependency, installed with it) and its peer dependency `fastify` (`^5.0.0`):

```bash
npm i @n2ns/aidesk-core @n2ns/aidesk-telegram fastify
```

The package ships compiled ESM (`.js` and `.d.ts` in `dist/`) and its SQL migrations. Install `fastify` once in the host application so all packages share it.

## Database Migrations

This package's migrations 0004 and 0005 follow core migrations 0001–0003. Core migration 0006 adds site events, and 0007–0011 use a separate core ledger. Pass `TELEGRAM_MIGRATIONS` from `@n2ns/aidesk-telegram/migrations` as `createChat({ migrations: [TELEGRAM_MIGRATIONS] })`, when adding Telegram. The standalone service includes them on every boot. `createChat` also applies missing files if Telegram is added to an existing core database:

- [`migrations/0004_telegram.sql`](./migrations/0004_telegram.sql): `chat_telegram_customers`, `chat_telegram_agent_updates` (which update became which staff reply), `chat_telegram_closes`, `chat_telegram_rejections` and `chat_telegram_customer_updates` (`status`, `kind`, `reply`, `sent_parts`, `user_message_id`).
- [`migrations/0005_telegram_inbound.sql`](./migrations/0005_telegram_inbound.sql): `chat_telegram_inbound` (every webhook update, stored before it is handled).

## Topic identity and upgrades

The agent and webhook reject a configured bot `chatId` that differs from the agent’s `supportChatId`. A Telegram thread is stored as `<supportChatId>:<message_thread_id>`. Treat this value as an opaque string in `chat.agentReply`, `chat.closeHuman`, the records API and site events. Topic numbers are local to their group. Only threads of the configured group can receive messages, send replies or process `/close`.

**Before switching groups, start the upgraded service once with the original support group and wait for startup to finish.** The first Telegram agent startup binds legacy numeric topics to the configured group and records that group in `chat_telegram_thread_binding` in one transaction. Starting the upgrade with a different group could route existing conversations to unrelated topics. If a topic already has a group-qualified owner, that mapping wins and the conflicting bare number remains unbound. Later starts never bind bare numbers again.

At startup, conversations in human mode with a missing, invalid or foreign thread return to AI (`handoff_closed` with reason `unreachable`). The next handoff opens a new topic in the configured group and replaces the old thread ID. When Telegram reports `400 message thread not found` for a customer message, the service creates a new topic in the same group, updates the thread ID, posts a handoff summary with recent history, then forwards the message. If the summary fails, retries reuse the bound topic and send the summary before forwarding. An unchanged summary resumes after the last confirmed part, even across restarts. If Telegram refuses topic creation with a 4xx other than 429, private chats return to AI and receive the configured `unavailable` reply. Pending private forwards restart from the first part and are excluded from the summary until delivered or abandoned after 24 hours. Staff replies and `/close` in unmapped topics are ignored with a warning that contains no conversation ID.

## Deployment Requirements

- **Bot and secret**: `createTelegramBot({ token, chatId, timeoutMs })` from `@n2ns/aidesk-telegram/bot` (`chatId` is the support group, needed for forum topics only); every Bot API call has a per-request timeout (default `DEFAULT_TELEGRAM_TIMEOUT_MS`, 10,000 ms; a positive integer up to `2147483647`). Configure Telegram's `setWebhook` with the same `secret_token` as the webhook's `secret`.
- **Bot username**: the webhook calls `getMe` at startup and caches the username until restart. Both private chats and support topics accept commands without a suffix or with the bot's own `@username` (case-insensitive). Commands addressed to another bot are silently ignored. If the lookup fails, commands without a suffix still work and addressed commands retry the lookup before processing.
- **Support group**: a supergroup with Forum Topics enabled, where the bot may create and edit topics.
- **Bot texts for every site locale**: the customer role has built-in `en` and `zh` texts (`welcome`, `unsupported`, `unavailable`, `humanActive`, `myLocation`, `noHuman`), also used for region locales such as `en-US` or `zh-CN`; every other locale of `turn.locales` needs the site's own texts, or creating the chat throws. `noHuman` (the answer to `/human` when the chat has no `agent`) is optional: a locale without it uses the first locale's. A customer's Telegram `language_code` picks the site locale with the same tag, one the code starts with, or the same language (`zh-hans` picks `zh-CN`), otherwise the first locale; so does a session whose stored locale the site no longer has.
- **One process**: every update is stored and handled once (the updates being handled are kept in memory). The updates of one private chat run one at a time (its first message, which creates the session, included), and a known customer's updates, staff replies and `/close` of the same session run in the session's serialized work of the core. Reminder cooldowns are kept in memory.

## Integration

The package has one role per Telegram use; a site uses either or both, with one webhook:

```ts
import { createTelegramBot } from "@n2ns/aidesk-telegram/bot";
import { telegramAgent } from "@n2ns/aidesk-telegram/agent";
import { telegramCustomer } from "@n2ns/aidesk-telegram/customer";
import { telegramWebhook } from "@n2ns/aidesk-telegram/webhook";

const bot = createTelegramBot({ token: process.env.TELEGRAM_BOT_TOKEN!, chatId: SUPPORT_CHAT_ID });
const webhook = telegramWebhook({ bot, secret: process.env.TELEGRAM_WEBHOOK_SECRET! });
const chat = createChat({
  // …databasePath, llm, turn, handoff…
  migrations: [TELEGRAM_MIGRATIONS], // from @n2ns/aidesk-telegram/migrations
  agent: telegramAgent({ bot, supportChatId: SUPPORT_CHAT_ID, webhook, language: "en" }),
  customers: [webChannel(), telegramCustomer({ bot, webhook })],
});
await app.register(chat.fastify); // mounts POST /telegram/webhook once
```

1. **Migrations**: pass `TELEGRAM_MIGRATIONS` to `createChat({ migrations })` (see Database Migrations).
2. **`telegramAgent({ bot, supportChatId, webhook, language?, notices? })`** (`@n2ns/aidesk-telegram/agent`): the support group as the staff desk: one forum topic per handed-over conversation, staff answer in the topic and send `/close` to give the conversation back to the AI. `language` picks the built-in `en` or `zh` notices posted in the group (`/close`, non-text messages, reopening human mode, anonymous admin reminder, main-area reminder); `notices` replaces any of them. The notice for a staff reply that could not be delivered is the core's `HandoffPlugin.staff.deliveryFailed`. Its errors follow the core delivery contract: a `TelegramApiError` with a 4xx status (Telegram rejected the request) carries `notDelivered: true`; a 5xx answer, a timeout, a network failure or an error after part of a long message was posted does not.
3. **`telegramCustomer({ bot, webhook, texts? })`** (`@n2ns/aidesk-telegram/customer`): private chats with the bot as a customer channel (`"telegram"`): the same AI rules as the web chat (AI-mode text and location turns call `TurnPlugin.countsTowardDailyLimit({ channel: "telegram", content, place, language })`, and default to counting toward daily limits when the hook is omitted), location sharing, `/human [note]` to reach staff, and staff replies delivered through the core outbox. `texts` replaces built-in texts per text and locale.
4. **`telegramWebhook({ bot, secret })`** (`@n2ns/aidesk-telegram/webhook`): pass the same object to both roles; the first role registered by `chat.fastify` mounts `POST /telegram/webhook` once per Fastify instance `chat.fastify` is registered on, and runs the retry sweep of stored updates while the app is up. Support-group updates go to the agent role and private-chat updates to the customer role; updates for a role the chat does not have are acknowledged and ignored.
5. **`telegramAlert({ bot, chatId })`** (`@n2ns/aidesk-telegram/alert`): a `send(text)` for operations alerts to a chat, for example as `createCooldownAlert({ send })` from `@n2ns/aidesk-core/helpers`.
6. The Telegram records (stored updates, private-update records) are purged by the chat's daily purge after `retentionDays`.

## Delivery Semantics and Concurrency

### Stored Updates

Every webhook update is stored in `chat_telegram_inbound` (by `update_id`) before it is handled:

- Only a failed store answers HTTP 500 (then nothing was stored, and Telegram's redelivery is wanted). Once stored, the webhook handles the update in the same request and answers 200, also when the handling fails: one failing update never holds up the bot's queue.
- A failed handling is retried from the stored copy with backoff (2 s doubling to 5 min, or the `retry_after` of a Telegram 429) by a sweep that runs every 5 seconds while the Fastify app is up. Each sweep takes up to 20 due updates, excluding those already being handled; an update still failing after 24 hours is given up (`status = 'failed'`) and reported as an `inbound_failed` event.
- The same `update_id` (a Telegram redelivery or a retry) is handled once: a delivery of an update being handled is skipped across all Fastify instances of the chat, a redelivery before the scheduled retry time is ignored, and a finished one is not handled again.
- Malformed webhook update bodies (missing or non-integer `update_id`, invalid `message` or `message.chat.id`, invalid field types, out-of-range coordinates outside lat `-90..90` / lon `-180..180`, negative or non-finite accuracy, or NUL `U+0000` characters in `message.text`) are logged as warnings and acknowledged with HTTP 200 without being stored. A NUL in any other string of the update (a name, a caption) is stored as `U+FFFD`; the request that received the update handles it as received.

### Private Customer Updates

Inbound private customer updates are tracked in `chat_telegram_customer_updates` with `status` (`processing`, `done`, or `failed`), `kind` (`ai`, `forward`, `handoff`, `handoff_done`, or `NULL`), `reply`, `sent_parts`, and `user_message_id`:

- On first handling, the update is recorded with `status = 'processing'`, `kind = NULL`, and `sent_parts = 0`. Once admission passes rate limiting and selects a processing path, `kind` is persisted as `'ai'`, `'forward'`, or `'handoff'`.
- Before sending a reply to the customer, its text is persisted in `reply`. Long texts are split on whole Unicode code points without empty or whitespace-only parts, and `sent_parts` is updated after each delivered chunk so a retry sends only the remaining chunks. After all chunks succeed, `status` is updated to `'done'`. Permanent Telegram errors (`TelegramApiError` 400 or 403, such as chat not found or bot blocked) mark `status = 'failed'`; retryable errors (401, 404, 408, 429, 5xx, network/timeout) fail the handling, which is retried from the stored update.
- In human mode (`kind = 'forward'`) and AI-mode `/human <note>` (`kind = 'handoff'`), inserting the user message into `chat_messages` and binding `user_message_id` happen atomically in one transaction before forwarding or handoff. Chunk progress is persisted in `sent_parts` as each forwarded part is delivered, so a retry skips the chunks already sent.
- On a retry:
  - `status = 'done'` or `'failed'`: nothing is handled or sent again.
  - `status = 'processing'` with non-null `reply`: resumes sending from `sent_parts` and marks the row `'done'` without re-running the model, applying rate limits or writing duplicate messages, regardless of the session's current mode. A resent reply may arrive late and its content may already be stale.
  - `status = 'processing'` with null `reply`: skips rate limiting when `kind` is already set and routes by the persisted `kind` rather than the session's current mode:
    - `kind = 'ai'` (for example, the model finished but saving `reply` failed): does not re-run the model; saves and sends `botTexts.unavailable` and marks `'done'`.
    - `kind = 'handoff'`: atomically stores and binds any note if `user_message_id` is still null, runs `handoff()`, re-reads the live `handoff_thread` and forwards the note with `sent_parts` tracking if `handoff()` returned `false` and `user_message_id` was not already covered by a handoff summary, transitions `kind` to `'handoff_done'`, then saves and sends the connecting reply and marks `'done'`.
    - `kind = 'handoff_done'`: never re-runs `handoff()` and never reopens a session that was closed after the handoff; saves and sends the connecting reply and marks `'done'`.
    - `kind = 'forward'`: if the original thread is missing its group or belongs to another group, the bot sends the private customer the configured `unavailable` reply. Progress sending to the old topic is discarded. The bot never retries that forward in a replacement topic. For a reachable thread it atomically stores and binds the user message if `user_message_id` is still null, resumes forwarding remaining parts from `sent_parts`, then marks `'done'`.
    - `kind IS NULL` (failed before deciding a path): handled as a first-time update.
- **At-least-once delivery (not exactly-once)**: if the process crashes or a database write fails right after a Telegram send succeeds (before `sent_parts` or `status = 'done'` is persisted), the retry may send a chunk twice. Likewise, when the handling of `/human <note>` stops after `handoff()` posted the summary (which holds the note) but before `kind = 'handoff_done'` is stored, a retry after a restart may post the note to the topic once more: which messages a summary covered is known only in memory.
- **Concurrent updates of one chat**: updates of the same private chat are handled one after another (a queue per Telegram chat, entered before the session's).

### Support Group Staff Replies

A staff text in a support forum topic is stored with `chat.agentReply(thread, text, "telegram:<update_id>")`: the agent message and its row in the core delivery outbox (`chat_deliveries`) are written in one transaction (reopening the session if it was with the AI), and `chat_telegram_agent_updates` records which update became which reply. The request never waits for the customer:

- The outbox sends the reply to a Telegram customer through the customer role (with `sent_parts` progress, so a retry continues after the parts already sent) or to an open web chat window through the web channel. When the outbox cancels delivery, the bot aborts the active request and stops before sending more parts. Retryable errors (401, 404, 408, 429 with its `retry_after`, 5xx, network/timeout) are retried with backoff; a permanent error (400 or 403) or 24 hours of failures ends the delivery and posts `HandoffPlugin.staff.deliveryFailed` once in the topic (see `@n2ns/aidesk-core`).
- A redelivered or retried staff update stores nothing new (the update was recorded, or the core already stored a reply with the same key), so a reply is never stored or sent twice and a reopen is never repeated.
- When the reply reopened the session, the topic is told `reopenedTelegram` or `reopenedWeb`; notices in the support group never fail the update.
- Service messages (a topic renamed, closed or reopened, a message pinned, a member joined, ...) are acknowledged and ignored, in topics and in private chats; any other message without text in a topic gets `humanNonText` or `closedNonText`.
- `/close` and `/close@BotName` are case-insensitive. Other slash commands without a suffix or addressed to this bot stay in the topic and receive the configurable `unknownCommand` notice in the staff language.
- `/close` ends the handoff the session has when the command runs in the session's serialized work (also one reopened after the command arrived) and posts `closed`. It is recorded in `chat_telegram_closes` only when it closed something, so a redelivered `/close` never ends a later handoff; a `/close` for a session already with the AI changes nothing and posts nothing.

## Exports

- `@n2ns/aidesk-telegram/bot`: `createTelegramBot`, `DEFAULT_TELEGRAM_TIMEOUT_MS`, `TelegramApiError`, `isPermanentTelegramError`; types `TelegramBot`, `TelegramBotOptions`, `SendPartsOptions`
- `@n2ns/aidesk-telegram/agent`: `telegramAgent`; type `TelegramAgentOptions`
- `@n2ns/aidesk-telegram/customer`: `telegramCustomer`; type `TelegramCustomerOptions`
- `@n2ns/aidesk-telegram/webhook`: `telegramWebhook`; types `TelegramWebhook`, `TelegramWebhookOptions`
- `@n2ns/aidesk-telegram/alert`: `telegramAlert`
- `@n2ns/aidesk-telegram/migrations`: `TELEGRAM_MIGRATIONS` (the URL of the package's `migrations/` directory)
- `@n2ns/aidesk-telegram/migrations/0004_telegram.sql`, `@n2ns/aidesk-telegram/migrations/0005_telegram_inbound.sql`

## Testing

Run from the root of the [n2n-aidesk repository](https://github.com/n2ns/n2n-aidesk) after `npm ci` and `npm run build` (this package compiles against `@n2ns/aidesk-core`). The tests create temporary SQLite files and remove them:

```bash
npm run typecheck -w packages/aidesk-telegram   # src and test
npm test -w packages/aidesk-telegram
```

Tests cover Bot API splitting, multi-part progress resumption, location accuracy filtering, and call timeouts; startup configuration, duplicate-registration rejection, and locale-coverage validation; malformed webhook payload handling; store-before-forward human-mode retries; bigint agent message IDs; private-chat delivery retries, concurrent duplicates, `/close` against the current handoff, the webhook secret, anonymous admins, service messages, the retry sweep and updates being handled, and support-group agent update idempotency against a temporary SQLite database with the `@n2ns/aidesk-core` and `@n2ns/aidesk-telegram` migrations.

## License

[Apache-2.0](./LICENSE)
