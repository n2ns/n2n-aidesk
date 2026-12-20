# `@n2ns/aidesk-core`

Site-agnostic AI customer support core: conversations and messages, an OpenAI-compatible LLM client, single-turn AI orchestration, human handoff, per-session serialization, idle handback, in-memory rate limits, a limit on concurrent model requests, contact extraction, events and the channel interfaces. It knows no platform and no HTTP framework: customer channels such as [`@n2ns/aidesk-web`](../aidesk-web) and staff desks such as [`@n2ns/aidesk-telegram`](../aidesk-telegram) plug in through `createChat()`.

## Installation

Requires Node.js 24 or later (the storage uses Node's built-in `node:sqlite`):

```bash
npm i @n2ns/aidesk-core
```

The package ships compiled ESM (`.js` and `.d.ts` in `dist/`) and its SQL migrations.

## Database

Everything is stored in one SQLite file (Node's `node:sqlite`, WAL mode), given as `createChat({ databasePath })`; no database server is needed. Every storage function is one short transaction, and no transaction stays open while the model or a channel is awaited. Timestamps are stored as milliseconds since the Unix epoch and JSON values as text.

`createChat` creates and upgrades the schema. SQL files live in [`migrations/`](./migrations): [`migrations/0001_core.sql`](./migrations/0001_core.sql) (`chat_sessions` and `chat_messages`), [`migrations/0002_forward_rejected.sql`](./migrations/0002_forward_rejected.sql) (`chat_messages.forward_rejected_at`, used by human-mode delivery retries), [`migrations/0003_deliveries.sql`](./migrations/0003_deliveries.sql) (`chat_deliveries`, the delivery outbox), [`0006_site_events.sql`](./migrations/0006_site_events.sql) (signed site events), [`0007_tool_results.sql`](./migrations/0007_tool_results.sql) (retry results and the core migration ledger), [`0008_site_events_session.sql`](./migrations/0008_site_events_session.sql) (an index for pending events by session), [`0009_session_idle.sql`](./migrations/0009_session_idle.sql) (the optional session idle timeout), [`0010_pending_summary.sql`](./migrations/0010_pending_summary.sql) (pending replacement summaries), and [`0011_summary_progress.sql`](./migrations/0011_summary_progress.sql) (confirmed summary parts). Each file runs in a transaction with its migration record. Core files from 0007 use `aidesk_core_migrations` so sites can retain custom migration numbers already in use. Earlier files and channel migrations use `aidesk_migrations`. Adding Telegram later applies missing files 0004 and 0005. `PRAGMA user_version` records the highest number applied across both ledgers. Files are never edited after a release; changes come as new files numbered after the last one.

## Integration

1. **Create the chat**: call `createChat()` from `@n2ns/aidesk-core` once per site (see [`examples/minimal.ts`](./examples/minimal.ts) in the source repository for a complete, typechecked starter; `examples/` is not included in the npm tarball). There is no global runtime: everything belongs to the returned `Chat`, so one process can run several chats.
   - `databasePath`: the SQLite file (created with its directory when missing). The chat opens it and `chat.stop()` closes it.
   - `migrations` (optional): the migration directories of channel packages (see Database).
   - `llm` (`LlmClient`): Model client created via `createOpenAiClient()` from `@n2ns/aidesk-core` or a custom implementation.
   - `turn` (`TurnPlugin`): Site locale detection, rate-limit and contact rules, turn lifecycle hooks (`beforeModel`, `keepsPendingAction`, `modelRequest`, `selectCalls`, `finalize`, `failureNote`), and customer-facing notices. Every hook receives `turn.store`, the chat's storage functions (`addMessage`, `invalidateDraft`, `getSession`, ...); a hook that answers a turn itself stores messages through it. `turn.llm` is the chat's `LlmClient`, for hooks that make their own model requests (for example tool rounds). `beforeModel` may also return `{ state, withoutModel: true }`: the model is not asked, `finalize` gets an empty draft and gives the reply, and that reply is handled like a model's (the customer message and the reply are stored, the reply with model `server`, which the turn's `turn_completed` event names too; a handoff asks for contact details first where the channel needs them).
     - `settings(context?, signal?)` returns the `CoreChatSettings` (limits and idle minutes) of a turn. It is called once per customer message and per handoff request, before the rate limits, with the turn's context (the `ToolCallContext` site tools get); the object it returns reaches `turn.settings` and `limitNotice` of that turn and may carry more fields for the site's own hooks. The idle sweep calls it without a context for the configured default. Dynamic settings persist each turn’s `idleMinutes` for that session. Return `idleMinutesSource: "configured"` to restore the default or `idleMinutesSource: "fallback"` on a failed read to keep the last usable result. A plugin with `fixedSettings: true` clears saved overrides at startup.
     - `limitNotice(locale, rejection, settings)` must return a `LimitNotice` (`{ code: string; message: string }`). Use `code: "chat_rate_limit"` so `@n2ns/aidesk-widget` displays `message` directly on HTTP 429 responses.
     - `historyContent?(content, role)` (optional): Restores a stored message's text for model context and business logic (for example, stripping metadata appended by `formatStored`). Applies only to history loaded from the database, never to the current turn's message. Without it, content is used as stored.
     - `FinalReply.connecting` (optional): A site-specific text to tell the customer when the handoff this reply asks for starts, instead of `text.connecting`. It applies when a web customer is first asked for contact details: the text is kept with the pending handoff and sent once the customer answers. Without it, `text.connecting` in the pending handoff's locale is used. `text.withoutHandoffAnnouncement(text, locale, extra?)` takes it out of the reply that asks for contact details (`extra` holds it). `createBasicTurnPlugin` sets it from the tools' `connecting` hint (the last one of the turn).
   - `handoff` (`HandoffPlugin`, required with `agent`): Handoff topic label resolver (`handoffLabel(history, note, label, { sessionId, store })`) and staff-facing copy (including `staff.historyLine(role, content)` to format each transcript line, presence notices, and the optional `staff.deliveryFailed` notice for a reply that could not be delivered).
   - `agent` (optional; without it the chat is AI only: `requestHandoff` answers `unavailable`, a handoff the model asks for becomes a normal reply with one warning, and a failed turn answers 502 `The assistant is unavailable`): a factory `(chat) => AgentChannel` for the staff desk (`openThread`, `renameThread`, `post`, `postLocation`, optional `prepareThreads`, `acceptsThread`, `routes` and `purge`), such as `telegramAgent({ bot, supportChatId, webhook })` from `@n2ns/aidesk-telegram/agent`. A method that fails because the channel answered that nothing was posted (for example an API error response that rejected the request) throws an error with `notDelivered: true`; any other error, including one after part of the content was posted, counts as an unknown outcome. `isNotDelivered(err)` from `@n2ns/aidesk-core` reads the flag.
   - `customers` (optional): factories `(chat) => CustomerChannel` for the platforms customers write on, such as `webChannel()` from `@n2ns/aidesk-web`.
   - `retentionDays` (optional, default 365): the purge horizon.
   - `maxConcurrentModelRequests` (optional, default 4): the most model requests (streams and JSON requests, those of plugin hooks through `turn.llm` included) running at once; the others wait their turn, first come first served. A stream holds its place until it ends or is closed.
   - `sessionLockTimeoutMs` (optional, default 120000): how long one session's serialized work may take (see Runtime Behavior and Limits).
   - `logger` (optional, default `console`): `{ error, warn }`.
   - `siteEvents` (optional): `{ url, secret }` to send the site events (see Site Events).
   - `onEvent` (optional): receives events after the change they report is committed (see Events).
2. **Register the routes**: with Fastify, `await app.register(chat.fastify)` registers every channel's routes (for the web channel see its README) and starts the chat on Fastify `onReady` and stops it on `onClose`. Without Fastify, call `await chat.start()` and `await chat.stop()` yourself.
3. **Background jobs** (run by `chat.start()`):
   - Starting without an agent returns existing human conversations to AI and keeps their thread IDs.
   - The idle handback sweep runs every minute: human sessions of any channel in which neither side wrote for `idleMinutes` go back to the AI and their thread is told (`staff.presence.idle`).
   - The delivery outbox worker sends staff replies to customers (see Delivery Outbox).
   - Channels start their own jobs (for example the web channel's presence notices).
   - The purge runs at start and then daily: it clears `shared_location` older than `retentionDays`, deletes older `chat_messages`, deletes empty `chat_sessions` inactive for that long, and runs every channel's `purge` (for example the Telegram update records).

## Events

`onEvent(event)` is called after the change is committed; a throwing or rejecting handler is logged and never affects the conversation:

- `session_created` (`sessionId`, `channel`, `locale`)
- `turn_completed` (`sessionId`, `channel`, `status`: `reply` / `forwarded` / `error`, `model`, `promptTokens`, `completionTokens`, `latencyMs`)
- `handoff_started` (`sessionId`, `channel`, `thread`, `source`), `handoff_thread_changed` (`sessionId`, `channel`, `thread`), `handoff_closed` (`sessionId`, plus `reason: "disabled"` when restarting without a staff desk or `reason: "unreachable"` for a thread the desk cannot use), `handback_idle` (`sessionId`, `idleMinutes`, from the idle sweep)
- `agent_reply_delivered` (`sessionId`, `channel`, `messageId`), `delivery_failed` (`sessionId`, `channel`, `messageId`, `error`)
- `rate_limited` (`sessionId`, `channel`, `window`), `llm_error` (`sessionId`, `status` when the provider answered with an HTTP error)
- `inbound_failed` (`channel`, `updateId`, `error`): a channel gave up on an inbound update it stored but could not handle (for example the Telegram webhook after 24 hours of retries)

## Site Events

`createChat` rejects event URLs containing a username or password. It requires HTTPS except for HTTP on loopback (`localhost`, `127.0.0.0/8` or `::1`). Redirects are treated as delivery failures. With `createChat({ siteEvents: { url, secret } })`, the site gets a JSON `POST` for `session_started` (with `locale`), `handoff_started` (with `thread` and `source`, including `source: "staff"` when a staff reply reopens a conversation), `handoff_thread_changed` (with the new `thread` as soon as a replacement is bound, before posting its summary) and `handoff_closed` (with `reason`: `staff` for `/close`, `disabled` when restarting without a staff desk, `unreachable` for a thread the desk cannot use, `idle` with `idleMinutes` for an idle handback). Every body has `id` (unique, for deduplication), `type`, `sessionId`, `channel` and `at` (ISO time).

- Each event is stored in `chat_site_events` in the same SQLite transaction as the session change. A failed insert rolls back the local change. External actions such as posting a handoff summary cannot be rolled back. The worker sends events in order within each session and can send for four sessions concurrently. Retry backoff holds only later events of that session. A restart resumes pending events.
- The `X-N2n-Signature` header is `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>" with the secret>` (`signSiteEvent` from `@n2ns/aidesk-core` computes it); the site should recompute it and reject a `t` older than 5 minutes.
- Any answer other than 2xx, or no answer within 15 seconds, is retried from 2 seconds doubling to 5 minutes; an event still failing after 24 hours is given up (`status = 'failed'`, logged). The events are purged with the conversations after `retentionDays`.

## Delivery Outbox

Every staff reply is written together with a row in `chat_deliveries` (one transaction), and the chat's worker sends it through the session's customer channel (`CustomerChannel.deliver`):

- The worker is a background task of the process. A session's messages go out in order: one row of a session at a time, its oldest pending row first; sessions never wait for each other (up to 4 deliveries at a time). The rows stay in the database, so after a restart the worker continues with the rows still pending.
- `deliver` gets `progress.sentParts` and reports `progress.onPart(n)`, so a long message resumes after the parts already sent. A call that has not finished after 2 minutes is given up (`progress.signal` aborts) and the row is retried with backoff; parts a given-up call still reports are not recorded.
- Errors are retried with backoff from 2 seconds doubling to 5 minutes, or after `DeliveryError.retryAfterSeconds` when the platform said so. A `DeliveryError` with `permanent: true`, or a row pending for 24 hours, becomes `failed`; the thread is told once with `HandoffPlugin.staff.deliveryFailed` (default: "The message was saved, but it could not be delivered to the customer.") and a `delivery_failed` event is sent. A delivered row sends `agent_reply_delivered`.

## Runtime Behavior and Limits

- **One process**: one chat runs in one process on its own SQLite file. Work on a session is serialized by an in-process queue, rate-limit counters are kept in memory (a restart resets them; at most 10,000 keys, and when they are full the expired keys go first, then the least recently used ones, so new clients are never shut out), and no shared service such as Redis is needed; background jobs (idle handback, purge) never overlap themselves, each run bounded (2 minutes, the purge 30 minutes; past it the job is aborted). `createChat({ sessionLockTimeoutMs })` (default 120000) bounds how long one session's work may take; past it the work is aborted, the session's next work may start and the request answers 502 (`The session is busy`). A timed-out turn skips the late assistant placeholder so it cannot invalidate the next reply. The idle sweep skips sessions with running or queued work.
- **Customer messages** (`chat.customerMessage`): stored before they are forwarded in human mode. A `clientMessageId` deduplicates forwarding to staff. An AI retry starts a new turn. With the standard turn plugin, successful model-requested tool results are saved in SQLite by session, message ID, tool name and JSON arguments. A retry reuses a matching result, including its hints, until the reply or forwarding succeeds or the result expires 10 minutes after storage. Retries do not extend this period. The regular purge removes expired rows independently of `retentionDays`. A site write whose result never reached storage still needs site-side deduplication. For messages to staff, a delivered message is not forwarded again, a message the agent channel definitely did not post (`notDelivered: true`) is forwarded again without a second row, and an unknown outcome answers `code: "chat_delivery_unknown"` so the client resends under a new ID. The web protocol spells this out in `docs/protocol.md`.
- **Daily limits**: AI-mode messages (including location shares, on web, Telegram, or custom customer channels) count against the client and session daily limits by default; human-mode messages and replies to an active contact prompt only use the minute allowance. `TurnPlugin.countsTowardDailyLimit({ channel, content, place, language })` (optional) can keep a turn out of the daily limits (for example exempting Telegram location shares while still counting web ones); when the hook is omitted, every AI-mode turn counts.
- **Message IDs**: SQLite stores 64-bit integer IDs. The JavaScript API returns numbers, so IDs must remain within the safe integer range.
- **Tool messages**: `ModelRequest.messages` may hold an assistant message with `tool_calls` (each `ToolCall` with the `id` the model gave it) and `role: "tool"` messages answering one call by `tool_call_id`; they are sent in OpenAI's format. Plain `user` and `assistant` text messages are sent unchanged.
- **Tool streaming**: Tool names and arguments are assembled by index, and each call keeps the `id` the stream gave it. At any finish reason (`tool_calls` or `stop`), or at `[DONE]` when the server sent no finish reason, a matching handoff emits one handoff event before the other calls.
- **Per-session ordering and mid-turn takeover**:
  - `chat.customerMessage`, `chat.requestHandoff`, `chat.agentReply` and `chat.closeHuman` serialize per session within the `Chat`.
  - Before invoking `plugin.finalize()` and inside the transaction of the conditional assistant `INSERT` (`addAssistantMessageIfAi` checks `mode = 'ai' AND last_message_id = <the turn's user message>` and inserts in one transaction), `runAiTurn` checks whether the session has been externally taken over or received a newer message. Every path that inserts into `chat_messages` updates `chat_sessions.last_message_id` in the same transaction. If a session cycles `ai -> human -> ai` in the database with no new messages and no in-process epoch change, returning the AI reply is accepted behavior. Short-circuit `beforeModel` replies and `keepOnAbort` replies perform the same mode check before returning (for `beforeModel`, messages already written by the plugin are kept and no `aborted` placeholder row is written; only the AI reply is withheld, and returning `{ result, userMessageId }` lets external takeover skip duplicate forwarding when `handoff()` already included `userMessageId` in its summary).
  - When an AI turn is superseded by an external takeover (or aborted mid-stream before the session timeout), an assistant row with `status: "aborted"` and `content: "(no text)"` is stored (excluded from `listRecentMessages` and `listPublicMessages`), and the AI reply is not returned to the customer:
    - If the session is currently in `human` mode and has a `handoff_thread`, the current turn's customer message (including location if present) is forwarded via `forwardToAgent` unless an external `handoff()` already included this turn's user message in its posted summary; `POST /chat` then responds with `200 {"mode":"human"}`. If `handoff_thread` is missing or forwarding fails, `POST /chat` logs the error and returns HTTP `502`.
    - If the session already returned to `ai` mode, `runAiTurn` returns `{ kind: "error", statusCode: 409, error: "The session mode changed" }` and `POST /chat` responds with HTTP `409`.
    - If the conditional assistant `INSERT` throws a database error while the session is still in `ai` mode, `POST /chat` returns HTTP `502` (`"The reply could not be saved"`) without returning the AI reply.
  - If saving assistant text after a self-initiated handoff fails, the caller receives HTTP 502 even though the session has switched to human mode.
  - When a turn initiates a handoff itself via the handoff tool with no assistant text and the customer already has contact information (or on channels that skip contact collection), the handoff succeeds cleanly without writing a placeholder assistant row and `POST /chat` responds with `200 {"mode":"human"}`. If a web customer has no contact information yet, the turn follows the normal `askContact` deferral flow and stays in `ai` mode.
- **Server-side history**: the model context (`TurnInput.messages`) of `chat.customerMessage` is built from the stored messages with these rules:
  - Loads up to the **19** most recent stored messages (`listRecentMessages(id, 19)`) plus the current `user` message (at most 20 messages total).
  - Excludes `assistant` rows whose `status` is not `'complete'` (drops `aborted` and `error` rows).
  - Maps stored `agent` rows to `role: "assistant"` in the model context.
  - When the plugin implements `historyContent(content, role)`, applies it to each historical message first (never to the current message).
  - Truncates each historical message `content` to **1000** characters.
  - A shared location (`place`) belongs only to the current message: the model gets that message in its stored form (`TurnPlugin.formatStored`, the words with the place as text, for example its map link), the place is stored with the message and kept as the session's `shared_location` (which tools get in their call context), and prior history is omitted (`[]`).
  - `TurnInput.sessionLocale` (optional) is the conversation's language before this message, on channels where the language follows the messages (`@n2ns/aidesk-telegram` passes the stored language, or the customer's app language for a new conversation); the web channel leaves it unset, its `siteLocale` being the page's language.
  - A tool result's `clearPlace: true` (and that of `beforeTurn` or `afterTurn` in `createBasicTurnPlugin`) forgets the conversation's shared location at once (`store.clearSharedLocation`), so later turns and tool calls no longer get it; the tool's other hints do not affect it.
  - `TurnInput.clientPreviousReply` is what the channel passes (the web channel: the request's `messages.at(-2)` when its role is `assistant`). It is a read-only hint for plugins that want stricter validation, for example rejecting a confirmation the visitor clicked under an outdated summary. It never reaches the model context or contact extraction, and plugins must never use it to authorize or bypass a check, because the client controls it.
  - Handoff summaries, labels and contact extraction use the most recent 100 stored messages in chronological order. Contact extraction uses customer messages, the saved contact and any current customer reply to the handoff prompt.
- **Default phone normalization limits**:
  - Built-in `normalizeGenericPhone` folds full-width digits and punctuation (`+`, `(`, `)`, `-`, `.`), accepts E.164 international numbers (`+` followed by 8-15 digits) and plain 8-15 digit numbers, and rejects single-dot decimals (such as GPS coordinates) and `NNNN-NNNN` / `NNNN NNNN` room ranges.
  - National formats without a country code (for example leading-zero local numbers) or non-ASCII numeral scripts require supplying `TurnPlugin.contact` (`normalizePhone`, `foldLocalDigits`, `isPhoneStartToken`). `createPhoneRules({ countryCode, trunkPrefix?, digitSets? })` from `@n2ns/aidesk-core` builds them for one country: national numbers starting with the trunk prefix (or with the country code without `+`) are read as that country's numbers and keyed in international form, and the digits of each extra set (listed from zero to nine, for example Khmer) are read as 0-9.

## Building a Custom `AgentChannel`

Implement `openThread`, `renameThread`, `post` and `postLocation` (and optionally `routes` for the channel's webhook and `purge` for its own records), and pass a factory `(chat) => channel` as `createChat({ agent })`. At startup the optional synchronous `prepareThreads()` runs before the idle sweep. If the channel implements `acceptsThread(thread)`, human sessions with missing or rejected threads return to AI. A later handoff opens a new thread if the previous one is rejected. A channel can recognize deleted topics with `isThreadMissing(error)` and reset pending sends with `prepareThreadReplacement(sessionId)` before posting the new summary. Staff operations on rejected threads return `unknown-thread`. When staff act, call:

- `chat.agentReply(thread, text, idempotencyKey?)`: stores the staff reply with its delivery row (reopening the session if it was with the AI) and updates presence; the outbox delivers it through the session's customer channel. A repeated `idempotencyKey` stores nothing (`{ kind: "duplicate" }`).
- `chat.closeHuman(thread)`: ends human support and tells open chat windows.

A method that fails because the channel answered that nothing was posted throws an error with `notDelivered: true`; any other error, including one after part of the content was posted, counts as an unknown outcome.

## Building a Custom `CustomerChannel`

A customer channel has an `id` (stored in `chat_sessions.channel`), `capabilities` (`presence`: the core calls its `presence` hooks `handedOver` / `agentReplied` / `handedBack`; `asksContactBeforeHandoff`: the core asks anonymous customers for contact details before a handoff), `deliver(target, message, progress)` for staff replies (throw `DeliveryError` with `permanent: true` when the platform refused for good), and optional `routes`, `start`/`stop` and `purge`. Its routes call:

- `chat.customerMessage({ channel, sessionId, locale, content, place?, clientMessageId?, rateKey, ip?, signal })`: rate limits, storage, forwarding in human mode or one AI turn. Results: `reply`, `forwarded`, `limited` (with the site's `notice`), `error` (with `statusCode` and, for unknown delivery, `code`) or `aborted`.
- `chat.requestHandoff({ channel, sessionId, locale, rateKey, note?, source? })`: `human`, `ask-contact` (with the stored `prompt`), `unavailable` (the chat has no `agent`: nothing is stored, the conversation stays with the AI), `limited` or `error`.

## Shutdown

`chat.stop()` (called on Fastify `onClose` when registered through `chat.fastify`) stops every channel (the web channel ends its open SSE responses), the idle sweep and the purge timer, waits for in-flight and queued session work within its time limits and closes the database. Fastify closes channel routes before the chat, so channel retries can finish with the database open. A stopped chat cannot be started again:

```ts
await app.close();   // stops the chat (and closes its database) through its onClose hook
```

## Helpers (`@n2ns/aidesk-core/helpers`)

Optional pure functions and plugin factories so a host site can start with just a system prompt and override only what it needs (all helpers take their dependencies such as `llm` or `redis` as parameters):

- **`TRANSFER_TO_HUMAN_TOOL`**: standard parameterless `transfer_to_human` `ToolSpec`.
- **`createBasicTurnPlugin(options)`**: builds a complete `TurnPlugin` with built-in `en` and `zh` texts (every field overridable). `text` replaces them per locale: `connecting`, `askContact`, `toolError`, `minuteLimit` and `dayLimit` (the default `limitNotice`), `failureNote`, and `locationAccuracy` (the note after a shared location, with `{meters}`, used by the default `formatStored` and stripped again by the default `historyContent`). Provide `system` (a string or async builder) to run full turns immediately. `settings` is fixed settings, or a function `(context?, signal?)` returning each turn's settings (see `TurnPlugin.settings`). `toolError(turn)` (optional) gives the reply of a turn whose tool round failed and the model gave no text; `undefined` uses `text.toolError`.
  - `beforeTurn(turn)` (optional) is asked for each customer message before the model (before `options.beforeModel`): `{ reply, ...hints }` answers the turn without the model (`withoutModel`), its `TurnHints` (the hints of a `ToolResult`: `action`, `staffNote`, `handoffLabel`, `handoff`, `connecting`) applied as a tool's; no `reply` (or `undefined`) lets the model answer. Its `clearPlace` applies with or without a reply, before the model runs. Later tool calls in the same turn no longer receive the location. A `language` (one of `locales`) becomes `turn.language` for the rest of the turn (the reply's language check, the contact question, the connecting text, the context of later tool calls) and the conversation's stored language (`store.setSessionLocale`; the next Telegram message starts from it, and the records show it). If it throws or returns a language outside `locales`, the error is logged and the turn answers with the `toolError` text.
  - `afterTurn(turn, { reply, handoff, toolCalls })` (optional) is asked by the default `finalize` with the turn's final reply, before it is sent (not for turns `beforeTurn` answered). `toolCalls` (`TurnToolCall[]`) are the site tool calls of the turn in order: `name`, `arguments` (parsed, or the raw text when it is not JSON) and `result` (the text the model got, an error text for a call that was not made). With a `reply`, the site has the last word on the turn: the reply replaces the text, only its own hints count (the tools' `action`, `staffNote`, `handoffLabel` and `connecting` are dropped), and the turn hands over only if it gives `handoff: true` (a handoff the model asked for, announced or fell back to is cancelled). Without a `reply`, its hints are merged with the tools' (the last one wins; `handoff: true` hands over). When it throws, the turn fails (`failureNote`, a handoff) and the error is logged.
  - Errors thrown by `beforeTurn` and `afterTurn` are logged as they are, so their messages must hold nothing secret.
  - `beforeTurn` and `afterTurn` work with the default `finalize` only: passing either together with a custom `finalize` throws at construction.
  - **Custom `tools` require `finalize`**: if you pass non-empty `tools`, you must also pass a `finalize` handler; the default `finalize` ignores tool calls, so constructing with `tools` and no `finalize` throws an error.
  - **`handoffTool: false`**: disables both the transfer tool and reply-text handoff detection by default; pass `detectAnnouncedHandoff: true` explicitly if you still want text-based detection.
- **`createDefaultHandoffPlugin(options)`**: builds a `HandoffPlugin` with built-in `en` or `zh` staff copy where every field (`languageName`, `source`, `presence`, `handoffLabel`, etc.) can be overridden.
- **`announcesHandoff(text, locale?)` / `stripHandoffAnnouncement(text, locale?, extra?)`**: detects unambiguous transfer announcements (ignoring questions, conditionals, and negated transfer phrases) and strips them while keeping substantive lead text.
- **`formatStoredLocation(content, place?, locale?, formats?)` / `stripStoredLocation(stored, formats?)` / `accuracyNote(accuracy, locale?, formats?)` / `mapLink(place)`**: formats a shared location with its accuracy note and a Google Maps link, and reverses it for model history; `formats` gives the accuracy note per locale (`{meters}` being the accuracy), other locales use the built-in English or Chinese one.
- **`createScriptLanguageDetector(locales, customScripts?)` / `inLanguage(text, locale, customScripts?)` / `translateReply(llm, text, locale, signal, options?)`**: Unicode script-based language detection constrained to your configured `locales`, prose script validation, and translation fallback using the passed `LlmClient`.
- **`createCooldownAlert({ redis?, prefix, cooldownSeconds, send })`**: sends at most one alert per key per cooldown window, coordinating via Redis (with token-owned locks) when ready and falling back to an in-memory cooldown map otherwise.

## Exports

- `@n2ns/aidesk-core`: `createChat`, `createOpenAiClient`, `isNotDelivered`, `DeliveryError`, `DELIVERY_UNKNOWN`, `HANDOFF_UNAVAILABLE` and the public types
- `@n2ns/aidesk-core/contact`, `events`, `helpers`, `llm`, `queue`, `rate-limit`, `store`, `types`
- `@n2ns/aidesk-core/internal`: the internals of a `Chat` (`chatContext`, `withTimeLimit`), the contract between the core and the n2n-aidesk channel packages only. It is not a public API: it may change in any release without notice or compatibility guarantees, so hosts and third-party code must not use it.
- `@n2ns/aidesk-core/migrations/0001_core.sql`, `0002_forward_rejected.sql`, `0003_deliveries.sql`, `0006_site_events.sql`, `0007_tool_results.sql`, `0008_site_events_session.sql`, `0009_session_idle.sql`, `0010_pending_summary.sql`, `0011_summary_progress.sql`

## Testing

Run from the root of the [n2n-aidesk repository](https://github.com/n2ns/n2n-aidesk) after `npm ci`. The tests create temporary SQLite files and remove them; the integration tests through the web routes live in `@n2ns/aidesk-web`:

```bash
npm run build -w packages/aidesk-core
npm run typecheck -w packages/aidesk-core   # the sources, examples and tests (after the build)
npm test -w packages/aidesk-core
```

## License

[Apache-2.0](./LICENSE)
