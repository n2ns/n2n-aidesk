# n2n-chat

Version `0.1.0` (private packages, `UNLICENSED`).

Site-agnostic AI customer support chat building blocks split into three standalone TypeScript packages: a server core, a Telegram handoff and customer-bot adapter, and a React web chat widget.

## Packages

| Package | Path | Purpose | Dependencies |
| --- | --- | --- | --- |
| `@n2ns/chat-core` | [`packages/chat-core`](./packages/chat-core) | Session and message storage, OpenAI-compatible LLM client, single-turn AI orchestration, human handoff orchestration, per-session serialization, web presence and idle handback, Redis rate limiting, contact extraction, Fastify HTTP/SSE routes, and `migrations/0001_core.sql` | Peer: `fastify` (`^5.0.0`), `pg` (`^8.0.0`) |
| `@n2ns/chat-telegram` | [`packages/chat-telegram`](./packages/chat-telegram) | Telegram Bot API client, support supergroup forum-topic handoff channel (`HandoffChannel`), Telegram mapping and idempotency store, Fastify webhook route (both support group and private customer bot), and `migrations/0001_telegram.sql` | `@n2ns/chat-core` (`file:../chat-core`); Peer: `fastify` (`^5.0.0`), `pg` (`^8.0.0`) |
| `@n2ns/chat-widget` | [`packages/chat-widget`](./packages/chat-widget) | Framework-agnostic React chat widget (`ChatWidget`) and overridable CSS variables (`styles.css`) targeting `@n2ns/chat-core` routes | Peer: `react` (`^19.0.0`), `react-dom` (`^19.0.0`) |

Each package manages its own `package.json`, `package-lock.json`, `tsconfig.json`, `npm run build`, and `npm test` (no workspace manager is used; `@n2ns/chat-telegram` references `@n2ns/chat-core` via `file:../chat-core`).

## Installing in a Host Application

Install packages in a host application using packed tarballs (`npm pack`) or `npm install --install-links` rather than bare `file:` symlinks. Bare `file:` symlinks resolve peer packages from each package's own `node_modules`, which can load duplicate `react` copies in frontend bundlers and produce conflicting `fastify` TypeScript declarations across packages.

## Package Relationships

- `@n2ns/chat-core` owns the shared runtime singleton (`setChatRuntime` / `chatRuntime`), per-session queue (`runSerially`), database contract (`ChatDb`), Redis contract (`ChatRedis`), LLM contract (`LlmClient`), and plugin interfaces (`TurnPlugin`, `HandoffPlugin`, `HandoffChannel`).
- `@n2ns/chat-telegram` builds on `@n2ns/chat-core` to provide a ready-to-use `HandoffChannel` (`telegramChannel`), a Bot API client (`createTelegramBot`), Telegram-specific persistence (`@n2ns/chat-telegram/store`), and the `POST /telegram/webhook` Fastify plugin (`telegramWebhook`).
- `@n2ns/chat-widget` connects from the browser to the HTTP and SSE endpoints registered by `@n2ns/chat-core/routes` (`POST /chat`, `POST /chat/handoff`, `GET /chat/:sessionId/messages`, `GET /chat/:sessionId/events`).

## Integration Overview

1. **Initialize PostgreSQL migrations**:
   - For new databases, run all numbered SQL files in `packages/chat-core/migrations/` in ascending numeric order starting from `0001_core.sql` (`chat_sessions`, `chat_messages`). Packages do not ship a migration runner; the host application's migration tool executes and tracks applied files.
   - If using Telegram, run `packages/chat-telegram/migrations/0001_telegram.sql` next (`chat_telegram_customers`, `chat_telegram_agent_updates`, `chat_telegram_closes`, `chat_telegram_rejections`, `chat_telegram_customer_updates`).
2. **Register the core runtime once at startup**:
   - Call `setChatRuntime({ db, redis, llm, turn, handoff, channel })` from `@n2ns/chat-core/runtime` (see [`packages/chat-core/examples/minimal.ts`](./packages/chat-core/examples/minimal.ts) in this repository for a complete, typechecked example; `examples/` is not included in the npm tarball):
     - `db` (`ChatDb`): PostgreSQL pool/client implementing `query(text, values)`.
     - `redis` (`ChatRedis`): Redis client implementing `isReady` and `withCommandOptions(...).eval(...)`.
     - `llm` (`LlmClient`): OpenAI-compatible client via `createOpenAiClient()` from `@n2ns/chat-core/llm` or a custom implementation.
     - `turn` (`TurnPlugin`): locale detection, rate-limit and contact rules, `limitNotice` returning `{ code, message }` (use `code: "chat_rate_limit"` for `@n2ns/chat-widget`), turn lifecycle hooks (`beforeModel`, `keepsPendingAction`, `modelRequest`, `selectCalls`, `finalize`, `failureNote`), and customer-facing notices.
     - `handoff` (`HandoffPlugin`): topic label resolver, staff-side copy (including `staff.historyLine(role, content)`), and presence notices.
     - `channel` (`HandoffChannel`): thread-based handoff channel such as `telegramChannel` from `@n2ns/chat-telegram/channel`. Custom channels can call `recordAgentReply` and `closeHumanMode` from `@n2ns/chat-core/handoff` along with `runSerially` from `@n2ns/chat-core/queue`.
3. **Configure Fastify and background tasks**:
   - Register `@fastify/cors`, `@fastify/rate-limit`, and set `trustProxy` when behind a reverse proxy.
   - Register `chatRoutes` from `@n2ns/chat-core/routes` (and optionally `telegramWebhook` from `@n2ns/chat-telegram/webhook`).
   - Run a single API process per site (queues, SSE pub/sub, active stream tracking, and presence timers are in-memory).
   - Start `startPresence(logger)` from `@n2ns/chat-core/presence` and periodic `purgeChat()` from `@n2ns/chat-core/store` (365-day retention).
   - Treat the web UUIDv4 `sessionId` as a bearer credential: all web routes reject non-web channels with `404`, and host access logs should avoid recording raw session IDs in URL paths.
4. **Mount the web widget**:
   - Render `<ChatWidget />` from `@n2ns/chat-widget` and import `@n2ns/chat-widget/styles.css`.
5. **Graceful shutdown order**:
   1. Call `closeChatStreams()` from `@n2ns/chat-core/routes` to end all open SSE responses and clear heartbeat timers.
   2. Stop accepting new HTTP requests and finish closing connections (`await app.close()`).
   3. Call `stopPresence()` from `@n2ns/chat-core/presence` to clear the idle sweep interval and all pending away-notice timers.
   4. Close the PostgreSQL pool and Redis client.

See each package README for full API and configuration details:
- [`packages/chat-core/README.md`](./packages/chat-core/README.md)
- [`packages/chat-telegram/README.md`](./packages/chat-telegram/README.md)
- [`packages/chat-widget/README.md`](./packages/chat-widget/README.md)

## Build and Test

Requires Node.js 24 or later. Build `@n2ns/chat-core` before `@n2ns/chat-telegram`:

```bash
# 1. Core (unit tests, example typecheck, and optional empty-database integration test)
cd packages/chat-core
npm ci
npm run build
npm run typecheck
npm test

# Full core integration test against an empty PostgreSQL database
createdb n2n_chat_core_test
CHAT_CORE_TEST_DATABASE_URL="postgres:///n2n_chat_core_test?host=/var/run/postgresql" npm test
dropdb n2n_chat_core_test

# 2. Telegram adapter
cd ../chat-telegram
npm ci
npm run build
npm test

# 3. React chat widget
cd ../chat-widget
npm ci
npm run build
npm test
```

Verify tarball contents for any package with `npm pack --dry-run` inside its directory.
