# n2n-aidesk web protocol

The HTTP and Server-Sent Events protocol between the browser (`@n2ns/aidesk-widget`) and the server routes of the web customer channel. It describes the current implementation; the widget and the server change only together with this document.

All routes are under the host's prefix (the widget's `apiUrl`). A session is identified by a random UUIDv4 `sessionId` the browser creates; possession of it is the only authorization, so hosts should keep it out of access logs. IDs are matched case-insensitively. Every route answers `404 {"error": "Unknown chat session"}` for a session that exists on another channel (for example Telegram).

A request whose `Origin` header is not one of the service's configured origins gets `403 {"error": "Origin not allowed"}` on every route below; a request without an `Origin` header is not checked.

Errors are JSON objects with an `error` string. Requests that fail Fastify's schema validation get Fastify's standard `400` body (`statusCode`, `code`, `error`, `message`).

## `GET /chat/config`

The standalone service returns `{ enableHandoff, enableLocation, locales, actions }`. `enableLocation` defaults to `false`; an explicit page-level setting (`data-enable-location` or the React `enableLocation` prop) takes precedence over it. The first locale is the default. Each action has a `name` and per-locale `label` and `message` maps. The widget matches the requested locale by full tag, base language, then a variant of the same language before using the default.

## `POST /chat`

The customer sends a message.

### Request

`Content-Type: application/json`

| Field | Type | Rules |
|---|---|---|
| `sessionId` | string | UUID, required |
| `locale` | string | one of the site's locales (`TurnPlugin.locales`), required |
| `clientMessageId` | string | optional, 1-128 characters; one per message, reused only when resending the same message |
| `messages` | array | required, 1-20 items of `{ role, content, location? }` |
| `messages[].role` | `"user"` or `"assistant"` | the last item must be `"user"` |
| `messages[].content` | string | 1-1000 characters |
| `messages[].location` | object | optional, only on the last item: `latitude` (-90..90), `longitude` (-180..180), `accuracy` (metres, ≥ 0, optional), `timestamp` (ms, optional) |

No other properties are allowed. The server uses only the last message (and its location); earlier items exist for compatibility, and the model's context comes from the history stored on the server (the last 19 messages, each cut to 1000 characters). When the customer shares a location, that turn receives only the current message with its location. The server rounds coordinates to 6 decimals and fills a missing `timestamp` with the time of the request.

### Responses

| Status | Body | Meaning |
|---|---|---|
| `200` | `text/plain; charset=utf-8` | the assistant's reply, sent whole (not streamed token by token); `Cache-Control: no-store`. When the reply carries a site action, the header `X-Chat-Action: <action>` is set and exposed through `Access-Control-Expose-Headers`. |
| `200` | `application/json` `{"mode": "human"}` | the session is with a person: the message was passed to staff (or had already been, for a resent `clientMessageId`); no assistant reply follows. A resent `clientMessageId` whose message was already delivered answers with the session's current `mode`. |
| `400` | `{"error": "The last message must be from the user"}` or `{"error": "Only the last message may carry a location"}` | |
| `404` | `{"error": "Unknown chat session"}` | the session belongs to another channel |
| `409` | `{"error": "The session mode changed"}` | staff took the conversation over and handed it back while the reply was being written; the reply is dropped |
| `429` | `{"code": "chat_rate_limit", "message": "..."}` with `Retry-After` (seconds) | a minute or daily limit was reached; the body is the site's `limitNotice`, and the widget shows `message` when `code` is `chat_rate_limit` |
| `502` | `{"error": "...", "code": "chat_delivery_unknown"}` | the message was stored but it is unknown whether staff received it; every resend with the same `clientMessageId` gets this answer again. Resend under a new `clientMessageId` (staff may then see it twice). |
| `502` | `{"error": "..."}` without `code` | the message could not be handled. Reuse the same `clientMessageId` when retrying this message. `error` is one of `The message could not be passed on`, `No agent could be reached`, `The reply could not be saved`, `The assistant is unavailable`, `The session is busy`. When the channel definitely did not post a human-mode message, a resend with the same `clientMessageId` forwards the stored message again without storing a second copy. |

A site without an agent channel (AI only) never hands over: when the model asks for a person the reply is answered as usual (`200`, nothing stored for a handoff), and a turn that fails answers `502` `The assistant is unavailable`.

Without a `clientMessageId`, every resend is a new message. In AI mode, resending starts a new turn. For the same session and `clientMessageId`, the standard turn plugin reuses successful [site tool results](./integration.md#site-business-logic) when the model calls the same tool with the same arguments. For example, if an order was saved and the after-turn hook failed, a matching retry reuses the saved result. The server clears these results on a successful reply or forwarding. Each result expires 10 minutes after storage. Retries do not extend this period. A write whose result never reached the server may still be repeated.

## `POST /chat/handoff`

The customer asks for a person.

Request: `{ "sessionId": "<uuid>", "locale": "<locale>" }` (both required, nothing else allowed).

| Status | Body | Meaning |
|---|---|---|
| `200` | `{"mode": "human"}` | the session is with a person (now or already) |
| `200` | `{"mode": "ai", "prompt": "..."}` | the server needs contact details first; `prompt` is the site's `askContact` text, also stored as an assistant message. The customer's next `POST /chat` starts the handoff. |
| `404` | `{"error": "Unknown chat session"}` | |
| `409` | `{"error": "No staff desk is configured", "code": "chat_handoff_unavailable"}` | the site runs without an agent channel (AI only): nothing was stored and the conversation stays with the AI |
| `429` | the site's `limitNotice` with `Retry-After` | handoff requests have their own minute limit and never count against the daily limits |
| `502` | `{"error": "No agent could be reached"}` or `{"error": "The session is busy"}` | the staff desk could not be reached, or the session's lock timed out |

## `GET /chat/:sessionId/messages`

The stored conversation, for restoring a chat window. Rate limited to 30 requests per minute per client (the host registers `@fastify/rate-limit`). `Cache-Control: no-store`.

`200` body:

```json
{
  "mode": "ai",
  "hasEverHuman": false,
  "messages": [{ "id": 1, "role": "user", "content": "...", "at": 1766140800000 }]
}
```

- `mode`: `"ai"` or `"human"`.
- `hasEverHuman`: `true` once the session has had a handoff thread, is in human mode, or has a staff message.
- `messages`: the latest 200 messages, oldest first. `role` is `"user"`, `"assistant"` or `"agent"` (staff replies; presence, handback and delivery-failure notices go only to the staff thread and are not part of the conversation); assistant messages that failed or were aborted are left out. `at` is the creation time in milliseconds.

`404 {"error": "Unknown chat session"}` when the session does not exist or belongs to another channel.

## `GET /chat/:sessionId/events`

A Server-Sent Events stream for an open chat window. With `@fastify/rate-limit`, each IP can make 30 connection attempts per minute across sessions, separately from the history limit. Excess attempts receive HTTP 429.

Query: `after` (optional integer, 0 to 2^53 - 1): resume after this staff message id. A `Last-Event-ID` header (decimal digits) takes precedence over `after`.

Before the stream opens:

| Status | Body | Meaning |
|---|---|---|
| `404` | `{"error": "Unknown chat session"}` | unknown session or another channel |
| `429` | `{"error": "Too many open chat streams"}` | the session already has `maxStreamsPerSession` streams open on this server (default 3) |
| `503` | `{"error": "Server is shutting down"}` | the server is stopping |

The stream answers `200` with `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-store`, `Connection: keep-alive`, `X-Accel-Buffering: no`, plus the CORS headers the host set. Frames:

```
event: mode
data: {"mode":"human"}

id: 42
event: message
data: {"content":"Hello, this is Anna from support."}

: ping
```

- `mode` (no id): `"ai"` or `"human"`. On connect, a session in human mode gets `human` first; a session in AI mode gets `ai` after the staff messages it missed. Later mode changes follow as they happen.
- `message` (id = the staff message's id): every staff message (role `agent`) after `after` / `Last-Event-ID`, oldest first, read from the database in pages of 100; then, as the delivery worker of any process delivers them, the newer ones, always in id order (a message is never sent after a newer one); each id is sent once per stream.
- `: ping` comment every 25 seconds; with it the stream reads the delivered staff messages again, so one whose notification was lost arrives within 25 seconds.

The server closes the stream when it shuts down, when a write does not drain within one second, when a live event arrives while a write is still waiting to drain, or when more than 100 live events queue up unsent. The client reconnects with `Last-Event-ID` (or `after`) to resume. When the browser stops retrying and reports a closed stream, the widget reconnects after 3 seconds and doubles the delay up to 60 seconds.
