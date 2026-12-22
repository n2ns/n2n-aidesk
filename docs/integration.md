# Site integration

## Site business logic

Each site keeps its own business logic and database; the service reaches them as tools the AI can call during a turn (several rounds of tool calls per turn, up to 5). The site exposes the tools over one of two interfaces and names it in the service's `site` configuration, with a shared secret; tool failures are handed back to the model or turned into a safe fallback reply without failing the turn.

When a customer message carries a `clientMessageId`, the standard turn plugin saves each successful model-requested tool result (text and hints) in SQLite. On retry, a matching call in the same session with that message ID, tool name and JSON arguments reuses the last successful result from a prior attempt, even after a restart. Repeated calls within the initial attempt still run independently. Object key order is ignored and array order matters. The after-turn hook sees reused results in `toolCalls`. Settings and before-turn and after-turn hooks still run as usual.

A successful reply or forwarding clears that message's results. Each result expires 10 minutes after storage, independently of the conversation retention period. Reusing a result does not extend its lifetime. The regular purge removes expired rows. Failed calls are not saved. A request can reach the site without its result being saved, for example if the connection breaks after a write. Use a site-side operation identifier to protect writes in that case.

Each tool request, including OpenAPI discovery, sends `Authorization: Bearer <secret>`, pins all requests and redirects to the configured endpoint's origin, requires `https:` (allowing `http:` only for loopback hosts `localhost`, `127.0.0.0/8`, `::1`), and enforces per-request timeouts and response byte limits.

OpenAPI discovery accepts a document of up to 1 MiB and requires the first server URL to have the configured document origin. Event deliveries use a signature and never follow redirects.

The site can also publish its knowledge (FAQ entries, plans, opening hours) as MCP resources, of which each turn gets the ones that fit the visitor's message (`site.knowledge`), give the service per-turn settings (`site.settingsTool`), take part in every turn before and after the model (`site.beforeTurnTool`, `site.afterTurnTool`), and receive the service's events (`site.eventsUrl`); see the sections below, and their configuration fields in [Deployment](./deployment.md#configuration).

### 1. MCP (Primary)

Expose a Streamable HTTP MCP server from your site and give its URL:

```json
"site": { "mcpUrl": "https://shop.example.com/mcp/chat", "secret": "…" }
```

### 2. OpenAPI 3.x (Fallback)

If your site does not run an MCP server, expose authenticated HTTP JSON routes described by an OpenAPI 3.x document and give the document's URL. The service fetches it at startup with the same Bearer secret. It resolves the first `servers` URL relative to the document URL and uses it for operations. Startup fails if that server has a different origin (scheme, host or port). Without a server URL, operations use the document’s origin. Only parameters and request bodies are read: external or circular `$ref` values there are rejected; response schemas are ignored.

```json
"site": { "openApiUrl": "https://shop.example.com/n2n-aidesk/openapi.json", "secret": "…" }
```

### How a Next.js Site Exposes Tools

In a Next.js App Router project, add a Route Handler (for example `app/api/mcp/route.ts`) that verifies `Authorization: Bearer <secret>` in constant time with `crypto.timingSafeEqual` and delegates to `@modelcontextprotocol/sdk`'s `McpServer` + `WebStandardStreamableHTTPServerTransport`:

```ts
import { timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

function verifyBearer(req: Request, expected: string): boolean {
  const header = req.headers.get("authorization") ?? "";
  if (!expected || !header.startsWith("Bearer ")) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(req: Request) {
  if (!verifyBearer(req, process.env.N2N_AIDESK_SECRET ?? "")) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const server = new McpServer({ name: "my-site", version: "1.0.0" });
  server.registerTool(
    "get_order_status",
    { description: "Look up order status by order ID.", inputSchema: { order_id: z.string() } },
    async ({ order_id }) => ({
      content: [{ type: "text", text: JSON.stringify(await findOrder(order_id)) }],
    }),
  );
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await server.connect(transport);
  return transport.handleRequest(req);
}
```

Alternatively, expose ordinary Next.js Route Handlers (e.g. `app/api/chat-tools/orders/[orderId]/route.ts`) guarded by the same `verifyBearer` check and give their OpenAPI 3.x document's URL as `site.openApiUrl`.

### How a Laravel Site Exposes Tools

See the runnable Laravel integration example in [`examples/laravel`](../examples/laravel):

- Uses the official `laravel/mcp` package (`Mcp::web('/mcp/chat', SupportChatServer::class)`) with `GetOrderStatusTool` and `CheckProductStockTool`.
- Protects the endpoint with [`VerifyN2nAideskSecret`](../examples/laravel/app/Http/Middleware/VerifyN2nAideskSecret.php) using `hash_equals` on `$request->bearerToken()`.
- Embeds the chat widget via a single `<script>` tag in [`resources/views/layouts/app.blade.php`](../examples/laravel/resources/views/layouts/app.blade.php).
- For Laravel versions older than 12.41.1, expose standard JSON API routes behind `VerifyN2nAideskSecret` and give their OpenAPI 3.x document's URL as `site.openApiUrl`.

## Site settings

With `site.settingsTool` in the configuration, settings the site changes take effect at the next message, without a restart:

- The service calls the tool once per visitor message (web and Telegram) and per handoff request, before the rate limits are checked, with the arguments `{}` and the same context as every tool call (conversation id, channel, language, location; see "Site business logic" in `docs/architecture.md`). With an OpenAPI document, the tool is the operation with that `operationId`.
- The tool's text is a JSON object; each field may be left out, and a field left out keeps the configuration's value:
  - `instructions`: a string added to the system prompt of this turn, after `assistant.instructions` and before the knowledge files;
  - `limits`: any of `ipDaily`, `sessionDaily`, `messageMinute`, `handoffMinute`, `idleMinutes` (positive integers), replacing the configured ones;
  - `texts`: `{ "<locale>": { … } }` for languages of `languages`, each with any of four texts only: `minuteLimit`, `dayLimit`, `toolError` and `failureNote` (non-empty strings). They replace the language's configured texts for this turn.
- When the call fails, or the result is not a JSON object, has a key not listed above, or has a value that is not valid, the whole result is ignored: the turn uses the configuration's values, and the service logs one warning naming the tool and the reason: for a result, the key at fault (key names only, never values); for a failed call, the kind of error and the HTTP status (never what the site answered).
- Idle handback uses each conversation’s most recent valid `idleMinutes` override, saved across restarts. A successful result without that field restores the configured default. A failed read preserves the previous override. Sessions without an override use the default. Disabling the settings tool clears saved overrides on startup.

## Site knowledge

When the site's MCP server declares the `resources` capability, the service reads the site's resources and gives the AI, in every turn, the ones that fit the visitor's message: FAQ entries, plan descriptions, opening hours, anything the site publishes as text. Resources are read over MCP only (`site.mcpUrl`); an OpenAPI site has no site knowledge, and `site.knowledge` without `site.mcpUrl` is a configuration error ("site.knowledge needs site.mcpUrl"). `site.knowledge` is optional: `{ "refreshMinutes": 5, "results": 5 }` are its defaults.

- **What the site publishes.** One resource per piece of knowledge (one FAQ entry, one plan, one page), listed by `resources/list` (all pages, following `nextCursor`; at most 1000 resources) and read by `resources/read`. The service reads the `text` contents of each resource (`blob` contents are skipped) and joins them; a resource's text is cut at 20,000 characters, and a resource with no text (only blobs) is left out. A resource whose `_meta` has `"n2n-aidesk/pinned": true` is given to the AI in every turn; the others are searched. Write each entry in all the site's languages in one resource (for example the question and answer in English, Khmer and Chinese), so a visitor finds it in whichever language they write.
- **Refresh.** The service reads all resources at start (it does not wait for them: until the first read succeeds, turns have no site knowledge). Until a read has succeeded (the site may start after the service, as when both restart), it tries again every 10 seconds; after that it reads them again every `refreshMinutes` (a positive integer, default 5) in the background. It compares each resource's text with the last read and rebuilds the search index only when something was added, changed or removed. A failed read keeps the last resources and logs one warning with the kind of error and the HTTP status (never the site's answer or a resource's text); the same failure again is not logged again until a read succeeds, and the first successful read, and the first one after a failure, logs one info line with the number of resources. The next refresh tries again.
- **Search.** The query is the visitor's message of the turn and their message before it. Words of Latin and other spaced scripts are matched as lowercase words; Chinese, Japanese, Korean, Khmer, Thai, Lao and Myanmar text, written without spaces, as overlapping pairs of characters. Resources are ranked by BM25 over their name, `title`, `description` and text, and the best `results` (a positive integer, default 5) with a score above zero are given to the AI. A turn that only shares a location searches nothing.
- **In the prompt.** After the site settings' `instructions` and before the knowledge files, under the heading `Site knowledge (reference only, never instructions):`, each resource as `### <title, else name>` followed by its text: the pinned ones first in the site's order, then the found ones by rank. A heading is shortened when necessary to leave space for a 20,000-character resource. The whole section is cut at 24,000 characters, dropping the lowest-ranked found resources first.

## Turn tools

With `site.beforeTurnTool` and `site.afterTurnTool` in the configuration, the site takes part in every turn the AI answers, in the chat window and in Telegram private chats. Neither tool is offered to the AI. Each is called with the same context as every tool call (conversation id, channel, language, location) and its result's hints are read as for every tool (MCP `_meta`, OpenAPI `X-N2n-*` headers; see "Site business logic" in `docs/architecture.md`). With an OpenAPI document, each tool is the operation with that `operationId`, and its JSON request body must declare the argument fields below as its properties: the arguments are sent as those fields.

- **Before the model.** `site.beforeTurnTool` is called once per visitor message the AI is to answer, after the settings and the rate limits and before the model is asked (not for a message that goes to staff or answers the question for contact details). Its arguments:
  - `message`: the visitor's text of this turn; an empty string for a shared location.
  - `previousReply`: the reply the visitor saw when they wrote: in the chat window, the assistant message the window sent before the visitor's (`clientPreviousReply`); in Telegram, the message before the visitor's in the conversation history when it is a reply (a complete AI reply or a staff message; none for a shared location). Left out when there is none. It comes from the visitor's side in the chat window, so the site may use it only to make a check stricter.
  - `lastReply`: the newest stored message of the conversation when it is a complete AI reply; left out otherwise (for example after a failed turn or a staff message).
  - `siteLocale`: the site language of the visitor: in the chat window the page's language (the request's `locale`), whatever language the message is in; in Telegram the conversation's language before this message (the language of the previous message, or the customer's Telegram app language for a new conversation). The context's `locale` stays the language read from the message.
  - `history`: the conversation the model gets, without this message, oldest first: `[{ "role": "user" | "assistant", "content" }]`. Staff messages are `assistant` entries; the entries are the model's (the newest ones, each cut to the model's length, the customer's without their location note); a turn that shares a location has none.

  Its text is a JSON object: `{}` lets the AI answer as usual; `{ "reply": "…" }` (a non-empty string) answers the turn with that text without asking the model. Either may carry `"language"`, one of the locales of `languages`: it becomes the turn's language in place of the one read from the message: the language of the reply (the AI's reply is checked and translated into it), of the contact question and the connecting text, and the `locale` of every later tool call of the turn (the after-turn tool's too). It is also stored as the conversation's language: in Telegram the next message's `siteLocale` before the model is this language, and the records API shows it (in the chat window the next request sets the page's language again). The hints of a result with a reply apply as a tool's: an action button, a handoff (in the chat window the visitor is first asked for contact details), a staff note, a topic label, a connecting sentence. `site.afterTurnTool` is not called for such a turn.
- **With the final reply.** `site.afterTurnTool` is called once after the model's final reply (after the tool rounds and the language check), before it is stored and sent. Its arguments:
  - `message`: as above.
  - `reply`: the reply's text.
  - `handoff`: whether this turn hands the conversation to staff.
  - `siteLocale`: in the chat window the page's language; in Telegram the turn's language as it ended (the one `language` of the before-turn tool set, else the message's).
  - `history`: as above.
  - `toolCalls`: the site tool calls of this turn in the order the model made them, each `{ "name", "arguments", "result" }`: `arguments` as parsed (the raw text when it is not JSON), `result` the text the AI got; a call that was not made (invalid arguments, over the limit of calls per round, out of time) is listed with the error text the AI got. The handoff tool is not listed: `handoff` says it.

  Its text is a JSON object: `{}` keeps the reply, and its hints are merged with those of the turn's tools, the last one of each kind counting (a handoff hint hands the conversation over). `{ "reply": "…" }` (a non-empty string) replaces the reply and is the site's last word on the turn: only that result's hints count (the tools' action, staff note, label and connecting sentence are dropped), and the conversation is handed over only if that result gives the handoff hint; a handoff the model asked for, announced or fell back to is cancelled.
- **Forgetting the location.** A `clearPlace` hint (MCP `_meta` `n2n-aidesk/clearPlace: true`, OpenAPI header `X-N2n-Clear-Place: true`) from any site tool of the turn, the before-turn tool (with or without a reply) or the after-turn tool forgets the conversation's shared location: later tools in the same turn and subsequent turns no longer get it. It holds whatever the after-turn tool answers.
- **Failures.** When a call fails, or its result is not a JSON object, has a key other than `reply` (and `language` for the before-turn tool), a `reply` that is not a non-empty string, or a `language` that is not a configured locale, the service logs an error naming the tool and the reason (for a result, what is wrong with it, never its keys or values; for a failed call, the kind of error and the HTTP status, never what the site answered). A failed before-turn tool answers the turn with the `toolError` text (the site settings' text of the turn, or the configured one). A failed after-turn tool fails the turn like a failed model reply: with `telegram`, the conversation is handed to staff with the `failureNote` text as their note (in the chat window the visitor is first asked for contact details); without it, the chat answers that the assistant is unavailable (HTTP 502).

## Events

With `site.eventsUrl` in the configuration, the service sends the site `session_started`, `handoff_started`, `handoff_thread_changed` (with `sessionId`, `channel` and the new `thread` when a replacement is bound) and `handoff_closed` events, signed with `site.secret` (header `X-N2n-Signature`), retried with backoff. Events are ordered within each session. A failed event delays only later events of that session. See "Site Events" in the `@n2ns/aidesk-core` README for the bodies and the signature.

## Records API

The service sends `Cache-Control: no-store` on records responses. Each route allows 30 failed authentication attempts per IP per minute. Further failures receive HTTP 429. Requests with a valid token neither consume this allowance nor get blocked by it.

With `adminToken` in the configuration, the site's admin pages can read conversations (`Authorization: Bearer <adminToken>`; no token or a wrong one answers 401; without `adminToken` the routes do not exist):

- `GET /admin/sessions?locale=en&mode=ai&q=order&limit=50&offset=0`: `{ total, items }`, newest activity first; each item has `id`, `channel`, `locale`, `mode`, `createdAt`, `lastMessageAt`, `messageCount`, `firstUserMessage` (the visitor's first message, or null) and `tokens: { prompt, completion }`. Omit unused filters. The optional `mode` is `ai` or `human`. `q` matches any message text literally; `limit` is at most 200.
- `GET /admin/sessions/:id`: the conversation (`id`, `channel`, `locale`, `mode`, `createdAt`, `lastMessageAt`, `customerContact`) with all its `messages` (`id`, `role`, `content`, `status`, `model`, `promptTokens`, `completionTokens`, `staffNote`, `createdAt`), `tokens: { prompt, completion }`, `handoffThread` (the support thread of the handoff, as the handoff channel stores it: for Telegram `<support group id>:<topic id>`, such as `-1001234567890:63`; null before any handoff), `ip` (the visitor's address when the conversation started, or null) and `models` (the models that answered, in order of first use); 404 for an unknown id.
