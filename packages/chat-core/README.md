# `@n2ns/chat-core`

Site-agnostic AI customer support core: conversations and messages, an OpenAI-compatible LLM client, single-turn AI orchestration, human handoff, per-session serialization, idle handback, rate limits (Redis or in-process), contact extraction, events and the channel interfaces. It knows no platform and no HTTP framework: customer channels such as [`@n2ns/chat-web`](../chat-web) and staff desks such as [`@n2ns/chat-telegram`](../chat-telegram) plug in through `createChat()`.

## Installation

Requires Node.js 24 or later. Install the package together with its peer dependency `pg` (`^8.0.0`):

```bash
npm i @n2ns/chat-core pg
```

The package ships compiled ESM (`.js` and `.d.ts` in `dist/`) and its SQL migrations. Install `pg` once in the host application; linking the package from a local checkout (`file:` or `npm link`) resolves it from the checkout's own `node_modules` instead.

## Database Migrations

SQL files live in [`migrations/`](./migrations): [`migrations/0001_core.sql`](./migrations/0001_core.sql) (`chat_sessions` and `chat_messages`), [`migrations/0002_forward_rejected.sql`](./migrations/0002_forward_rejected.sql) (`chat_messages.forward_rejected_at`, used by human-mode delivery retries), [`migrations/0003_deliveries.sql`](./migrations/0003_deliveries.sql) (`chat_deliveries`, the delivery outbox) and [`migrations/0004_web_streams.sql`](./migrations/0004_web_streams.sql) (`chat_web_streams`, open web chat windows per process). Existing databases apply the newer files on top of the ones they have.

- **Built-in runner**: `await chat.migrate()` applies the files of `@n2ns/chat-core` and then those of every channel package the chat uses (for example `@n2ns/chat-telegram`) that are not yet recorded in `n2n_chat_migrations(package, name, applied_at)`, each file in its own transaction, under an advisory lock so processes starting together apply every file once. It returns the files it applied.
- **Your own migration tool**: a host that tracks migrations itself does not call `chat.migrate()` and applies the same files in the same order: the core's `migrations/` in numeric order first, then each channel package's `migrations/` in numeric order. Files are never edited after a release; changes come as new files.

## Integration

1. **Initialize the database**: `await chat.migrate()` after creating the chat, or apply the SQL files with your own migration tool (see Database Migrations).
2. **Create the chat**: call `createChat()` from `@n2ns/chat-core` once per site (see [`examples/minimal.ts`](./examples/minimal.ts) in the source repository for a complete, typechecked starter; `examples/` is not included in the npm tarball). There is no global runtime: everything belongs to the returned `Chat`, so one process can run several chats.
   - `db` (`ChatDb`): `createChatDb(pool)` from `@n2ns/chat-core` around the host's `pg.Pool` (a bare pool is accepted too). Use the same `createChatDb` value in the host's plugin hooks and other code that runs inside a turn: inside a session's serialized work its `query()` and `connect()` run on the connection holding the session lock (`release()` of that connection does nothing, so `BEGIN`/`COMMIT` stay on it), elsewhere it is the pool.
   - `redis` (`ChatRedis`, optional): Redis client exposing `isReady` and `withCommandOptions(...).eval(...)`. Without it, or while it is unavailable or errors, rate limits count in this process with the same minute and daily limits.
   - `llm` (`LlmClient`): Model client created via `createOpenAiClient()` from `@n2ns/chat-core` or a custom implementation.
   - `turn` (`TurnPlugin`): Site locale detection, rate-limit and contact rules, turn lifecycle hooks (`beforeModel`, `keepsPendingAction`, `modelRequest`, `selectCalls`, `finalize`, `failureNote`), and customer-facing notices. Every hook receives `turn.store`, the chat's storage functions (`addMessage`, `invalidateDraft`, `getSession`, ...); a hook that answers a turn itself stores messages through it. `turn.llm` is the chat's `LlmClient`, for hooks that make their own model requests (for example tool rounds).
     - `limitNotice(locale, rejection, settings)` must return a `LimitNotice` (`{ code: string; message: string }`). Use `code: "chat_rate_limit"` so `@n2ns/chat-widget` displays `message` directly on HTTP 429 responses.
     - `historyContent?(content, role)` (optional): Restores a stored message's text for model context and business logic (for example, stripping metadata appended by `formatStored`). Applies only to history loaded from the database, never to the current turn's message. Without it, content is used as stored.
     - `FinalReply.connecting` (optional): A site-specific text to tell the customer when the handoff this reply asks for starts, instead of `text.connecting`. It applies when a web customer is first asked for contact details: the text is kept with the pending handoff and sent once the customer answers. Without it, `text.connecting` in the pending handoff's locale is used.
   - `handoff` (`HandoffPlugin`, required with `agent`): Handoff topic label resolver (`handoffLabel(history, note, label, { sessionId, store })`) and staff-facing copy (including `staff.historyLine(role, content)` to format each transcript line, presence notices, and the optional `staff.deliveryFailed` notice for a reply that could not be delivered).
   - `agent` (optional; without it the chat is AI only: `requestHandoff` answers `unavailable`, a handoff the model asks for becomes a normal reply with one warning, and a failed turn answers 502 `The assistant is unavailable`): a factory `(chat) => AgentChannel` for the staff desk (`openThread`, `renameThread`, `post`, `postLocation`, optional `routes` and `purge`), such as `telegramAgent({ bot, supportChatId, webhook })` from `@n2ns/chat-telegram/agent`. A method that fails because the channel answered that nothing was posted (for example an API error response that rejected the request) throws an error with `notDelivered: true`; any other error, including one after part of the content was posted, counts as an unknown outcome. `isNotDelivered(err)` from `@n2ns/chat-core` reads the flag.
   - `customers` (optional): factories `(chat) => CustomerChannel` for the platforms customers write on, such as `webChannel()` from `@n2ns/chat-web`.
   - `retentionDays` (optional, default 365): the purge horizon.
   - `sessionLockTimeoutMs` (optional, default 120000): how long one session's serialized work may hold its lock (see Multiple processes).
   - `logger` (optional, default `console`): `{ error, warn }`.
   - `onEvent` (optional): receives events after the change they report is committed (see Events).
3. **Register the routes**: with Fastify, `await app.register(chat.fastify)` registers every channel's routes (for the web channel see its README) and starts the chat on Fastify `onReady` and stops it on `onClose`. Without Fastify, call `await chat.start()` and `await chat.stop()` yourself.
4. **Background jobs** (run by `chat.start()`):
   - The `LISTEN n2n_chat` connection that brings changes made by other processes to this process's SSE streams.
   - The idle handback sweep runs every minute (in one process at a time): human sessions of any channel in which neither side wrote for `idleMinutes` go back to the AI and their thread is told (`staff.presence.idle`).
   - The delivery outbox worker sends staff replies to customers (see Delivery Outbox).
   - Channels start their own jobs (for example the web channel's presence notices).
   - The purge runs at start and then daily (in one process at a time): it clears `shared_location` older than `retentionDays`, deletes older `chat_messages`, deletes empty `chat_sessions` inactive for that long, and runs every channel's `purge` (for example the Telegram update records).

## Events

`onEvent(event)` is called after the change is committed; a throwing or rejecting handler is logged and never affects the conversation:

- `session_created` (`sessionId`, `channel`, `locale`)
- `turn_completed` (`sessionId`, `channel`, `status`: `reply` / `forwarded` / `error`, `model`, `promptTokens`, `completionTokens`, `latencyMs`)
- `handoff_started` (`sessionId`, `channel`, `thread`, `source`), `handoff_closed` (`sessionId`), `handback_idle` (`sessionId`, `idleMinutes`, from the idle sweep)
- `agent_reply_delivered` (`sessionId`, `channel`, `messageId`), `delivery_failed` (`sessionId`, `channel`, `messageId`, `error`)
- `rate_limited` (`sessionId`, `channel`, `window`), `llm_error` (`sessionId`, `status` when the provider answered with an HTTP error)
- `inbound_failed` (`channel`, `updateId`, `error`): a channel gave up on an inbound update it stored but could not handle (for example the Telegram webhook after 24 hours of retries)

## Delivery Outbox

Every staff reply is written together with a row in `chat_deliveries` (one statement), and the worker of every running chat sends it through the session's customer channel (`CustomerChannel.deliver`):

- A session's messages go out in order: only its oldest pending row is taken; sessions never wait for each other (up to 4 deliveries at a time per process). A row taken by a process that dies is taken again after 5 minutes.
- `deliver` gets `progress.sentParts` and reports `progress.onPart(n)`, so a long message resumes after the parts already sent. A call that has not finished after 2 minutes is given up (`progress.signal` aborts) and the row is retried with backoff, well before its 5-minute lease would let another process take it.
- Errors are retried with backoff from 2 seconds doubling to 5 minutes, or after `DeliveryError.retryAfterSeconds` when the platform said so. A `DeliveryError` with `permanent: true`, or a row pending for 24 hours, becomes `failed`; the thread is told once with `HandoffPlugin.staff.deliveryFailed` (default: "The message was saved, but it could not be delivered to the customer.") and a `delivery_failed` event is sent. A delivered row sends `agent_reply_delivered`.

## Runtime Behavior and Limits

- **Multiple processes**: any number of API processes may run one site against one PostgreSQL database. Work on a session is serialized by an in-process queue and then a session lock (`pg_advisory_lock` on a connection from `db.connect()`, every query of the work running on it); changes reach SSE streams of other processes through `NOTIFY n2n_chat`; background jobs (idle handback, purge) run in one process at a time under `pg_try_advisory_lock`, each run bounded (2 minutes, the purge 30 minutes; past it the job is aborted and its connection destroyed, which releases the lock, and a lock whose unlock does not answer within 10 seconds is released the same way), and the outbox takes rows with `FOR UPDATE SKIP LOCKED`. Rate limits are shared only through Redis.
- **Pool size**: an AI turn holds its session connection while it waits for the model, so concurrent turns are limited by the pool: size `pg.Pool` `max` for the expected concurrent turns plus about 5 (the `LISTEN` connection, background jobs, plain queries), for example `max: 20` for up to about 15 concurrent turns. Requests beyond that wait for a connection. Plugin and host code that queries a bare pool while a session lock is held needs a second connection: when every connection holds a session lock, that work waits until `sessionLockTimeoutMs` and the turns fail with 502, so query through `createChatDb(pool)`, which runs such work on the locking connection. `createChat({ sessionLockTimeoutMs })` (default 120000) bounds how long one session's work may hold its lock; past it the connection is destroyed (which releases the lock) and the request answers 502 (`The session is busy`).
- **Customer messages** (`chat.customerMessage`): stored before they are forwarded in human mode. A `clientMessageId` makes retries safe: a delivered message is not forwarded again, a message the agent channel definitely did not post (`notDelivered: true`) is forwarded again without a second row, and an unknown outcome answers `code: "chat_delivery_unknown"` so the client resends under a new ID. The web protocol spells this out in `docs/protocol.md`.
- **Daily limits**: AI-mode messages (including location shares, on web, Telegram, or custom customer channels) count against the client and session daily limits by default; human-mode messages and replies to an active contact prompt only use the minute allowance. `TurnPlugin.countsTowardDailyLimit({ channel, content, place, language })` (optional) can keep a turn out of the daily limits (for example exempting Telegram location shares while still counting web ones); when the hook is omitted, every AI-mode turn counts.
- **Message IDs**: PostgreSQL stores bigint IDs. The JavaScript API returns numbers, so IDs must remain within the safe integer range.
- **Tool messages**: `ModelRequest.messages` may hold an assistant message with `tool_calls` (each `ToolCall` with the `id` the model gave it) and `role: "tool"` messages answering one call by `tool_call_id`; they are sent in OpenAI's format. Plain `user` and `assistant` text messages are sent unchanged.
- **Tool streaming**: Tool names and arguments are assembled by index, and each call keeps the `id` the stream gave it. At any finish reason (`tool_calls` or `stop`), or at `[DONE]` when the server sent no finish reason, a matching handoff emits one handoff event before the other calls.
- **Per-session ordering and mid-turn takeover**:
  - `chat.customerMessage`, `chat.requestHandoff`, `chat.agentReply` and `chat.closeHuman` serialize per session within the `Chat`.
  - Before invoking `plugin.finalize()` and atomically inside the conditional assistant `INSERT` (`addAssistantMessageIfAi`, locking the `chat_sessions` row with `SELECT id FROM chat_sessions WHERE id = $1 AND mode = 'ai' AND last_message_id = $userMessageId FOR UPDATE` so PostgreSQL `READ COMMITTED` re-evaluates both `mode = 'ai'` and `last_message_id` after any concurrent writer commits), `runAiTurn` checks whether the session has been externally taken over or received a newer message. Every path that inserts into `chat_messages` updates `chat_sessions.last_message_id` in the same statement. If a session cycles `ai -> human -> ai` in the database with no new messages and no in-process epoch change, returning the AI reply is accepted behavior. Short-circuit `beforeModel` replies and `keepOnAbort` replies perform the same mode check before returning (for `beforeModel`, messages already written by the plugin are kept and no `aborted` placeholder row is written; only the AI reply is withheld, and returning `{ result, userMessageId }` lets external takeover skip duplicate forwarding when `handoff()` already included `userMessageId` in its summary).
  - When an AI turn is superseded by an external takeover (or aborted mid-stream), an assistant row with `status: "aborted"` and `content: "(no text)"` is stored (excluded from `listRecentMessages` and `listPublicMessages`), and the AI reply is not returned to the customer:
    - If the session is currently in `human` mode and has a `handoff_thread`, the current turn's customer message (including location if present) is forwarded via `forwardToAgent` unless an external `handoff()` already included this turn's user message in its posted summary; `POST /chat` then responds with `200 {"mode":"human"}`. If `handoff_thread` is missing or forwarding fails, `POST /chat` logs the error and returns HTTP `502`.
    - If the session already returned to `ai` mode, `runAiTurn` returns `{ kind: "error", statusCode: 409, error: "The session mode changed" }` and `POST /chat` responds with HTTP `409`.
    - If the conditional assistant `INSERT` throws a database error while the session is still in `ai` mode, `POST /chat` returns HTTP `502` (`"The reply could not be saved"`) without returning the AI reply.
  - If saving assistant text after a self-initiated handoff fails, the caller receives HTTP 502 even though the session has switched to human mode.
  - When a turn initiates a handoff itself via the handoff tool with no assistant text and the customer already has contact information (or on channels that skip contact collection), the handoff succeeds cleanly without writing a placeholder assistant row and `POST /chat` responds with `200 {"mode":"human"}`. If a web customer has no contact information yet, the turn follows the normal `askContact` deferral flow and stays in `ai` mode.
- **Server-side history**: the model context (`TurnInput.messages`) of `chat.customerMessage` is built from PostgreSQL with these rules:
  - Loads up to the **19** most recent stored messages (`listRecentMessages(id, 19)`) plus the current `user` message (at most 20 messages total).
  - Excludes `assistant` rows whose `status` is not `'complete'` (drops `aborted` and `error` rows).
  - Maps stored `agent` rows to `role: "assistant"` in the model context.
  - When the plugin implements `historyContent(content, role)`, applies it to each historical message first (never to the current message).
  - Truncates each historical message `content` to **1000** characters.
  - Attaches `location` (`place`) only to the current message; when a location is sent, prior history is omitted (`[]`) and only the current message is passed.
  - `TurnInput.clientPreviousReply` is what the channel passes (the web channel: the request's `messages.at(-2)` when its role is `assistant`). It is a read-only hint for plugins that want stricter validation, for example rejecting a confirmation the visitor clicked under an outdated summary. It never reaches the model context or contact extraction, and plugins must never use it to authorize or bypass a check, because the client controls it.
  - Handoff summaries, labels and contact extraction use the most recent 100 stored messages in chronological order. Contact extraction uses customer messages, the saved contact and any current customer reply to the handoff prompt.
- **Default phone normalization limits**:
  - Built-in `normalizeGenericPhone` folds full-width digits and punctuation (`+`, `(`, `)`, `-`, `.`), accepts E.164 international numbers (`+` followed by 8-15 digits) and plain 8-15 digit numbers, and rejects single-dot decimals (such as GPS coordinates) and `NNNN-NNNN` / `NNNN NNNN` room ranges.
  - National formats without a country code (for example leading-zero local numbers) or non-ASCII numeral scripts require supplying `TurnPlugin.contact` (`normalizePhone`, `foldLocalDigits`, `isPhoneStartToken`).

## Building a Custom `AgentChannel`

Implement `openThread`, `renameThread`, `post` and `postLocation` (and optionally `routes` for the channel's webhook and `purge` for its own records), and pass a factory `(chat) => channel` as `createChat({ agent })`. When staff act, call:

- `chat.agentReply(thread, text, idempotencyKey?)`: stores the staff reply with its delivery row (reopening the session if it was with the AI) and updates presence; the outbox delivers it through the session's customer channel. A repeated `idempotencyKey` stores nothing (`{ kind: "duplicate" }`).
- `chat.closeHuman(thread)`: ends human support and tells open chat windows.

A method that fails because the channel answered that nothing was posted throws an error with `notDelivered: true`; any other error, including one after part of the content was posted, counts as an unknown outcome.

## Building a Custom `CustomerChannel`

A customer channel has an `id` (stored in `chat_sessions.channel`), `capabilities` (`presence`: the core calls its `presence` hooks `handedOver` / `agentReplied` / `handedBack`; `asksContactBeforeHandoff`: the core asks anonymous customers for contact details before a handoff), `deliver(target, message, progress)` for staff replies (throw `DeliveryError` with `permanent: true` when the platform refused for good), and optional `routes`, `start`/`stop` and `purge`. Its routes call:

- `chat.customerMessage({ channel, sessionId, locale, content, place?, clientMessageId?, rateKey, ip?, signal })`: rate limits, storage, forwarding in human mode or one AI turn. Results: `reply`, `forwarded`, `limited` (with the site's `notice`), `error` (with `statusCode` and, for unknown delivery, `code`) or `aborted`.
- `chat.requestHandoff({ channel, sessionId, locale, rateKey, note?, source? })`: `human`, `ask-contact` (with the stored `prompt`), `unavailable` (the chat has no `agent`: nothing is stored, the conversation stays with the AI), `limited` or `error`.

## Shutdown

`chat.stop()` (called on Fastify `onClose` when registered through `chat.fastify`) stops every channel (the web channel ends its open SSE responses), the idle sweep and the purge timer, and waits for in-flight work. It does not close the pool or Redis, which the host owns:

```ts
await app.close();   // stops the chat through its onClose hook
await pool.end();    // then close the PostgreSQL pool (and Redis client)
```

## Helpers (`@n2ns/chat-core/helpers`)

Optional pure functions and plugin factories so a host site can start with just a system prompt and override only what it needs (all helpers take their dependencies such as `llm` or `redis` as parameters):

- **`TRANSFER_TO_HUMAN_TOOL`**: standard parameterless `transfer_to_human` `ToolSpec`.
- **`createBasicTurnPlugin(options)`**: builds a complete `TurnPlugin` with built-in `en` and `zh` texts (every field overridable). Provide `system` (a string or async builder) to run full turns immediately.
  - **Custom `tools` require `finalize`**: if you pass non-empty `tools`, you must also pass a `finalize` handler; the default `finalize` ignores tool calls, so constructing with `tools` and no `finalize` throws an error.
  - **`handoffTool: false`**: disables both the transfer tool and reply-text handoff detection by default; pass `detectAnnouncedHandoff: true` explicitly if you still want text-based detection.
- **`createDefaultHandoffPlugin(options)`**: builds a `HandoffPlugin` with built-in `en` or `zh` staff copy where every field (`languageName`, `source`, `presence`, `handoffLabel`, etc.) can be overridden.
- **`announcesHandoff(text, locale?)` / `stripHandoffAnnouncement(text, locale?, extra?)`**: detects unambiguous transfer announcements (ignoring questions, conditionals, and negated transfer phrases) and strips them while keeping substantive lead text.
- **`formatStoredLocation(content, place?, locale?)` / `stripStoredLocation(stored)` / `mapLink(place)`**: formats a shared location with a Google Maps link and reverses it for model history.
- **`createScriptLanguageDetector(locales, customScripts?)` / `inLanguage(text, locale, customScripts?)` / `translateReply(llm, text, locale, signal, options?)`**: Unicode script-based language detection constrained to your configured `locales`, prose script validation, and translation fallback using the passed `LlmClient`.
- **`createCooldownAlert({ redis?, prefix, cooldownSeconds, send })`**: sends at most one alert per key per cooldown window, coordinating via Redis (with token-owned locks) when ready and falling back to an in-memory cooldown map otherwise.

## Exports

- `@n2ns/chat-core`: `createChat`, `createChatDb`, `createOpenAiClient`, `isNotDelivered`, `DeliveryError`, `DELIVERY_UNKNOWN`, `HANDOFF_UNAVAILABLE` and the public types
- `@n2ns/chat-core/contact`, `events`, `helpers`, `llm`, `queue`, `rate-limit`, `store`, `types`
- `@n2ns/chat-core/internal`: the internals of a `Chat` (`chatContext`, the session and job locks), the contract between the core and the n2n-chat channel packages only. It is not a public API: it may change in any release without notice or compatibility guarantees, so hosts and third-party code must not use it.
- `@n2ns/chat-core/migrations/0001_core.sql`, `0002_forward_rejected.sql`, `0003_deliveries.sql`, `0004_web_streams.sql`

## Testing

Run from the root of the [n2n-chat repository](https://github.com/n2ns/n2n-chat) after `npm ci`. The tests need an empty PostgreSQL database in `CHAT_CORE_TEST_DATABASE_URL` (they are skipped without it); the integration tests through the web routes live in `@n2ns/chat-web`:

```bash
npm run build -w packages/chat-core
npm run typecheck -w packages/chat-core   # the sources, examples and tests (after the build)
npm test -w packages/chat-core

# Full standalone integration test against an empty database
createdb chat_core_test
CHAT_CORE_TEST_DATABASE_URL="postgres:///chat_core_test?host=/var/run/postgresql" npm test -w packages/chat-core
dropdb chat_core_test
```

## License

[Apache-2.0](./LICENSE)
