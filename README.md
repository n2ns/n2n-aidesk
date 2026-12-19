# n2n-chat

Version `0.1.0`. Licensed under [Apache-2.0](./LICENSE).

Site-agnostic AI customer support chat building blocks split into standalone TypeScript packages published on npm under the `@n2ns` scope: a server core, the web customer channel, a Telegram handoff and customer-bot adapter, and a React web chat widget. Any website adds its own knowledge, checks and texts through plugins and reuses the rest.

## Packages

| Package | Path | Purpose | Dependencies |
| --- | --- | --- | --- |
| `@n2ns/chat-core` | [`packages/chat-core`](./packages/chat-core) | `createChat()`: session and message storage, OpenAI-compatible LLM client, single-turn AI orchestration, human handoff orchestration, per-session serialization, idle handback, rate limits (Redis or in-process), contact extraction, events, the customer and agent channel interfaces, and `migrations/` (`0001_core.sql`, `0002_forward_rejected.sql`) | Peer: `pg` (`^8.0.0`) |
| `@n2ns/chat-web` | [`packages/chat-web`](./packages/chat-web) | The web customer channel: `POST /chat`, `POST /chat/handoff`, `GET /chat/:sessionId/messages`, the SSE stream `GET /chat/:sessionId/events` ([protocol](./docs/protocol.md)), and web presence notices (left / back / not there) | `@n2ns/chat-core` (`^0.1.0`); Peer: `fastify` (`^5.0.0`) |
| `@n2ns/chat-telegram` | [`packages/chat-telegram`](./packages/chat-telegram) | Telegram roles: the support supergroup's forum topics as the staff desk (`/agent`), private chats with the bot as a customer channel (`/customer`), one webhook for both (`/webhook`), operations alerts (`/alert`), the Bot API client (`/bot`), built-in `en`/`zh` texts, and `migrations/` (`0001_telegram.sql`, `0002_inbound_outbox.sql`) | `@n2ns/chat-core` (`^0.1.0`); Peer: `fastify` (`^5.0.0`), `pg` (`^8.0.0`) |
| `@n2ns/chat-widget` | [`packages/chat-widget`](./packages/chat-widget) | Framework-agnostic React chat widget (`ChatWidget`) and overridable CSS variables (`styles.css`) targeting the `@n2ns/chat-web` routes | Peer: `react` (`^19.0.0`), `react-dom` (`^19.0.0`) |

The repository is an npm workspaces monorepo (`packages/*`) with one root `package-lock.json`. Each package keeps its own `package.json`, `tsconfig.json`, `build` and `test` scripts. `@n2ns/chat-web` and `@n2ns/chat-telegram` depend on `@n2ns/chat-core` by version range; inside the repository that range resolves to the local workspace.

## Installing in a Host Application

Install the packages from npm. Node.js 24 or later is required on the server.

```bash
# Server: storage and AI turns (PostgreSQL) and the web channel's routes (Fastify)
npm i @n2ns/chat-core @n2ns/chat-web fastify pg

# Optional: Telegram support-group handoff channel and private customer bot
npm i @n2ns/chat-telegram

# Browser: React chat widget
npm i @n2ns/chat-widget react react-dom
```

`fastify`, `pg`, `react` and `react-dom` are peer dependencies: install them once in the host application so every package uses the same copy. Linking the packages from a local checkout (`file:` dependencies or `npm link`) resolves them from the checkout's own `node_modules` instead, which can load a second `react` in frontend bundlers and conflicting `fastify` type declarations.

## Package Relationships

- `@n2ns/chat-core` provides `createChat()`, which returns one `Chat` holding its storage (`chat.store`), per-session queue, live events and background jobs (there is no global runtime), plus the database contract (`ChatDb`), Redis contract (`ChatRedis`), LLM contract (`LlmClient`), and plugin and channel interfaces (`TurnPlugin`, `HandoffPlugin`, `AgentChannel`).
- `@n2ns/chat-telegram` builds on `@n2ns/chat-core` with one role per Telegram use: the support group as the staff desk (`telegramAgent`, an `AgentChannel`), private chats with the bot as a customer channel (`telegramCustomer`), one `POST /telegram/webhook` for both (`telegramWebhook`), operations alerts (`telegramAlert`) and the Bot API client (`createTelegramBot`).
- `@n2ns/chat-web` is a customer channel (`webChannel()`, passed as `createChat({ customers })`); its routes call `chat.customerMessage` and `chat.requestHandoff`.
- `@n2ns/chat-widget` connects from the browser to the HTTP and SSE endpoints of `@n2ns/chat-web` (`POST /chat`, `POST /chat/handoff`, `GET /chat/:sessionId/messages`, `GET /chat/:sessionId/events`).

## Integration Overview

1. **Initialize PostgreSQL migrations**:
   - For new databases, run all numbered SQL files in `@n2ns/chat-core`'s `migrations/` (`node_modules/@n2ns/chat-core/migrations/`) in ascending numeric order (`0001_core.sql`: `chat_sessions`, `chat_messages`; `0002_forward_rejected.sql`; `0003_deliveries.sql`: the delivery outbox; `0004_web_streams.sql`: open web windows per process). Packages do not ship a migration runner; the host application's migration tool executes and tracks applied files.
   - If using Telegram, run `node_modules/@n2ns/chat-telegram/migrations/` next, in order (`0001_telegram.sql`: `chat_telegram_customers`, `chat_telegram_agent_updates`, `chat_telegram_closes`, `chat_telegram_rejections`, `chat_telegram_customer_updates`; `0002_inbound_outbox.sql`: `chat_telegram_inbound` and the move of pending staff deliveries to the outbox).
2. **Create the chat once per site**:
   - Call `createChat({ db, redis, llm, turn, handoff, agent, retentionDays, logger, onEvent })` from `@n2ns/chat-core` (see [`packages/chat-core/examples/minimal.ts`](./packages/chat-core/examples/minimal.ts) in this repository for a complete, typechecked example; `examples/` is not included in the npm tarball):
     - `db` (`ChatDb`): a `pg.Pool` (`query` and `connect`).
     - `redis` (`ChatRedis`, optional): Redis client implementing `isReady` and `withCommandOptions(...).eval(...)`; without it rate limits count per process.
     - `llm` (`LlmClient`): OpenAI-compatible client via `createOpenAiClient()` from `@n2ns/chat-core` or a custom implementation.
     - `turn` (`TurnPlugin`): locale detection, rate-limit and contact rules, `limitNotice` returning `{ code, message }` (use `code: "chat_rate_limit"` for `@n2ns/chat-widget`), turn lifecycle hooks (`beforeModel`, `keepsPendingAction`, `modelRequest`, `selectCalls`, `finalize`, `failureNote`), and customer-facing notices. Hooks reach the chat's storage through `turn.store`.
     - `handoff` (`HandoffPlugin`, required with `agent`): topic label resolver, staff-side copy (including `staff.historyLine(role, content)`), and presence notices.
     - `customers`: customer channels, such as `webChannel()` from `@n2ns/chat-web`.
     - `agent` (optional): a factory `(chat) => AgentChannel` for the staff desk, such as `telegramAgent({ bot, supportChatId, webhook })` from `@n2ns/chat-telegram/agent`. A channel marks an error with `notDelivered: true` when it answered that nothing was posted, so a customer's retry is forwarded again (see the `@n2ns/chat-core` README).
     - `retentionDays` (default 365), `logger` (default `console`) and `onEvent` (events after commit, see the `@n2ns/chat-core` README).
3. **Configure Fastify**:
   - Register `@fastify/cors`, `@fastify/rate-limit`, and set `trustProxy` when behind a reverse proxy.
   - `await app.register(chat.fastify)`: every channel's routes (the web routes: [protocol](./docs/protocol.md)), started on `onReady` (idle handback sweep, channel jobs such as web presence, daily purge) and stopped on `onClose`. With Telegram roles, `chat.fastify` also mounts `POST /telegram/webhook` once.
   - Run as many API processes as needed against one database: sessions are serialized with PostgreSQL advisory locks, SSE streams get changes from other processes through `NOTIFY`, and background jobs run in one process at a time. Size the `pg.Pool` for the concurrent AI turns (each holds a connection while the model answers; see the `@n2ns/chat-core` README).
   - Treat the web UUIDv4 `sessionId` as a bearer credential: all web routes reject non-web channels with `404`, and host access logs should avoid recording raw session IDs in URL paths.
4. **Mount the web widget**:
   - Render `<ChatWidget />` from `@n2ns/chat-widget` and import `@n2ns/chat-widget/styles.css`.
5. **Shutdown**: `await app.close()` stops the chat through its `onClose` hook (open SSE streams end, timers stop, in-flight work finishes); then close the PostgreSQL pool and Redis client, which the host owns.

See each package README for full API and configuration details:
- [`packages/chat-core/README.md`](./packages/chat-core/README.md)
- [`packages/chat-telegram/README.md`](./packages/chat-telegram/README.md)
- [`packages/chat-widget/README.md`](./packages/chat-widget/README.md)

## Build and Test

Requires Node.js 24 or later. Run everything from the repository root:

```bash
npm ci
npm run build      # chat-core, then chat-web and chat-telegram (which compile against chat-core), then chat-widget
npm run typecheck  # chat-core examples
npm test           # unit tests of every package; database tests are skipped

# Full integration tests, each against its own empty PostgreSQL database
createdb n2n_chat_core_test
createdb n2n_chat_telegram_test
CHAT_CORE_TEST_DATABASE_URL="postgres:///n2n_chat_core_test?host=/var/run/postgresql" \
CHAT_TELEGRAM_TEST_DATABASE_URL="postgres:///n2n_chat_telegram_test?host=/var/run/postgresql" \
npm test
dropdb n2n_chat_core_test
dropdb n2n_chat_telegram_test
```

A single package runs with `-w`, for example `npm test -w packages/chat-core`. Verify a package's tarball contents with `npm pack --dry-run -w packages/<name>`.

The CI workflow (`.github/workflows/ci.yml`) runs the same build and both integration suites against a PostgreSQL service on every push to `main` and every pull request.

## Releasing

All packages share one version. Pushing a tag `v<version>` runs `.github/workflows/publish.yml`: it checks that the tag matches every package's version (and that the packages built on `@n2ns/chat-core` depend on `^<version>` of it, and `@n2ns/chat-embed` on that of `@n2ns/chat-widget`), builds and tests with the integration suites, then publishes `@n2ns/chat-core`, `@n2ns/chat-web`, `@n2ns/chat-telegram`, `@n2ns/chat-widget`, `@n2ns/chat-embed`, `@n2ns/chat-admin` and `@n2ns/chat-eval` in that order through npm Trusted Publishing. A rerun skips package versions that are already on npm.

## License

Licensed under the [Apache-2.0 License](./LICENSE). Each package ships the same `LICENSE` file.
