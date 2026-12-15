# `@n2ns/chat-core`

Site-agnostic AI customer support core providing session and message storage, an OpenAI-compatible LLM client, single-turn AI orchestration, human handoff orchestration, web presence and idle handback, Redis rate limiting, contact extraction, and Fastify chat/SSE routes.

## Installation and Build

Requires Node.js 24 or later. The host application must provide `fastify` (`^5.0.0`) and `pg` (`^8.0.0`):

```bash
npm ci
npm run build
```

Compiled output is emitted to `dist/` (`.js` and `.d.ts`). Host applications install it via a local path or tarball:

```json
{
  "dependencies": {
    "@n2ns/chat-core": "file:../path/to/packages/chat-core"
  }
}
```

## Integration

1. **Initialize core schema**: Execute [`schema/core.sql`](./schema/core.sql) against your PostgreSQL database (creates `chat_sessions` and `chat_messages`). Host applications with an existing migration pipeline may maintain the same schema through their own migrations.
2. **Register the runtime**: Call `setChatRuntime()` from `@n2ns/chat-core/runtime` once at startup with all 6 required components:
   - `db` (`ChatDb`): PostgreSQL pool or client exposing `query(text, values)`.
   - `redis` (`ChatRedis`): Redis client exposing `isReady` and `withCommandOptions(...).eval(...)`, used by `@n2ns/chat-core/rate-limit`.
   - `llm` (`LlmClient`): Model client created via `createOpenAiClient()` from `@n2ns/chat-core/llm` or a custom implementation.
   - `turn` (`TurnPlugin`): Site locale detection, rate-limit and contact rules, turn lifecycle hooks (`beforeModel`, `keepsPendingAction`, `modelRequest`, `selectCalls`, `finalize`, `failureNote`), and customer-facing notices.
   - `handoff` (`HandoffPlugin`): Handoff topic label resolver and staff-facing copy (including `staff.historyLine(role, content)` to format each transcript line and presence notices).
   - `channel` (`HandoffChannel`): Handoff channel implementation (`openThread`, `renameThread`, `post`, `postLocation`), such as `telegramChannel` from `@n2ns/chat-telegram/channel`.
3. **Mount routes and background jobs**:
   - Register `chatRoutes` from `@n2ns/chat-core/routes` on your Fastify instance.
   - After startup, call `startPresence(logger)` from `@n2ns/chat-core/presence` and schedule `purgeChat()` from `@n2ns/chat-core/store`.
   - **Graceful shutdown order**: Stop accepting new requests and wait for all active SSE connections to disconnect and their close callbacks to complete (for example, `await app.close()`), **then** call `stopPresence()` from `@n2ns/chat-core/presence` (clears the idle sweep `setInterval` and all pending away-notice timers; any SSE close callback triggered after `stopPresence()` would schedule a new away timer), and finally close the database pool.

## Exports

- `@n2ns/chat-core/contact`, `events`, `handoff`, `llm`, `presence`, `rate-limit`, `routes`, `runtime`, `store`, `turn`, `types`
- `@n2ns/chat-core/schema/core.sql`

## Testing

By default `npm test` runs the database-free unit tests. When `CHAT_CORE_TEST_DATABASE_URL` points to an empty PostgreSQL database, it also runs the full standalone integration test against `schema/core.sql`:

```bash
npm run build
npm test

# Full standalone integration test against an empty database
createdb chat_core_test
CHAT_CORE_TEST_DATABASE_URL="postgres:///chat_core_test?host=/var/run/postgresql" npm test
dropdb chat_core_test
```
