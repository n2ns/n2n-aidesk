# n2n-aidesk

Version `0.1.0`. Licensed under [Apache-2.0](./LICENSE).

## Goal

n2n-aidesk provides online AI customer support for websites.

- A visitor chats with an AI assistant on the website; the assistant answers from the site's own knowledge.
- When the assistant cannot help, or the visitor asks for a person, the conversation is handed to the site's staff, who reply from their support group; the visitor keeps chatting in the same window.
- Any website can add it quickly, whatever its framework, backend language or database. The site's own database is left untouched.
- Each site's business logic and business data stay with the site; n2n-aidesk provides what every site needs in the same way.

## Packages

| Package | Path | Purpose | Dependencies |
| --- | --- | --- | --- |
| `@n2ns/aidesk-core` | [`packages/aidesk-core`](./packages/aidesk-core) | `createChat()`: session and message storage in SQLite (`node:sqlite`), OpenAI-compatible LLM client, single-turn AI orchestration, human handoff, per-session serialization, idle handback, in-memory rate limits, a limit on concurrent model requests, the delivery outbox, events, the schema migrations, the customer and agent channel interfaces, optional `helpers`, and `migrations/` (`0001` to `0003`, `0006`) | `ajv` (`^8.20.0`) |
| `@n2ns/aidesk-tools` | [`packages/aidesk-tools`](./packages/aidesk-tools) | Site business-logic `ToolProvider` adapters: Streamable HTTP MCP client (`createMcpToolProvider`) and OpenAPI 3.x HTTP tool adapter (`createOpenApiToolProvider`) with shared-secret Bearer auth, origin pinning, timeouts and response size limits | `@n2ns/aidesk-core` (`^0.1.0`), `@modelcontextprotocol/sdk` (`^1.32.3`), `ajv` (`^8.20.0`) |
| `@n2ns/aidesk-web` | [`packages/aidesk-web`](./packages/aidesk-web) | The web customer channel: `POST /chat`, `POST /chat/handoff`, `GET /chat/:sessionId/messages`, the SSE stream `GET /chat/:sessionId/events` ([protocol](./docs/protocol.md)), and web presence notices (left / back / not there) | `@n2ns/aidesk-core` (`^0.1.0`); Peer: `fastify` (`^5.0.0`) |
| `@n2ns/aidesk-telegram` | [`packages/aidesk-telegram`](./packages/aidesk-telegram) | Telegram roles: the support supergroup's forum topics as the staff desk (`/agent`), private chats with the bot as a customer channel (`/customer`), one webhook for both (`/webhook`), operations alerts (`/alert`), the Bot API client (`/bot`), built-in `en`/`zh` texts, and `migrations/` (`0004_telegram.sql`, `0005_telegram_inbound.sql`, exported as `TELEGRAM_MIGRATIONS` from `/migrations`) | `@n2ns/aidesk-core` (`^0.1.0`); Peer: `fastify` (`^5.0.0`) |
| `@n2ns/aidesk-widget` | [`packages/aidesk-widget`](./packages/aidesk-widget) | Framework-agnostic React chat widget (`ChatWidget`) with built-in `en`/`zh` texts and overridable CSS variables (`styles.css`) targeting the `@n2ns/aidesk-web` routes | Peer: `react` (`^19.0.0`), `react-dom` (`^19.0.0`) |
| `@n2ns/aidesk-embed` | [`packages/aidesk-embed`](./packages/aidesk-embed) | One `<script>` file that mounts the widget in a Shadow DOM on any page, React bundled in | none at runtime |

The service a website runs is the application in [`service/`](./service): its README describes how to build the release, deploy it, configure it and add the chat to a site.

The repository is an npm workspaces monorepo (`packages/*` and the service application in [`service/`](./service)) with one root `package-lock.json`. Each package keeps its own `package.json`, `tsconfig.json`, `build` and `test` scripts. The packages built on `@n2ns/aidesk-core` depend on it by version range; inside the repository that range resolves to the local workspace.

## Running the Service

A website does not install or assemble the packages: it runs the n2n-aidesk service, the application in [`service/`](./service), next to it, and adds one script tag to its pages. The site's own backend can be any framework or language; it talks to the service only over HTTP. The [service README](./service/README.md) describes every step and every configuration field.

1. **Build the release** on a machine with this repository and Node.js 24 or later: `npm ci && npm run package -w service` writes `release/n2n-aidesk-service-<version>.tar.gz`, the compiled service with its production dependencies.
2. **Install it on the server**: unpack it (for example under `/opt`); the server needs Node.js 24 or later and nothing else (no `npm install`, no build, no database server).
3. **Write its configuration**, one JSON file: the address to listen on, the SQLite file, the site's origins, the model API, the assistant's instructions and knowledge files, the site's languages, and optionally the site's tools (`site`) and the Telegram support group (`telegram`):

   ```json
   {
     "listen": { "host": "127.0.0.1", "port": 3000 },
     "trustProxy": true,
     "databasePath": "/var/lib/n2n-aidesk/chat.db",
     "origins": ["https://www.example.com"],
     "model": { "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-…", "model": "gpt-4o-mini" },
     "assistant": { "instructions": "instructions.md", "knowledge": ["faq.md"] },
     "languages": [{ "locale": "en" }, { "locale": "zh" }],
     "site": { "mcpUrl": "https://www.example.com/mcp/chat", "secret": "…" },
     "telegram": { "botToken": "123456:…", "supportChatId": "-100…", "webhookSecret": "…" }
   }
   ```

   The file holds secrets: make it readable by the service user only.
4. **Start it** with the system's process manager: `node /opt/n2n-aidesk/service/dist/main.js --config /etc/n2n-aidesk/config.json`. The database and its schema are created on the first start. Run one process per site.
5. **Put it behind HTTPS** with a reverse proxy, for example as `chat.example.com` (response buffering off for the SSE path `GET /chat/:sessionId/events`).
6. **Add the chat window** to every page of the site, whatever its framework, with one tag before `</body>`:

   ```html
   <script src="https://chat.example.com/widget.js" defer></script>
   ```

   The window reads its settings (languages, whether handoff is on, action buttons) from the service (`GET /chat/config`). React sites may render `ChatWidget` from `@n2ns/aidesk-widget` instead.

With `telegram` configured, the conversation is handed to staff in the support group's forum topics: staff answer in the topic the handoff opens and send `/close` to give it back to the AI; point the bot's webhook at `https://chat.example.com/telegram/webhook` with the configured secret. `telegram.privateChats: true` also lets visitors chat with the bot privately, with the same AI, tools and handoff. Without `telegram` the site is AI only: the chat window has no handoff button and contact details are never asked for.

For a runnable local demo of the chat window with a fake model (no API keys required), built directly on `@n2ns/aidesk-core`, `@n2ns/aidesk-web` and `@n2ns/aidesk-embed`, see [`examples/`](./examples).

## Site Business Logic Integration

Each site keeps its own business logic and database; the service reaches them as tools the AI can call during a turn (several rounds of tool calls per turn, up to 5). The site exposes the tools over one of two interfaces and names it in the service's `site` configuration, with a shared secret; tool failures are handed back to the model or turned into a safe fallback reply without failing the turn.

Every request from the service to the site sends `Authorization: Bearer <secret>`, pins all requests and redirects to the configured endpoint's origin, requires `https:` (allowing `http:` only for loopback hosts `localhost`, `127.0.0.0/8`, `::1`), and enforces per-request timeouts and response byte limits.

The site can also publish its knowledge (FAQ entries, plans, opening hours) as MCP resources, of which each turn gets the ones that fit the visitor's message (`site.knowledge`), give the service per-turn settings (`site.settingsTool`), take part in every turn before and after the model (`site.beforeTurnTool`, `site.afterTurnTool`), and receive the service's events (`site.eventsUrl`); see the [service README](./service/README.md).

### 1. MCP (Primary)

Expose a Streamable HTTP MCP server from your site and give its URL:

```json
"site": { "mcpUrl": "https://shop.example.com/mcp/chat", "secret": "…" }
```

### 2. OpenAPI 3.x (Fallback)

If your site does not run an MCP server, expose authenticated HTTP JSON routes described by an OpenAPI 3.x document and give the document's URL. The service fetches it at start with the same Bearer secret and calls the operations on the document's first `servers` URL (or on the document's origin); external `$ref` values are rejected.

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

See the runnable Laravel integration example in [`examples/laravel`](./examples/laravel):

- Uses the official `laravel/mcp` package (`Mcp::web('/mcp/chat', SupportChatServer::class)`) with `GetOrderStatusTool` and `CheckProductStockTool`.
- Protects the endpoint with [`VerifyN2nAideskSecret`](./examples/laravel/app/Http/Middleware/VerifyN2nAideskSecret.php) using `hash_equals` on `$request->bearerToken()`.
- Embeds the chat widget via a single `<script>` tag in [`resources/views/layouts/app.blade.php`](./examples/laravel/resources/views/layouts/app.blade.php).
- For Laravel versions older than 12.41.1, expose standard JSON API routes behind `VerifyN2nAideskSecret` and give their OpenAPI 3.x document's URL as `site.openApiUrl`.

## Using the Packages Directly

The service is built from the packages, which are also published on npm for those who write their own Node.js server instead of running the service (Node.js 24 or later). A website adding the chat does not need this section.

`fastify`, `react` and `react-dom` are peer dependencies: install them once in the application so every package uses the same copy. Linking the packages from a local checkout (`file:` dependencies or `npm link`) resolves them from the checkout's own `node_modules` instead, which can load a second `react` in frontend bundlers and conflicting `fastify` type declarations.

### Package Relationships

- `@n2ns/aidesk-core` provides `createChat()`, which returns one `Chat` holding its storage (`chat.store`), per-session queue, live events and background jobs (there is no global runtime), plus the database interface (`ChatDatabase`), LLM contract (`LlmClient`), `ToolProvider`, and plugin and channel interfaces (`TurnPlugin`, `HandoffPlugin`, `AgentChannel`).
- `@n2ns/aidesk-tools` implements `ToolProvider` for site business logic over MCP Streamable HTTP (`createMcpToolProvider`) and OpenAPI 3.x (`createOpenApiToolProvider`), consumed by `createBasicTurnPlugin` or a custom `TurnPlugin`.
- `@n2ns/aidesk-telegram` builds on `@n2ns/aidesk-core` with one role per Telegram use: the support group as the staff desk (`telegramAgent`, an `AgentChannel`), private chats with the bot as a customer channel (`telegramCustomer`), one `POST /telegram/webhook` for both (`telegramWebhook`), operations alerts (`telegramAlert`) and the Bot API client (`createTelegramBot`).
- `@n2ns/aidesk-web` is a customer channel (`webChannel()`, passed as `createChat({ customers })`); its routes call `chat.customerMessage` and `chat.requestHandoff`.
- `@n2ns/aidesk-widget` (and `@n2ns/aidesk-embed`, which bundles it) connects from the browser to the HTTP and SSE endpoints of `@n2ns/aidesk-web` (`POST /chat`, `POST /chat/handoff`, `GET /chat/:sessionId/messages`, `GET /chat/:sessionId/events`).

### Assembling a Server

1. **The database**: `createChat({ databasePath })` opens one SQLite file (created with its directory when missing, WAL mode) and creates or upgrades its schema at once: the SQL files of `@n2ns/aidesk-core` (`0001_core.sql` … `0003_deliveries.sql`, `0006_site_events.sql`) and of the channel packages passed as `migrations` (`TELEGRAM_MIGRATIONS` from `@n2ns/aidesk-telegram/migrations`: `0004_telegram.sql`, `0005_telegram_inbound.sql`) share one numbering, and `PRAGMA user_version` records the last file applied. Pass the Telegram migrations whether or not a Telegram role is configured.
2. **Create the chat once per site**:
   - Call `createChat({ databasePath, migrations, llm, turn, handoff, agent, customers, retentionDays, maxConcurrentModelRequests, sessionLockTimeoutMs, logger, onEvent })` from `@n2ns/aidesk-core` (see [`packages/aidesk-core/examples/minimal.ts`](./packages/aidesk-core/examples/minimal.ts) in this repository for a complete, typechecked example; `examples/` is not included in the npm tarball):
     - `databasePath`: the SQLite file; `migrations` (optional): the migration directories of channel packages.
     - `llm` (`LlmClient`): OpenAI-compatible client via `createOpenAiClient()` from `@n2ns/aidesk-core` or a custom implementation.
     - `turn` (`TurnPlugin`; `createBasicTurnPlugin` from `@n2ns/aidesk-core/helpers` is a starting point): locale detection, rate-limit and contact rules, `limitNotice` returning `{ code, message }` (use `code: "chat_rate_limit"` for `@n2ns/aidesk-widget`), turn lifecycle hooks (`beforeModel`, `keepsPendingAction`, `modelRequest`, `selectCalls`, `finalize`, `failureNote`), and customer-facing notices. Hooks reach the chat's storage through `turn.store` and its model client through `turn.llm`.
     - `handoff` (`HandoffPlugin`, required with `agent`; `createDefaultHandoffPlugin` from `@n2ns/aidesk-core/helpers` gives `en`/`zh` defaults): topic label resolver, staff-side copy (including `staff.historyLine(role, content)`), presence notices and the optional `staff.deliveryFailed` notice.
     - `customers`: customer channels, such as `webChannel()` from `@n2ns/aidesk-web` and `telegramCustomer({ bot, webhook })` from `@n2ns/aidesk-telegram/customer`.
     - `agent` (optional): a factory `(chat) => AgentChannel` for the staff desk, such as `telegramAgent({ bot, supportChatId, webhook })` from `@n2ns/aidesk-telegram/agent`. A channel marks an error with `notDelivered: true` when it answered that nothing was posted, so a customer's retry is forwarded again (see the `@n2ns/aidesk-core` README).
     - `retentionDays` (default 365), `maxConcurrentModelRequests` (default 4; model requests above it wait their turn), `logger` (default `console`) and `onEvent` (events after commit, see the `@n2ns/aidesk-core` README).
3. **Configure Fastify**:
   - Register `@fastify/cors`, `@fastify/rate-limit`, and set `trustProxy` when behind a reverse proxy.
   - `await app.register(chat.fastify)`: every channel's routes (the web routes: [protocol](./docs/protocol.md)), started on `onReady` (idle handback sweep, channel jobs such as web presence, daily purge) and stopped on `onClose`. With Telegram roles, `chat.fastify` also mounts `POST /telegram/webhook` once.
   - Run one process per site on its SQLite file: sessions are serialized by an in-process queue, rate-limit counters and open chat windows are kept in memory, and the outbox is a background task of the process.
   - Treat the web UUIDv4 `sessionId` as a bearer credential: all web routes reject non-web channels with `404`, and host access logs should avoid recording raw session IDs in URL paths.
4. **Mount the web widget**:
   - Render `<ChatWidget />` from `@n2ns/aidesk-widget` and import `@n2ns/aidesk-widget/styles.css`, or add the `@n2ns/aidesk-embed` script tag.
5. **Without a staff desk**: omit `agent` and `handoff` in `createChat(...)` and pass `handoffTool: false` to `createBasicTurnPlugin(...)` (no `transfer_to_human` tool, no announced-handoff detection); pass `enableHandoff={false}` on `<ChatWidget />` (or `data-enable-handoff="false"` / `enableHandoff: false` with `@n2ns/aidesk-embed`). A `POST /chat/handoff` without an `agent` answers `409` (`code: "chat_handoff_unavailable"`), and `ChatWidget` shows `strings.humanUnavailable` and hides the handoff button for that session.
6. **Shutdown**: `await app.close()` stops the chat through its `onClose` hook (open SSE streams end, timers stop, in-flight work finishes, the database closes).

See each package README for full API and configuration details, and [`docs/architecture.md`](./docs/architecture.md) for the design:
- [`packages/aidesk-core/README.md`](./packages/aidesk-core/README.md)
- [`packages/aidesk-tools/README.md`](./packages/aidesk-tools/README.md)
- [`packages/aidesk-web/README.md`](./packages/aidesk-web/README.md)
- [`packages/aidesk-telegram/README.md`](./packages/aidesk-telegram/README.md)
- [`packages/aidesk-widget/README.md`](./packages/aidesk-widget/README.md)
- [`packages/aidesk-embed/README.md`](./packages/aidesk-embed/README.md)

## Build and Test

Requires Node.js 24 or later. Run everything from the repository root:

```bash
npm ci
npm run build      # all 6 packages in dependency order
npm run typecheck  # all 6 packages (including tests) and examples
npm test           # every package's tests (they use temporary SQLite files)
```

A single package runs with `-w`, for example `npm test -w packages/aidesk-core`. Verify a package's tarball contents with `npm pack --dry-run -w packages/<name>`.

The CI workflow (`.github/workflows/ci.yml`) runs the same build, typecheck and tests on every push to `main` and every pull request.

## Releasing

All packages share one version. Pushing a tag `v<version>` runs `.github/workflows/publish.yml`: it checks that the tag matches every package's version (and that the packages built on `@n2ns/aidesk-core` depend on `^<version>` of it, `@n2ns/aidesk-embed` on that of `@n2ns/aidesk-widget`, and `@n2ns/aidesk-telegram` on that of `@n2ns/aidesk-web`), builds and tests, then publishes `@n2ns/aidesk-core`, `@n2ns/aidesk-tools`, `@n2ns/aidesk-web`, `@n2ns/aidesk-telegram`, `@n2ns/aidesk-widget` and `@n2ns/aidesk-embed` in that order through npm Trusted Publishing. A rerun skips package versions that are already on npm.

## License

Licensed under the [Apache-2.0 License](./LICENSE). Each package ships the same `LICENSE` file.
