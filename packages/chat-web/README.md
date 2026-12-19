# `@n2ns/chat-web`

The web customer channel of n2n-chat on the server: the HTTP routes and the Server-Sent Events stream that [`@n2ns/chat-widget`](../chat-widget) talks to, and the "customer left / is back / is not there" notices for web conversations handed to a person. The protocol is specified in [`docs/protocol.md`](https://github.com/n2ns/n2n-chat/blob/main/docs/protocol.md).

## Installation

Requires Node.js 24 or later:

```bash
npm i @n2ns/chat-core @n2ns/chat-web fastify pg
```

The package ships compiled ESM (`.js` and `.d.ts` in `dist/`). Install `fastify` and `pg` once in the host application so every package uses the same copy.

## Usage

```ts
import Fastify from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { createChat, createChatDb } from "@n2ns/chat-core";
import { webChannel } from "@n2ns/chat-web";

const db = createChatDb(pool); // use db (not pool) in plugin and host code too
const chat = createChat({ db, llm, turn, customers: [webChannel()] });
const app = Fastify({ trustProxy: true });
await app.register(cors, { origin: ["https://www.example.com"] });
await app.register(rateLimit, { global: false });
await app.register(chat.fastify);
```

- `webChannel({ maxStreamsPerSession })`: open SSE streams allowed per session (default 3); more get HTTP 429.
- Register `@fastify/cors` so cross-origin browsers can call the routes and the SSE stream inherits the CORS headers, and `@fastify/rate-limit` so the per-route limit on `GET /chat/:sessionId/messages` (`30/min`) is enforced.
- Set `trustProxy` behind a reverse proxy so `request.ip` is the visitor's address (rate limits and `chat_sessions.ip`).

## Routes

- `POST /chat`: a customer message, through `chat.customerMessage`; the AI reply as `text/plain` (with `X-Chat-Action` when the reply carries a site action), or `{"mode":"human"}` once the conversation is with a person.
- `POST /chat/handoff`: the customer asks for a person, through `chat.requestHandoff`; `{"mode":"human"}` or `{"mode":"ai","prompt":"…"}` when contact details are asked first; HTTP 409 `{"error":"…","code":"chat_handoff_unavailable"}` when the chat has no agent channel (AI only).
- `GET /chat/:sessionId/messages`: the stored conversation and mode.
- `GET /chat/:sessionId/events`: SSE `mode` and `message` events for staff replies, with `Last-Event-ID` / `?after=` resumption.

## Behavior

- **Human-mode web delivery**: `POST /chat` stores the message before forwarding it. Clients can supply a top-level `clientMessageId` (1-128 characters). Use a distinct ID per message within the session and reuse it only on retries. A confirmed retry returns HTTP 200 with the current session mode. This also covers messages that start a handoff. When forwarding fails, the outcome decides what a retry with the same ID does:
  - **Not delivered**: the channel threw an error with `notDelivered: true` (the agent channel's delivery contract, see the `@n2ns/chat-core` README). `POST /chat` returns HTTP 502, and a retry forwards the stored message again without storing a second row (or only confirms it when a later handoff summary already showed it to staff). If the session has left human mode by the retry, the stored message keeps no ID and the retry is handled as a new message.
  - **Unknown**: any other error (timeout, network failure, a partly posted message, or an unconfirmed delivery). `POST /chat` returns HTTP 502 with `{ "error": "...", "code": "chat_delivery_unknown" }`, and every retry with that ID gets the same answer without forwarding. Send the retry under a new `clientMessageId` (`@n2ns/chat-widget` does); staff may then receive the message twice. A crash after storage also leaves the outcome unknown even if staff received it.
  - A failed insert before forwarding returns HTTP 502 without a code; nothing was stored. Without an ID, retries are separate messages. This key does not deduplicate AI turns.
- **Daily limits**: AI-mode web messages including location shares count against the IP and session daily limits. Human-mode messages and replies to active handoff contact prompts only consume the minute allowance. A plugin can keep other web turns out of the daily limits with the optional `TurnPlugin.countsTowardDailyLimit({ channel, content, place, language })`: it is called for each turn that would count (`channel` is `"web"` here), `place` is set for a location share, and returning `false` leaves only the minute allowance (for example, `(input) => !input.place` to stop counting location shares). Without the hook every such turn counts.
- **SSE limits**: Each session can open three event streams by default; set another limit with `webChannel({ maxStreamsPerSession })`. Additional connections receive HTTP 429. Catch-up reads up to 100 agent messages per page, resuming after the last ID. A stream closes if a write fails to drain within one second, a live write arrives during backpressure, or more than 100 live events queue unsent. Live staff messages are read from the database in id order when any process delivers one and again with every 25-second heartbeat, so a message delivered by another process is never skipped. Reconnect with `Last-Event-ID` or `?after=` to resume.
- **Web session security model**:
  - All web routes (`POST /chat`, `POST /chat/handoff`, `GET /chat/:sessionId/messages`, `GET /chat/:sessionId/events`) accept only `channel = 'web'` sessions; any ID belonging to another channel returns `404` without modifying the session row.
  - The random UUIDv4 `sessionId` is the bearer credential for anonymous web sessions. Serve all routes over HTTPS, configure reverse-proxy and Fastify access logs to omit or redact `:sessionId` from URL paths (`/chat/:sessionId/messages`, `/chat/:sessionId/events`), and bind sessions to authenticated users in logged-in apps.
- **Presence notices**: while a person answers a web conversation, its thread is told "customer left" a minute after the last chat window closed, "customer is back" when one opens again, and "customer is not there" once when staff reply to an absent customer (`staff.presence` texts of the `HandoffPlugin`). What the thread was last told is kept in `chat_sessions.away_notice`, so a restart neither repeats a notice nor forgets to say that the customer is back; a failed post is retried every minute without posting twice, and a post still in flight when the presence lock times out (30 seconds) counts as posted, so it is recorded but never sent again. Handing idle conversations back to the AI is done by `@n2ns/chat-core` for every channel.
- **Multiple processes**: each process records its open windows in `chat_web_streams` (refreshed every 15 seconds); a customer counts as away when no process has refreshed a window of the session for 45 seconds. Every notice of a session is checked, posted and recorded under the session's presence lock, so two processes never post the same notice, and one process at a time looks for handed-over sessions whose windows vanished (for example when their process stopped). Staff replies and mode changes made in any process reach the streams of every process (`NOTIFY n2n_chat`). The `maxStreamsPerSession` limit counts per process.

## Testing

Run from the root of the [n2n-chat repository](https://github.com/n2ns/n2n-chat) after `npm ci` and `npm run build`. Database tests run when `CHAT_CORE_TEST_DATABASE_URL` points to an empty PostgreSQL database:

```bash
npm run typecheck -w packages/chat-web   # the sources and the tests
npm test -w packages/chat-web

createdb chat_web_test
CHAT_CORE_TEST_DATABASE_URL="postgres:///chat_web_test?host=/var/run/postgresql" npm test -w packages/chat-web
dropdb chat_web_test
```

## License

[Apache-2.0](./LICENSE)
