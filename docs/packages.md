# Using the packages directly

## Packages

| Package | Path | Purpose | Dependencies |
| --- | --- | --- | --- |
| `@n2ns/aidesk-core` | [`packages/aidesk-core`](../packages/aidesk-core) | `createChat()`: session and message storage in SQLite (`node:sqlite`), OpenAI-compatible LLM client, single-turn AI orchestration, human handoff, per-session serialization, idle handback, in-memory rate limits, a limit on concurrent model requests, the delivery outbox, events, the schema migrations, the customer and agent channel interfaces, optional `helpers`, and `migrations/` (`0001` to `0003`, `0006` to `0011`) | `ajv` (`^8.20.0`) |
| `@n2ns/aidesk-tools` | [`packages/aidesk-tools`](../packages/aidesk-tools) | Site business-logic `ToolProvider` adapters: Streamable HTTP MCP client (`createMcpToolProvider`) and OpenAPI 3.x HTTP tool adapter (`createOpenApiToolProvider`) with shared-secret Bearer auth, origin pinning, timeouts and response size limits | `@n2ns/aidesk-core` (`^0.1.3`), `@modelcontextprotocol/sdk` (`^1.32.3`), `ajv` (`^8.20.0`) |
| `@n2ns/aidesk-web` | [`packages/aidesk-web`](../packages/aidesk-web) | The web customer channel: `POST /chat`, `POST /chat/handoff`, `GET /chat/:sessionId/messages`, the SSE stream `GET /chat/:sessionId/events` ([protocol](./protocol.md)), and web presence notices (left / back / not there) | `@n2ns/aidesk-core` (`^0.1.3`); Peer: `fastify` (`^5.0.0`) |
| `@n2ns/aidesk-telegram` | [`packages/aidesk-telegram`](../packages/aidesk-telegram) | Telegram roles: the support supergroup's forum topics as the staff desk (`/agent`), private chats with the bot as a customer channel (`/customer`), one webhook for both (`/webhook`), operations alerts (`/alert`), the Bot API client (`/bot`), built-in `en`/`zh` texts, and `migrations/` (`0004_telegram.sql`, `0005_telegram_inbound.sql`, exported as `TELEGRAM_MIGRATIONS` from `/migrations`) | `@n2ns/aidesk-core` (`^0.1.3`); Peer: `fastify` (`^5.0.0`) |
| `@n2ns/aidesk-widget` | [`packages/aidesk-widget`](../packages/aidesk-widget) | React chat widget (`ChatWidget`; sites without React use `@n2ns/aidesk-embed`) with built-in `en`/`zh` texts and overridable CSS variables (`styles.css`) targeting the `@n2ns/aidesk-web` routes | Peer: `react` (`^19.0.0`), `react-dom` (`^19.0.0`) |
| `@n2ns/aidesk-embed` | [`packages/aidesk-embed`](../packages/aidesk-embed) | One `<script>` file that mounts the widget in a Shadow DOM on any page, React bundled in | none at runtime |

The service a website runs is the application in [`service/`](../service): it is published on npm as `@n2ns/aidesk-service`, with the same version number as the packages. [Deployment](./deployment.md) describes how to install it, configure it and add the chat to a site.

## Using them in your own server

The service is built from the packages, which are also published on npm for those who write their own Node.js server instead of running the service (Node.js 24 or later). A website adding the chat does not need this section.

`fastify`, `react` and `react-dom` are peer dependencies: install them once in the application so every package uses the same copy. Linking the packages from a local checkout (`file:` dependencies or `npm link`) resolves them from the checkout's own `node_modules` instead, which can load a second `react` in frontend bundlers and conflicting `fastify` type declarations.

### Package Relationships

- `@n2ns/aidesk-core` provides `createChat()`, which returns one `Chat` holding its storage (`chat.store`), per-session queue, live events and background jobs (there is no global runtime), plus the database interface (`ChatDatabase`), LLM contract (`LlmClient`), `ToolProvider`, and plugin and channel interfaces (`TurnPlugin`, `HandoffPlugin`, `AgentChannel`).
- `@n2ns/aidesk-tools` implements `ToolProvider` for site business logic over MCP Streamable HTTP (`createMcpToolProvider`) and OpenAPI 3.x (`createOpenApiToolProvider`), consumed by `createBasicTurnPlugin` or a custom `TurnPlugin`.
- `@n2ns/aidesk-telegram` builds on `@n2ns/aidesk-core` with one role per Telegram use: the support group as the staff desk (`telegramAgent`, an `AgentChannel`), private chats with the bot as a customer channel (`telegramCustomer`), one `POST /telegram/webhook` for both (`telegramWebhook`), operations alerts (`telegramAlert`) and the Bot API client (`createTelegramBot`).
- `@n2ns/aidesk-web` is a customer channel (`webChannel()`, passed as `createChat({ customers })`); its routes call `chat.customerMessage` and `chat.requestHandoff`.
- `@n2ns/aidesk-widget` (and `@n2ns/aidesk-embed`, which bundles it) connects from the browser to the HTTP and SSE endpoints of `@n2ns/aidesk-web` (`POST /chat`, `POST /chat/handoff`, `GET /chat/:sessionId/messages`, `GET /chat/:sessionId/events`).

### Assembling a Server

1. **The database**: `createChat({ databasePath })` opens one SQLite file (created with its directory when missing, WAL mode) and creates or upgrades its schema at once: core migrations 0001–0003 and 0006 share the `aidesk_migrations` ledger with channel files (including `0004_telegram.sql` and `0005_telegram_inbound.sql`). The core tracks `0007_tool_results.sql`, `0008_site_events_session.sql`, `0009_session_idle.sql`, `0010_pending_summary.sql` and `0011_summary_progress.sql` in `aidesk_core_migrations` to avoid conflicts with existing custom migrations. `PRAGMA user_version` records the highest number applied. Passing `TELEGRAM_MIGRATIONS` later installs missing Telegram files.
2. **Create the chat once per site**:
   - Call `createChat({ databasePath, migrations, llm, turn, handoff, agent, customers, retentionDays, maxConcurrentModelRequests, sessionLockTimeoutMs, logger, onEvent })` from `@n2ns/aidesk-core` (see [`packages/aidesk-core/examples/minimal.ts`](../packages/aidesk-core/examples/minimal.ts) in this repository for a complete, typechecked example; `examples/` is not included in the npm tarball):
     - `databasePath`: the SQLite file; `migrations` (optional): the migration directories of channel packages.
     - `llm` (`LlmClient`): OpenAI-compatible client via `createOpenAiClient()` from `@n2ns/aidesk-core` or a custom implementation.
     - `turn` (`TurnPlugin`; `createBasicTurnPlugin` from `@n2ns/aidesk-core/helpers` is a starting point): locale detection, rate-limit and contact rules, `limitNotice` returning `{ code, message }` (use `code: "chat_rate_limit"` for `@n2ns/aidesk-widget`), turn lifecycle hooks (`beforeModel`, `keepsPendingAction`, `modelRequest`, `selectCalls`, `finalize`, `failureNote`), and customer-facing notices. Hooks reach the chat's storage through `turn.store` and its model client through `turn.llm`.
     - `handoff` (`HandoffPlugin`, required with `agent`; `createDefaultHandoffPlugin` from `@n2ns/aidesk-core/helpers` gives `en`/`zh` defaults): topic label resolver, staff-side copy (including `staff.historyLine(role, content)`), presence notices and the optional `staff.deliveryFailed` notice.
     - `customers`: customer channels, such as `webChannel()` from `@n2ns/aidesk-web` and `telegramCustomer({ bot, webhook })` from `@n2ns/aidesk-telegram/customer`.
     - `agent` (optional): a factory `(chat) => AgentChannel` for the staff desk, such as `telegramAgent({ bot, supportChatId, webhook })` from `@n2ns/aidesk-telegram/agent`. A channel marks an error with `notDelivered: true` when it answered that nothing was posted, so a customer's retry is forwarded again (see the `@n2ns/aidesk-core` README).
     - `retentionDays` (default 365), `maxConcurrentModelRequests` (default 4; model requests above it wait their turn), `logger` (default `console`) and `onEvent` (events after commit, see the `@n2ns/aidesk-core` README).
3. **Configure Fastify**:
   - Register `@fastify/cors`, `@fastify/rate-limit`, and set `trustProxy` when behind a reverse proxy.
   - `await app.register(chat.fastify)`: every channel's routes (the web routes: [protocol](./protocol.md)), started on `onReady` (idle handback sweep, channel jobs such as web presence, daily purge) and stopped on `onClose`. With Telegram roles, `chat.fastify` also mounts `POST /telegram/webhook` once.
   - Run one process per site on its SQLite file: sessions are serialized by an in-process queue, rate-limit counters and open chat windows are kept in memory, and the outbox is a background task of the process.
   - Treat the web UUIDv4 `sessionId` as a bearer credential: all web routes reject non-web channels with `404`, and host access logs should avoid recording raw session IDs in URL paths.
4. **Mount the web widget**:
   - Render `<ChatWidget />` from `@n2ns/aidesk-widget` and import `@n2ns/aidesk-widget/styles.css`, or add the `@n2ns/aidesk-embed` script tag.
5. **Without a staff desk**: omit `agent` and `handoff` in `createChat(...)` and pass `handoffTool: false` to `createBasicTurnPlugin(...)` (no `transfer_to_human` tool, no announced-handoff detection); pass `enableHandoff={false}` on `<ChatWidget />` (or `data-enable-handoff="false"` / `enableHandoff: false` with `@n2ns/aidesk-embed`). A `POST /chat/handoff` without an `agent` answers `409` (`code: "chat_handoff_unavailable"`), and `ChatWidget` shows `strings.humanUnavailable` and hides the handoff button for that session.
6. **Shutdown**: `await app.close()` stops the chat through its `onClose` hook (open SSE streams end, timers stop, in-flight work finishes, the database closes).

See each package README for full API and configuration details, and [`docs/architecture.md`](./architecture.md) for the design:
- [`packages/aidesk-core/README.md`](../packages/aidesk-core/README.md)
- [`packages/aidesk-tools/README.md`](../packages/aidesk-tools/README.md)
- [`packages/aidesk-web/README.md`](../packages/aidesk-web/README.md)
- [`packages/aidesk-telegram/README.md`](../packages/aidesk-telegram/README.md)
- [`packages/aidesk-widget/README.md`](../packages/aidesk-widget/README.md)
- [`packages/aidesk-embed/README.md`](../packages/aidesk-embed/README.md)
