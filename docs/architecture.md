# n2n-chat architecture (0.1 target)

This document is the design every package change follows until the first public release. It lists decided designs only; a change that needs a different design updates this document first.

## Goals

- A site adds AI customer support with human handoff by installing packages and writing its own knowledge plugin; the packages contain nothing specific to any one site.
- Customer platforms (web, Telegram, later WhatsApp and others) and staff desks (Telegram support group, later others) plug into the core through interfaces; adding one never changes the core.
- One site runs any number of API processes on any number of machines against one PostgreSQL database. Redis is optional.
- Agent replies to customers are never lost by a process restart and never block other conversations.

## Packages

| Package | Role | Depends on |
|---|---|---|
| `@n2ns/chat-core` | Conversations, messages, AI turn orchestration, handoff state, per-session serialization, rate limits, delivery outbox, events, migrations and runner, `createChat()`; optional helpers under `@n2ns/chat-core/helpers`. Knows no platform and no HTTP framework. | peer `pg` |
| `@n2ns/chat-web` | The web customer channel on the server: `POST /chat`, `POST /chat/handoff`, `GET /chat/:sessionId/messages`, `GET /chat/:sessionId/events` (SSE), web presence notices (left / back / not there). | `@n2ns/chat-core`; peer `fastify` |
| `@n2ns/chat-widget` | The React chat window for `@n2ns/chat-web`, with built-in `en` and `zh` texts. | peer `react`, `react-dom` |
| `@n2ns/chat-embed` | One `<script>` file that mounts `@n2ns/chat-widget` in a Shadow DOM on any page, React bundled in. | build-time `@n2ns/chat-widget`, `react` |
| `@n2ns/chat-telegram` | Telegram platform: `/bot` (Bot API client), `/agent` (support supergroup forum topics as the staff desk), `/customer` (private bot as a customer channel), `/webhook` (one Fastify route serving whichever of the two is enabled), `/alert` (operations alerts to a chat). | `@n2ns/chat-core`; peer `fastify` |
| `@n2ns/chat-admin` | Conversation records: `/queries` (SQL reads), `/server` (read-only Fastify routes guarded by the host), `/react` (list, detail and transcript components). | `@n2ns/chat-core`; peer `fastify`, `react` (each only for its subpath) |
| `@n2ns/chat-eval` | Offline evaluation of a site's assistant: suite runner, checks, LLM judge, Markdown and JSON reports, exit code for CI. | `@n2ns/chat-core` |

Package names follow the platform (`chat-telegram`, later `chat-whatsapp`); the roles a platform can play are subpaths, so a site loads only the roles it uses. All packages share one version number and are published together.

## Layers

1. **Core** (`chat-core`): state and rules of a conversation. Every other layer talks to it only through `Chat` (below).
2. **Customer channels**: where a customer writes and how messages reach the customer. Web (`chat-web`), Telegram private bot (`chat-telegram/customer`), later WhatsApp.
3. **Agent channel** (staff desk): where a handed-over conversation is answered. Telegram support group (`chat-telegram/agent`). A site without human handoff has none (AI only): `chat.requestHandoff` then answers `{ kind: "unavailable" }` (the web channel: `409` `chat_handoff_unavailable`) without asking for contact details or storing a pending handoff; a handoff the model asks for becomes a normal reply (one warning is logged), and a failed AI turn answers 502 `The assistant is unavailable` instead of starting a handoff.
4. **Site plugins**: the site's knowledge, tools, checks and texts (`TurnPlugin`, `HandoffPlugin`). They live in the site's own code; `chat-core/helpers` gives defaults to start from.

## `createChat()`

The only entry point. There is no global runtime: every module receives the `Chat` instance it belongs to, so one process can run several sites and tests never share state.

```ts
import { createChat, createChatDb } from "@n2ns/chat-core";
import { webChannel } from "@n2ns/chat-web";
import { telegramAgent } from "@n2ns/chat-telegram/agent";
import { telegramCustomer } from "@n2ns/chat-telegram/customer";
import { telegramWebhook } from "@n2ns/chat-telegram/webhook";

const webhook = telegramWebhook({ bot, secret }); // one POST /telegram/webhook shared by both Telegram roles
const db = createChatDb(pool); // the pool, routed to the locking connection inside a session's work; use it in plugin code too
const chat = createChat({
  db,                 // ChatDb: createChatDb(pool) or a bare pg.Pool
  redis,              // optional ChatRedis; without it rate limits count per process
  llm,                // LlmClient, e.g. createOpenAiClient()
  turn,               // TurnPlugin
  handoff,            // HandoffPlugin (required when agent is set)
  agent: telegramAgent({ bot, supportChatId, webhook }),          // optional AgentChannel factory
  customers: [webChannel(), telegramCustomer({ bot, webhook })],  // one or more CustomerChannel factories
  retentionDays: 365, // purge horizon for conversations and channel records
  logger,             // ChatLogger, defaults to console
  onEvent,            // optional, see Events
});

await chat.migrate();          // optional built-in migration runner, see Database
await app.register(chat.fastify); // registers every channel's routes and ties start/stop to Fastify onReady/onClose
// without Fastify: await chat.start(); … await chat.stop();
```

- `ChatDb` is `{ query(text, values), connect(): Promise<{ query, release() }> }`; a `pg.Pool` satisfies it. `connect()` is used for advisory locks and `LISTEN`. `createChatDb(pool)` returns a `ChatDb` that runs `query()` and `connect()` on the locking connection inside a session's serialized work (that connection's `release()` does nothing) and on the pool elsewhere; `createChat` accepts it or a bare pool.
- `chat.start()` starts the delivery worker, the idle handback sweep, the channels' own jobs (such as web presence), the `LISTEN` connection and the daily purge. `chat.stop()` ends open SSE streams, waits for in-flight work, stops timers and releases connections; it does not close the pool or Redis, which the host owns.
- Channel factories receive the `Chat` instance when `createChat` builds them; they register their routes through `chat.fastify`.
- Storage belongs to the instance: `chat.store` holds the storage functions bound to its database (`addMessage`, `invalidateDraft`, `getSession`, `lastCompletedReply`, …, same signatures as before). Plugin hooks receive the same object as `turn.store` (and `HandoffPlugin.handoffLabel` as `context.store`) and never read a global; eval and operations scripts use `chat.store`.
- There is no exported purge function: `chat.start()` runs the purge daily by `retentionDays`, and each channel factory declares the cleanup of its own records (`purge(db, retentionDays)`, for example the Telegram update tables).

## Channel interfaces

```ts
interface CustomerChannel {
  readonly id: string;               // stored in chat_sessions.channel: "web", "telegram", …
  readonly capabilities: {
    presence: boolean;               // the core calls the channel's presence hooks, so it can post left/back/not-there notices
    asksContactBeforeHandoff: boolean; // the customer is anonymous, so the core asks for contact details first
  };
  // Sends one stored message to the customer; called only by the delivery worker.
  // Throws DeliveryError { permanent: true } when the platform refused for good, any other error to retry.
  // sentParts / onPart let a long message resume after a partial send; progress.signal aborts when the call is given up.
  deliver(target: DeliveryTarget, message: OutboundMessage, progress: DeliveryProgress): Promise<void>;
  // called by the core when capabilities.presence is true
  readonly presence?: { handedOver(sessionId): void; agentReplied(sessionId): Promise<void>; handedBack(sessionId): Promise<void> };
  readonly routes?: FastifyPluginAsync;
  start?(): Promise<void>;           // with chat.start() / chat.stop()
  stop?(): Promise<void>;
  purge?(db, retentionDays): Promise<void>; // the channel's own records, in the daily purge
  readonly migrations?: { package: string; dir: URL }; // the package's SQL files, applied by chat.migrate() after the core's
}

interface AgentChannel {
  readonly maxTitleLength: number;
  openThread(title: string): Promise<string>;
  renameThread(thread: string, title: string): Promise<void>;
  post(thread: string, text: string): Promise<void>;       // errors: notDelivered: true when nothing was posted
  postLocation(thread: string, place: Place): Promise<void>;
  readonly routes?: FastifyPluginAsync;
  purge?(db, retentionDays): Promise<void>; // the channel's own records, in the daily purge
  readonly migrations?: { package: string; dir: URL }; // the package's SQL files, applied by chat.migrate() after the core's
}
```

- The six branches on `channel === "telegram"` in the core become capability checks; a session whose channel the chat does not have gets no capabilities.
- Idle handback is a rule for every channel and stays in the core: `chat.start()` runs a sweep every minute that gives human sessions of any channel, idle for `idleMinutes`, back to the AI and tells the thread (`handback_idle`). Only the left/back/not-there notices and the SSE stream counts belong to `chat-web`.
- The web channel's `deliver` tells the open streams of every process (see Multiple processes) and returns once the `NOTIFY` is sent; the message is already stored. A failed `NOTIFY` fails the delivery, so the row stays pending and is retried with the backoff below.
- Inbound calls from channels go through `Chat`: `chat.customerMessage(…)` (a customer wrote), `chat.requestHandoff(…)`, `chat.agentReply(thread, text, idempotencyKey)`, `chat.closeHuman(thread)`. These run serialized per session.

## Delivery outbox

Every staff reply is a row in `chat_deliveries`, written in the same statement as its `chat_messages` row; the delivery worker sends it to the customer outside the request that stored it. Presence notices, idle handback notices and delivery-failure notices go only to the staff thread (`AgentChannel.post`) and are stored in neither table:

| Column | Meaning |
|---|---|
| `id` bigint | |
| `session_id`, `message_id` | the conversation and the stored message |
| `channel` | the customer channel id |
| `status` | `pending`, `sent`, `failed` |
| `sent_parts` | parts already sent, so a resend continues after them |
| `attempts`, `next_attempt_at` | retry state |
| `last_error` | short error text, no secrets |
| `created_at` | |

- The worker in every process takes due rows with `FOR UPDATE SKIP LOCKED`, only the oldest pending row of each session, so a session's messages arrive in order and sessions never wait for each other.
- Backoff: 2 s doubling to 5 min; a rate-limit answer waits its `retry_after`. A row pending for 24 h or a permanent error becomes `failed`, and staff get one notice in the thread.
- Platform webhooks store every inbound update first (only a failed store answers an error, so the platform redelivers it), handle it in the same request and answer 200 also when the handling fails; a failed handling is retried from the stored update with the same backoff and given up after 24 h (`inbound_failed` event). The same update id is handled once. Support-group updates only write the reply and its `chat_deliveries` row; every network call to the customer is made by the outbox worker, so a customer that cannot be reached never holds up the support group.
- A row is taken with a lease (5 minutes), so a row whose process died while sending is taken again; one `deliver` call is given up after 2 minutes (its `progress.signal` aborts) and the row backs off like a failed attempt, so no other process takes a row whose delivery is still running; `sent_parts` is written as each part goes out. The failure notice text is `HandoffPlugin.staff.deliveryFailed` (optional; the core has an English default).
- The Telegram-specific delivery columns on `chat_telegram_agent_updates` move to this table; that table keeps only update idempotency.

## Multiple processes

All coordination uses PostgreSQL:

| Concern | Mechanism |
|---|---|
| Per-session serialization | an in-process queue per session first, then a connection from `db.connect()` holding `pg_advisory_lock(hashtextextended('n2n-chat:' \|\| session_id, 0))`; every query of the serialized work runs on that connection in autocommit (writes are visible at once, a failure keeps what was stored); the lock is released in `finally`, and a failed or empty unlock destroys the connection (`release(true)`); past `sessionLockTimeoutMs` (default 120 s) the connection is destroyed, which releases the lock, and the request answers 502 |
| New message → open SSE streams | `NOTIFY n2n_chat, '<session_id>:<message_id>'` (a mode change: `'<session_id>:mode'`); each process `LISTEN`s on one connection; a process delivers its own changes to its streams directly and skips their echo. A message notification is only a hint: on it (and every 25 s, and after `LISTEN` reconnects) a stream reads the staff messages after its last id whose delivery is `sent` (or that have no delivery row), plus the notified one being delivered, in id order. As the outbox delivers a session's rows strictly in order, a stream never shows a message before an earlier one, whichever process delivered them |
| Delivery and purge jobs | `FOR UPDATE SKIP LOCKED` / `pg_try_advisory_lock` so one process does each job at a time; a job run is bounded (2 min, the purge 30 min) and past it is aborted and its connection destroyed, which releases the lock; an unlock that does not answer within 10 s destroys the connection too |
| Web presence | `chat_web_streams(session_id, process_id, streams, seen_at)`, refreshed every 15 s by each process; a customer is away when no row is newer than 45 s; each notice of a session is checked, posted and recorded under the session's presence lock (`pg_advisory_lock` on `'n2n-chat:presence:' \|\| session_id`); the sweep for sessions whose windows vanished runs under `pg_try_advisory_lock` |
| Rate limits | Redis when configured (shared); otherwise per-process counters |
| Telegram update idempotency | existing database tables |

The SSE stream limit per session (`maxStreamsPerSession`, default 3) counts per process.

An AI turn holds its session connection while it waits for the model, so concurrent turns are limited by the pool size: size the pool for the expected concurrent turns plus a few connections for the `LISTEN` connection, background jobs and plain queries (for example `max: 20` for up to about 15 concurrent turns). Requests beyond that wait for a connection. Plugin and host code running inside a session's work must query through `createChatDb(pool)` (the same value passed as `db`): its `query()` and `connect()` then use the locking connection, while a bare pool would need a second connection and, with every connection holding a session lock, wait until `sessionLockTimeoutMs` fails the turns.

## Database

- Each package ships numbered SQL files in `migrations/` (`chat-core`: core tables, outbox, web presence; `chat-telegram`: its own tables). Files are never edited after a release; changes are new files.
- `chat.migrate()` applies the files of the configured packages in order inside a transaction under an advisory lock and records them in `n2n_chat_migrations(package, name, applied_at)`. A host that runs its own migration tool applies the same files in the same order instead and does not call `chat.migrate()`.
- Constraints on `chat_sessions.channel` and `locale` are left to the host, which may narrow them.

## Events

`onEvent(event)` receives, after the change is committed: `session_created`, `turn_completed` (tokens, latency, status), `handoff_started`, `handoff_closed`, `handback_idle` (from the core's idle sweep), `agent_reply_delivered`, `delivery_failed`, `rate_limited`, `llm_error` (HTTP status), `inbound_failed` (a channel gave up on a stored inbound update). A throwing handler is logged and never affects the conversation. Hosts use it for notifications, webhooks and metrics.

## Helpers (`@n2ns/chat-core/helpers`)

- `TRANSFER_TO_HUMAN_TOOL`, `createBasicTurnPlugin(options)` and `createDefaultHandoffPlugin(options)` with built-in `en` and `zh` texts, so a site starts with a system prompt and overrides only what it needs.
- `announcesHandoff(text, locale)` / `stripHandoffAnnouncement(text, locale)`: a reply that says it is connecting a person without calling the tool.
- `formatStoredLocation`, `stripStoredLocation`, `mapLink`: the stored form of a shared location and its inverse (defaults for `formatStored` / `historyContent`).
- `createScriptLanguageDetector(locales)`, `inLanguage(text, locale)`, `translateReply(llm, text, locale, signal)`: script-based language checks and a translation fallback.
- `createCooldownAlert({ redis?, prefix, cooldownSeconds, send })`: at most one alert per key per cooldown; `@n2ns/chat-telegram/alert` gives a `send` for a Telegram chat.

## Web widget and embed

- `ChatWidget` props: `strings` becomes `Partial<ChatStrings>` over the built-in preset of the `locale` (`en`, `zh`), with `assistantName` filled into the defaults; `enableHandoff` (default `true`) shows the human button; `hidden` hides launcher and panel.
- `@n2ns/chat-embed` builds one IIFE file with esbuild: `<script src="…/chat-embed.js" data-api-url="https://api.example.com" data-locale="en" defer></script>` mounts automatically; `window.N2nChat.mount(options)` mounts with the full prop set. Styles live inside the Shadow DOM.
- The HTTP and SSE protocol between widget and `chat-web` is specified in [protocol.md](./protocol.md); both sides change only together with it.

## Telegram

- `telegramAgent({ bot, supportChatId, webhook, language?, notices? })` and `telegramCustomer({ bot, webhook, texts? })` are independent; a site may use either or both. Built-in `en` and `zh` notices and bot texts; sites override any of them.
- `telegramWebhook({ bot, secret })` is passed to both roles as their `webhook` option and is registered once by whichever role `chat.fastify` registers first; it dispatches support-group updates to the agent role and private-chat updates to the customer role; updates for a disabled role are acknowledged and ignored.
- The private bot's language fallback uses the turn plugin's `languageOf` and `locales[0]`; no locale is hard-coded.

## Admin and eval

- `@n2ns/chat-admin/queries`: `listSessions(db, filters)` (locale, mode, channel, text search over contact and messages, date range, page) and `getSession(db, id)` (session, messages, token and model totals). `/server`: `chatAdminRoutes({ db, prefix?, preHandler, enrichSessions?, enrichSession? })` exposing `GET /sessions` and `GET /sessions/:id`; authorization is the host's `preHandler`. `/react`: `ChatSessionList`, `ChatSessionDetail`, `ChatTranscript`, with `en`/`zh` texts and slots for host columns and facts.
- `@n2ns/chat-eval`: `runEvalSuite({ cases, runCase, judge, runs, parallel, only, reportDir })`, `createLlmJudge(llm, options)`, `checks` (`mustInclude`, `mustNotInclude`, `handoff`, `toolCall`, `locale`), multi-turn scenarios, prompt fingerprint, latency percentiles and token totals; exits non-zero when a case fails.

## Not in 0.1

WhatsApp (`@n2ns/chat-whatsapp/customer`, built on `CustomerChannel`), attachments and rich text, a web staff desk, streaming the reply token by token.
