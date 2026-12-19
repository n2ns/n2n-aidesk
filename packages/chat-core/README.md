# `@n2ns/chat-core`

Site-agnostic AI customer support core providing session and message storage, an OpenAI-compatible LLM client, single-turn AI orchestration, human handoff orchestration, per-session serialization, web presence and idle handback, Redis rate limiting, contact extraction, and Fastify chat/SSE routes.

## Installation

Requires Node.js 24 or later. Install the package together with its peer dependencies `fastify` (`^5.0.0`) and `pg` (`^8.0.0`):

```bash
npm i @n2ns/chat-core fastify pg
```

The package ships compiled ESM (`.js` and `.d.ts` in `dist/`) and its SQL migrations. Install `fastify` and `pg` once in the host application; linking the package from a local checkout (`file:` or `npm link`) resolves them from the checkout's own `node_modules` instead and can produce conflicting `fastify` type declarations.

## Database Migrations

SQL files live in [`migrations/`](./migrations): [`migrations/0001_core.sql`](./migrations/0001_core.sql) (`chat_sessions` and `chat_messages`) and [`migrations/0002_forward_rejected.sql`](./migrations/0002_forward_rejected.sql) (`chat_messages.forward_rejected_at`, used by human-mode delivery retries). Existing databases apply `0002` on top of `0001`.

- **New databases**: apply every file in `migrations/` in ascending numeric order.
- **No built-in runner**: this package does not ship a migration runner. Your host application's migration tool is responsible for executing and tracking which migration files have been applied.

## Integration

1. **Initialize the database**: apply `migrations/0001_core.sql` (and any subsequent numbered migrations).
2. **Register the runtime**: call `setChatRuntime()` from `@n2ns/chat-core/runtime` once at startup with all 6 required components (see [`examples/minimal.ts`](./examples/minimal.ts) in the source repository for a complete, typechecked starter; note `examples/` is kept in the repository only and is not included in the npm tarball):
   - `db` (`ChatDb`): PostgreSQL pool or client exposing `query(text, values)`.
   - `redis` (`ChatRedis`): Redis client exposing `isReady` and `withCommandOptions(...).eval(...)`, used by `@n2ns/chat-core/rate-limit`. When Redis is unavailable or returns an error, `admitChatRequest()` falls back to a per-process in-memory counter enforcing the same minute and daily limits.
   - `llm` (`LlmClient`): Model client created via `createOpenAiClient()` from `@n2ns/chat-core/llm` or a custom implementation.
   - `turn` (`TurnPlugin`): Site locale detection, rate-limit and contact rules, turn lifecycle hooks (`beforeModel`, `keepsPendingAction`, `modelRequest`, `selectCalls`, `finalize`, `failureNote`), and customer-facing notices.
     - `limitNotice(locale, rejection, settings)` must return a `LimitNotice` (`{ code: string; message: string }`). Use `code: "chat_rate_limit"` so `@n2ns/chat-widget` displays `message` directly on HTTP 429 responses.
     - `historyContent?(content, role)` (optional): Restores a stored message's text for model context and business logic (for example, stripping metadata appended by `formatStored`). Applies only to history loaded from the database, never to the current turn's message. Without it, content is used as stored.
     - `FinalReply.connecting` (optional): A site-specific text to tell the customer when the handoff this reply asks for starts, instead of `text.connecting`. It applies when a web customer is first asked for contact details: the text is kept with the pending handoff and sent once the customer answers. Without it, `text.connecting` in the pending handoff's locale is used.
   - `handoff` (`HandoffPlugin`): Handoff topic label resolver and staff-facing copy (including `staff.historyLine(role, content)` to format each transcript line and presence notices).
   - `channel` (`HandoffChannel`): Handoff channel implementation (`openThread`, `renameThread`, `post`, `postLocation`), such as `telegramChannel` from `@n2ns/chat-telegram/channel`. A method that fails because the channel answered that nothing was posted (for example an API error response that rejected the request) throws an error with `notDelivered: true`; any other error, including one after part of the content was posted, counts as an unknown outcome. `isNotDelivered(err)` from `@n2ns/chat-core/handoff` reads the flag.
3. **Configure Fastify prerequisites**:
   - Register `@fastify/cors` so cross-origin browsers can call the chat routes and SSE streams inherit CORS headers.
   - Register `@fastify/rate-limit` so the per-route rate limit on `GET /chat/:sessionId/messages` (`30/min`) is enforced.
   - Set `trustProxy` on Fastify when running behind a reverse proxy so `request.ip` reflects the real visitor IP for rate limiting and `chat_sessions.ip`.
   - Register `chatRoutes` from `@n2ns/chat-core/routes` (optional `{ maxStreamsPerSession }`, default 3).
4. **Start background jobs**:
   - Call `startPresence(logger)` from `@n2ns/chat-core/presence` to sweep idle human sessions back to AI and watch open web sessions. Offline notices update `chat_sessions.away_notice` only after the channel post succeeds so failed posts retry on the next sweep without duplicating delivered notices.
   - Call `purgeChat()` from `@n2ns/chat-core/store` on startup and on a daily schedule. `purgeChat()` retains data for **365 days**: it clears `shared_location` older than 365 days, deletes `chat_messages` older than 365 days, and deletes empty `chat_sessions` inactive for 365 days.

## Runtime Behavior and Limits

- **Single process only**: per-session serialization (`queue.ts`), SSE pub/sub (`events.ts`), active SSE stream tracking (`routes.ts`), and presence timers (`presence.ts`) live in memory. Run a single API process per site. Calling `setChatRuntime` again with the same object is safe. Passing a different object throws.
- **Message IDs**: PostgreSQL stores bigint IDs. The JavaScript API returns numbers, so IDs must remain within the safe integer range.
- **Human-mode web delivery**: `POST /chat` stores the message before forwarding it. Clients can supply a top-level `clientMessageId` (1-128 characters). Use a distinct ID per message within the session and reuse it only on retries. A confirmed retry returns HTTP 200 with the current session mode. This also covers messages that start a handoff. When forwarding fails, the outcome decides what a retry with the same ID does:
  - **Not delivered**: the channel threw an error with `notDelivered: true` (see `HandoffChannel` below). `POST /chat` returns HTTP 502, and a retry forwards the stored message again without storing a second row (or only confirms it when a later handoff summary already showed it to staff). If the session has left human mode by the retry, the stored message keeps no ID and the retry is handled as a new message.
  - **Unknown**: any other error (timeout, network failure, a partly posted message, or an unconfirmed delivery). `POST /chat` returns HTTP 502 with `{ "error": "...", "code": "chat_delivery_unknown" }`, and every retry with that ID gets the same answer without forwarding. Send the retry under a new `clientMessageId` (`@n2ns/chat-widget` does); staff may then receive the message twice. A crash after storage also leaves the outcome unknown even if staff received it.
  - A failed insert before forwarding returns HTTP 502 without a code; nothing was stored. Without an ID, retries are separate messages. This key does not deduplicate AI turns.
- **Daily limits**: AI-mode web messages including location shares count against the IP and session daily limits. Human-mode messages and replies to active handoff contact prompts only consume the minute allowance. A plugin can keep other web turns out of the daily limits with the optional `TurnPlugin.countsTowardDailyLimit({ content, place, language })`: it is called for each turn that would count, `place` is set for a location share, and returning `false` leaves only the minute allowance (for example, `(input) => !input.place` to stop counting location shares). Without the hook every such turn counts.
- **SSE limits**: Each session can open three event streams by default; set another limit with `app.register(chatRoutes, { maxStreamsPerSession })`. Additional connections receive HTTP 429. Catch-up reads up to 100 agent messages per page, resuming after the last ID. A stream closes if a write fails to drain within one second, a live write arrives during backpressure, or more than 100 live events queue during catch-up. Reconnect with `Last-Event-ID` or `?after=` to resume.
- **Tool streaming**: Tool names and arguments are assembled by index. At any finish reason (`tool_calls` or `stop`), or at `[DONE]` when the server sent no finish reason, a matching handoff emits one handoff event before the other calls.
- **Per-session ordering and mid-turn takeover**:
  - `POST /chat` and `POST /chat/handoff` serialize per `sessionId` via `runSerially(sessionId, fn)` from `@n2ns/chat-core/queue`. Adapters handling the same session should also use `runSerially`. **Call `runSerially` only at outer entry points** (HTTP routes or adapter handlers); never nest `runSerially` for the same `sessionId`, as a nested call waits forever.
  - Before invoking `plugin.finalize()` and atomically inside the conditional assistant `INSERT` (`addAssistantMessageIfAi`, locking the `chat_sessions` row with `SELECT id FROM chat_sessions WHERE id = $1 AND mode = 'ai' AND last_message_id = $userMessageId FOR UPDATE` so PostgreSQL `READ COMMITTED` re-evaluates both `mode = 'ai'` and `last_message_id` after any concurrent writer commits), `runAiTurn` checks whether the session has been externally taken over or received a newer message. Every path that inserts into `chat_messages` updates `chat_sessions.last_message_id` in the same statement. If a session cycles `ai -> human -> ai` in the database with no new messages and no in-process epoch change, returning the AI reply is accepted behavior. Short-circuit `beforeModel` replies and `keepOnAbort` replies perform the same mode check before returning (for `beforeModel`, messages already written by the plugin are kept and no `aborted` placeholder row is written; only the AI reply is withheld, and returning `{ result, userMessageId }` lets external takeover skip duplicate forwarding when `handoff()` already included `userMessageId` in its summary).
  - When an AI turn is superseded by an external takeover (or aborted mid-stream), an assistant row with `status: "aborted"` and `content: "(no text)"` is stored (excluded from `listRecentMessages` and `listPublicMessages`), and the AI reply is not returned to the customer:
    - If the session is currently in `human` mode and has a `handoff_thread`, the current turn's customer message (including location if present) is forwarded via `forwardToAgent` unless an external `handoff()` already included this turn's user message in its posted summary; `POST /chat` then responds with `200 {"mode":"human"}`. If `handoff_thread` is missing or forwarding fails, `POST /chat` logs the error and returns HTTP `502`.
    - If the session already returned to `ai` mode, `runAiTurn` returns `{ kind: "error", statusCode: 409, error: "The session mode changed" }` and `POST /chat` responds with HTTP `409`.
    - If the conditional assistant `INSERT` throws a database error while the session is still in `ai` mode, `POST /chat` returns HTTP `502` (`"The reply could not be saved"`) without returning the AI reply.
  - If saving assistant text after a self-initiated handoff fails, the caller receives HTTP 502 even though the session has switched to human mode.
  - When a turn initiates a handoff itself via the handoff tool with no assistant text and the customer already has contact information (or on channels that skip contact collection), the handoff succeeds cleanly without writing a placeholder assistant row and `POST /chat` responds with `200 {"mode":"human"}`. If a web customer has no contact information yet, the turn follows the normal `askContact` deferral flow and stays in `ai` mode.
- **Server-side history**: `POST /chat` still accepts the `messages` array in the request body for compatibility with `@n2ns/chat-widget`, but only uses the final `user` message (and its optional `location`). Model context (`TurnInput.messages`) is built from PostgreSQL with these rules:
  - Loads up to the **19** most recent stored messages (`listRecentMessages(id, 19)`) plus the current `user` message (at most 20 messages total).
  - Excludes `assistant` rows whose `status` is not `'complete'` (drops `aborted` and `error` rows).
  - Maps stored `agent` rows to `role: "assistant"` in the model context.
  - When the plugin implements `historyContent(content, role)`, applies it to each historical message first (never to the current message).
  - Truncates each historical message `content` to **1000** characters.
  - Attaches `location` (`place`) only to the current message; when a location is sent, prior history is omitted (`[]`) and only the current message is passed.
  - `TurnInput.clientPreviousReply` is the content of the request's `messages.at(-2)` when its role is `assistant` (unset otherwise). It is a read-only hint for plugins that want stricter validation, for example rejecting a confirmation the visitor clicked under an outdated summary. It never reaches the model context or contact extraction, and plugins must never use it to authorize or bypass a check, because the client controls it.
  - Handoff summaries, labels and contact extraction use the most recent 100 stored messages in chronological order. Contact extraction uses customer messages, the saved contact and any current customer reply to the handoff prompt.
- **Web session security model**:
  - All web routes (`POST /chat`, `POST /chat/handoff`, `GET /chat/:sessionId/messages`, `GET /chat/:sessionId/events`) accept only `channel = 'web'` sessions; any ID belonging to another channel returns `404` without modifying the session row.
  - The random UUIDv4 `sessionId` is the bearer credential for anonymous web sessions. Serve all routes over HTTPS, configure reverse-proxy and Fastify access logs to omit or redact `:sessionId` from URL paths (`/chat/:sessionId/messages`, `/chat/:sessionId/events`), and bind sessions to authenticated users in logged-in apps.
- **Default phone normalization limits**:
  - Built-in `normalizeGenericPhone` folds full-width digits and punctuation (`+`, `(`, `)`, `-`, `.`), accepts E.164 international numbers (`+` followed by 8-15 digits) and plain 8-15 digit numbers, and rejects single-dot decimals (such as GPS coordinates) and `NNNN-NNNN` / `NNNN NNNN` room ranges.
  - National formats without a country code (for example leading-zero local numbers) or non-ASCII numeral scripts require supplying `TurnPlugin.contact` (`normalizePhone`, `foldLocalDigits`, `isPhoneStartToken`).

## Building a Custom `HandoffChannel`

In addition to implementing the `HandoffChannel` interface (`openThread`, `renameThread`, `post`, `postLocation`), a custom support-channel adapter should call these exports when staff act:

- **Serialize per session**: wrap session mutations with `runSerially(sessionId, fn)` from `@n2ns/chat-core/queue` at the adapter entry point only (never nest `runSerially` for the same `sessionId`, as nested calls wait forever).
- **When staff send a reply**: call `recordAgentReply(sessionId, content)` from `@n2ns/chat-core/handoff`. Requires the session to already have a `handoff_thread` (throws if missing). Atomically persists the `agent` message, reopens the session from `ai` to `human` if needed, bumps the session epoch, publishes SSE `mode`/`message` events, and updates web presence notices (`watch` / `agentReplied`).
- **When staff end human support**: call `closeHumanMode(sessionId)` from `@n2ns/chat-core/handoff`. Requires the session to already have a `handoff_thread` (throws if missing). Atomically switches `human -> ai`, bumps the session epoch, and publishes `{ type: "mode", mode: "ai" }` to open SSE streams.

## Graceful Shutdown Order

Open SSE connections keep HTTP sockets active and will cause `app.close()` to wait until they end. Shut down in this exact order:

```ts
closeChatStreams();      // 1. End all open SSE responses and clear heartbeat timers
await app.close();       // 2. Stop accepting new requests and finish closing HTTP connections
await stopPresence();    // 3. Clear the idle sweep interval, pending away timers, and wait for in-flight notices
await pool.end();        // 4. Close the PostgreSQL pool (and Redis client)
```

## Helpers (`@n2ns/chat-core/helpers`)

Optional pure functions and plugin factories so a host site can start with just a system prompt and override only what it needs (all helpers take their dependencies such as `llm` or `redis` as parameters and never touch the global runtime):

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

- `@n2ns/chat-core/contact`, `events`, `handoff`, `helpers`, `llm`, `presence`, `queue`, `rate-limit`, `routes`, `runtime`, `store`, `turn`, `types`
- `@n2ns/chat-core/migrations/0001_core.sql`, `@n2ns/chat-core/migrations/0002_forward_rejected.sql`

## Testing

Run from the root of the [n2n-chat repository](https://github.com/n2ns/n2n-chat) after `npm ci`. By default `npm test` runs the database-free unit tests. When `CHAT_CORE_TEST_DATABASE_URL` points to an empty PostgreSQL database, it also runs the full standalone integration tests against `migrations/0001_core.sql`:

```bash
npm run build -w packages/chat-core
npm run typecheck -w packages/chat-core
npm test -w packages/chat-core

# Full standalone integration test against an empty database
createdb chat_core_test
CHAT_CORE_TEST_DATABASE_URL="postgres:///chat_core_test?host=/var/run/postgresql" npm test -w packages/chat-core
dropdb chat_core_test
```

## License

[Apache-2.0](./LICENSE)
