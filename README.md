# n2n-chat

Version `0.1.0`. Licensed under [Apache-2.0](./LICENSE).

## Goal

n2n-chat provides online AI customer support for websites.

- A visitor chats with an AI assistant on the website; the assistant answers from the site's own knowledge.
- When the assistant cannot help, or the visitor asks for a person, the conversation is handed to the site's staff, who reply from their support group; the visitor keeps chatting in the same window.
- Any website can add it quickly, whatever its framework, backend language or database. The site's own database is left untouched.
- Each site's business logic and business data stay with the site; n2n-chat provides what every site needs in the same way.

## Packages

| Package | Path | Purpose | Dependencies |
| --- | --- | --- | --- |
| `@n2ns/chat-core` | [`packages/chat-core`](./packages/chat-core) | `createChat()`: session and message storage, OpenAI-compatible LLM client, single-turn AI orchestration, human handoff, per-session serialization across processes, idle handback, rate limits (Redis or in-process), the delivery outbox, events, the migration runner, the customer and agent channel interfaces, optional `helpers`, and `migrations/` (`0001` to `0004`) | `ajv` (`^8.20.0`); Peer: `pg` (`^8.0.0`) |
| `@n2ns/chat-tools` | [`packages/chat-tools`](./packages/chat-tools) | Site business-logic `ToolProvider` adapters: Streamable HTTP MCP client (`createMcpToolProvider`) and OpenAPI 3.x HTTP tool adapter (`createOpenApiToolProvider`) with shared-secret Bearer auth, origin pinning, timeouts and response size limits | `@n2ns/chat-core` (`^0.1.0`), `@modelcontextprotocol/sdk` (`^1.32.3`), `ajv` (`^8.20.0`) |
| `@n2ns/chat-web` | [`packages/chat-web`](./packages/chat-web) | The web customer channel: `POST /chat`, `POST /chat/handoff`, `GET /chat/:sessionId/messages`, the SSE stream `GET /chat/:sessionId/events` ([protocol](./docs/protocol.md)), and web presence notices (left / back / not there) | `@n2ns/chat-core` (`^0.1.0`); Peer: `fastify` (`^5.0.0`) |
| `@n2ns/chat-telegram` | [`packages/chat-telegram`](./packages/chat-telegram) | Telegram roles: the support supergroup's forum topics as the staff desk (`/agent`), private chats with the bot as a customer channel (`/customer`), one webhook for both (`/webhook`), operations alerts (`/alert`), the Bot API client (`/bot`), built-in `en`/`zh` texts, and `migrations/` (`0001_telegram.sql`, `0002_inbound_outbox.sql`, `0003_drop_agent_delivery_columns.sql`) | `@n2ns/chat-core` (`^0.1.0`); Peer: `fastify` (`^5.0.0`) |
| `@n2ns/chat-widget` | [`packages/chat-widget`](./packages/chat-widget) | Framework-agnostic React chat widget (`ChatWidget`) with built-in `en`/`zh` texts and overridable CSS variables (`styles.css`) targeting the `@n2ns/chat-web` routes | Peer: `react` (`^19.0.0`), `react-dom` (`^19.0.0`) |
| `@n2ns/chat-embed` | [`packages/chat-embed`](./packages/chat-embed) | One `<script>` file that mounts the widget in a Shadow DOM on any page, React bundled in | none at runtime |
| `@n2ns/chat-admin` | [`packages/chat-admin`](./packages/chat-admin) | Conversation records: SQL reads (`/queries`), read-only Fastify routes guarded by the host (`/server`), React list, detail and transcript components (`/react`) | `@n2ns/chat-core` (`^0.1.0`); Peer: `fastify`, `react` (each only for its subpath) |
| `@n2ns/chat-eval` | [`packages/chat-eval`](./packages/chat-eval) | Offline evaluation of a site's assistant: suite runner, checks, LLM judge, Markdown and JSON reports, CI exit code | `@n2ns/chat-core` (`^0.1.0`) |

The repository is an npm workspaces monorepo (`packages/*`) with one root `package-lock.json`. Each package keeps its own `package.json`, `tsconfig.json`, `build` and `test` scripts. The packages built on `@n2ns/chat-core` depend on it by version range; inside the repository that range resolves to the local workspace.

## Installing in a Host Application

Install the packages from npm. Node.js 24 or later is required on the server.

```bash
# Server: storage and AI turns (PostgreSQL) and the web channel's routes (Fastify)
npm i @n2ns/chat-core @n2ns/chat-web fastify pg @fastify/cors @fastify/rate-limit
npm i -D @types/pg # for TypeScript projects

# Optional: Telegram support-group handoff channel and private customer bot
npm i @n2ns/chat-telegram

# Browser: React chat widget (or use @n2ns/chat-embed for a standalone script / non-React bundler)
npm i @n2ns/chat-widget react react-dom
```

`fastify`, `pg`, `react` and `react-dom` are peer dependencies: install them once in the host application so every package uses the same copy. Linking the packages from a local checkout (`file:` dependencies or `npm link`) resolves them from the checkout's own `node_modules` instead, which can load a second `react` in frontend bundlers and conflicting `fastify` type declarations.

## Quick Start

A site with AI answers, a web chat window, and human handoff to a Telegram support group, from `@n2ns/chat-core`, `@n2ns/chat-web` and `@n2ns/chat-telegram`:

```ts
import Fastify from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import pg from "pg";
import { createChat, createOpenAiClient } from "@n2ns/chat-core";
import { createBasicTurnPlugin, createDefaultHandoffPlugin } from "@n2ns/chat-core/helpers";
import { webChannel } from "@n2ns/chat-web";
import { createTelegramBot } from "@n2ns/chat-telegram/bot";
import { telegramAgent } from "@n2ns/chat-telegram/agent";
import { telegramWebhook } from "@n2ns/chat-telegram/webhook";

const env = process.env;
const db = new pg.Pool({ connectionString: env.DATABASE_URL, max: 20 });
const bot = createTelegramBot({ token: env.TELEGRAM_BOT_TOKEN!, chatId: env.SUPPORT_CHAT_ID! });

const chat = createChat({
  db,
  llm: createOpenAiClient({ baseUrl: "https://api.openai.com/v1", apiKey: env.OPENAI_API_KEY!, model: "gpt-4o-mini", maxTokens: 800 }),
  // the site's knowledge lives in the system prompt (or in your own TurnPlugin)
  turn: createBasicTurnPlugin({ locales: ["en", "zh"], system: "You answer questions about Example Ltd. …" }),
  handoff: createDefaultHandoffPlugin({ locale: "en" }),
  agent: telegramAgent({ bot, supportChatId: env.SUPPORT_CHAT_ID!, webhook: telegramWebhook({ bot, secret: env.TELEGRAM_WEBHOOK_SECRET! }) }),
  customers: [webChannel()],
});
await chat.migrate();

const app = Fastify({ trustProxy: true });
await app.register(cors, { origin: ["https://www.example.com"] });
await app.register(rateLimit, { global: false });
await app.register(chat.fastify); // web routes, POST /telegram/webhook, background jobs on onReady/onClose
await app.listen({ port: 3000, host: "0.0.0.0" });
```

In the browser, either render the React component:

```tsx
import { ChatWidget } from "@n2ns/chat-widget";
import "@n2ns/chat-widget/styles.css";

<ChatWidget apiUrl="https://api.example.com" locale="en" assistantName="Example Support" />;
```

or add one script tag to any page (or `npm i @n2ns/chat-embed` and `import { mount } from "@n2ns/chat-embed"`):

```html
<script src="https://cdn.jsdelivr.net/npm/@n2ns/chat-embed@0.1.0/dist/chat-embed.js" data-api-url="https://api.example.com" data-locale="en" defer></script>
```

Set the bot's webhook to `https://api.example.com/telegram/webhook` with the same `secret_token`. Staff answer in the forum topic the handoff opens and send `/close` to give the conversation back to the AI. To let Telegram users chat with the bot as customers, add `telegramCustomer({ bot, webhook })` from `@n2ns/chat-telegram/customer` to `customers` (pass the same `webhook` object to both roles).

### Pure AI site (no human handoff)

If your site only needs AI answers without a staff desk:

- On the server, omit `agent` and `handoff` in `createChat(...)`, and pass `handoffTool: false` to `createBasicTurnPlugin(...)` (this removes the `transfer_to_human` tool and disables announced-handoff detection).
- In the browser, pass `enableHandoff={false}` on `<ChatWidget />` (or `data-enable-handoff="false"` / `enableHandoff: false` with `@n2ns/chat-embed`).

```ts
const chat = createChat({
  db,
  llm: createOpenAiClient({ baseUrl: "https://api.openai.com/v1", apiKey: env.OPENAI_API_KEY!, model: "gpt-4o-mini", maxTokens: 800 }),
  turn: createBasicTurnPlugin({
    locales: ["en", "zh"],
    system: "You answer questions about Example Ltd. …",
    handoffTool: false,
  }),
  customers: [webChannel()],
});
```

```tsx
<ChatWidget apiUrl="https://api.example.com" locale="en" assistantName="Example Support" enableHandoff={false} />
```

If a client still calls `POST /chat/handoff` when no `agent` is configured, the server replies with `409` (`code: "chat_handoff_unavailable"`), and `ChatWidget` shows `strings.humanUnavailable` and hides the handoff button for that session.

For a complete runnable local demo using a fake `LlmClient` (no API keys required), `@n2ns/chat-web`, and `@n2ns/chat-embed`, see [`examples/`](./examples).

## Site Business Logic Integration

Each site keeps its own business logic and database; `n2n-chat` reaches them as tools the AI can call during a turn. Install `@n2ns/chat-tools` and pass a `ToolProvider` into `createBasicTurnPlugin({ ..., toolProvider })` (multi-round tool calls run automatically up to `maxToolRounds`, default `5`; tool failures are handed back to the model or turned into a safe fallback reply without returning `502`).

Every request from `@n2ns/chat-tools` sends `Authorization: Bearer <secret>`, pins all requests and redirects to the configured endpoint's origin, requires `https:` (allowing `http:` only for loopback hosts `localhost`, `127.0.0.0/8`, `::1`), and enforces per-request timeouts and response byte limits.

### 1. MCP (Primary)

Expose a Streamable HTTP MCP server from your site and connect with `createMcpToolProvider`:

```ts
import { createMcpToolProvider } from "@n2ns/chat-tools";
import { createBasicTurnPlugin } from "@n2ns/chat-core/helpers";

const toolProvider = createMcpToolProvider({
  url: "https://shop.example.com/mcp/chat",
  secret: process.env.N2N_CHAT_SECRET!,
});

const turn = createBasicTurnPlugin({
  locales: ["en", "zh"],
  system: "You are Example Store's support assistant.",
  toolProvider,
});
```

### 2. OpenAPI 3.x (Fallback)

If your site does not run an MCP server, expose authenticated HTTP JSON routes described by an OpenAPI 3.x document and connect with `createOpenApiToolProvider` (`document.servers` is ignored and external `$ref` values are rejected so every call stays pinned to `baseUrl`):

```ts
import { createOpenApiToolProvider } from "@n2ns/chat-tools";

const toolProvider = createOpenApiToolProvider({
  document: openApiJson,
  baseUrl: "https://shop.example.com",
  secret: process.env.N2N_CHAT_SECRET!,
});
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
  if (!verifyBearer(req, process.env.N2N_CHAT_SECRET ?? "")) {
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

Alternatively, expose ordinary Next.js Route Handlers (e.g. `app/api/chat-tools/orders/[orderId]/route.ts`) guarded by the same `verifyBearer` check and pass their OpenAPI 3.x document to `createOpenApiToolProvider`.

### How a Laravel Site Exposes Tools

See the runnable Laravel integration example in [`examples/laravel`](./examples/laravel):

- Uses the official `laravel/mcp` package (`Mcp::web('/mcp/chat', SupportChatServer::class)`) with `GetOrderStatusTool` and `CheckProductStockTool`.
- Protects the endpoint with [`VerifyN2nChatSecret`](./examples/laravel/app/Http/Middleware/VerifyN2nChatSecret.php) using `hash_equals` on `$request->bearerToken()`.
- Embeds the chat widget via a single `<script>` tag in [`resources/views/layouts/app.blade.php`](./examples/laravel/resources/views/layouts/app.blade.php).
- For Laravel versions older than 12.41.1, expose standard JSON API routes behind `VerifyN2nChatSecret` and connect via `createOpenApiToolProvider`.

## Package Relationships

- `@n2ns/chat-core` provides `createChat()`, which returns one `Chat` holding its storage (`chat.store`), per-session queue, live events and background jobs (there is no global runtime), plus the database contract (`ChatDb`), Redis contract (`ChatRedis`), LLM contract (`LlmClient`), `ToolProvider`, and plugin and channel interfaces (`TurnPlugin`, `HandoffPlugin`, `AgentChannel`).
- `@n2ns/chat-tools` implements `ToolProvider` for site business logic over MCP Streamable HTTP (`createMcpToolProvider`) and OpenAPI 3.x (`createOpenApiToolProvider`), consumed by `createBasicTurnPlugin` or a custom `TurnPlugin`.
- `@n2ns/chat-telegram` builds on `@n2ns/chat-core` with one role per Telegram use: the support group as the staff desk (`telegramAgent`, an `AgentChannel`), private chats with the bot as a customer channel (`telegramCustomer`), one `POST /telegram/webhook` for both (`telegramWebhook`), operations alerts (`telegramAlert`) and the Bot API client (`createTelegramBot`).
- `@n2ns/chat-web` is a customer channel (`webChannel()`, passed as `createChat({ customers })`); its routes call `chat.customerMessage` and `chat.requestHandoff`.
- `@n2ns/chat-widget` (and `@n2ns/chat-embed`, which bundles it) connects from the browser to the HTTP and SSE endpoints of `@n2ns/chat-web` (`POST /chat`, `POST /chat/handoff`, `GET /chat/:sessionId/messages`, `GET /chat/:sessionId/events`).
- `@n2ns/chat-admin` reads the stored conversations for the host's admin pages; `@n2ns/chat-eval` runs a site's assistant against test suites offline.

## Integration Overview

1. **Initialize PostgreSQL**: after creating the chat, `await chat.migrate()` applies the SQL files of `@n2ns/chat-core` and of the channel packages it uses (recorded in `n2n_chat_migrations`, safe when several processes start together). A host with its own migration tool applies the same files instead, in the same order: `node_modules/@n2ns/chat-core/migrations/` (`0001_core.sql` … `0004_web_streams.sql`), then for Telegram `node_modules/@n2ns/chat-telegram/migrations/` (`0001_telegram.sql`, `0002_inbound_outbox.sql`, `0003_drop_agent_delivery_columns.sql`). When upgrading an existing Telegram deployment to `0003_drop_agent_delivery_columns.sql`, upgrade the code of all processes first before running `0003`; because `chat.migrate()` applies all pending migrations at once, during a rolling deployment either stop the old processes first or apply migrations with the host's own migration tool.
2. **Create the chat once per site**:
   - Call `createChat({ db, redis, llm, turn, handoff, agent, customers, retentionDays, sessionLockTimeoutMs, logger, onEvent })` from `@n2ns/chat-core` (see [`packages/chat-core/examples/minimal.ts`](./packages/chat-core/examples/minimal.ts) in this repository for a complete, typechecked example; `examples/` is not included in the npm tarball):
     - `db` (`ChatDb`): a `pg.Pool` (`query` and `connect`).
     - `redis` (`ChatRedis`, optional): Redis client implementing `isReady` and `withCommandOptions(...).eval(...)`; without it rate limits count per process.
     - `llm` (`LlmClient`): OpenAI-compatible client via `createOpenAiClient()` from `@n2ns/chat-core` or a custom implementation.
     - `turn` (`TurnPlugin`; `createBasicTurnPlugin` from `@n2ns/chat-core/helpers` is a starting point): locale detection, rate-limit and contact rules, `limitNotice` returning `{ code, message }` (use `code: "chat_rate_limit"` for `@n2ns/chat-widget`), turn lifecycle hooks (`beforeModel`, `keepsPendingAction`, `modelRequest`, `selectCalls`, `finalize`, `failureNote`), and customer-facing notices. Hooks reach the chat's storage through `turn.store` and its model client through `turn.llm`.
     - `handoff` (`HandoffPlugin`, required with `agent`; `createDefaultHandoffPlugin` from `@n2ns/chat-core/helpers` gives `en`/`zh` defaults): topic label resolver, staff-side copy (including `staff.historyLine(role, content)`), presence notices and the optional `staff.deliveryFailed` notice.
     - `customers`: customer channels, such as `webChannel()` from `@n2ns/chat-web` and `telegramCustomer({ bot, webhook })` from `@n2ns/chat-telegram/customer`.
     - `agent` (optional): a factory `(chat) => AgentChannel` for the staff desk, such as `telegramAgent({ bot, supportChatId, webhook })` from `@n2ns/chat-telegram/agent`. A channel marks an error with `notDelivered: true` when it answered that nothing was posted, so a customer's retry is forwarded again (see the `@n2ns/chat-core` README).
     - `retentionDays` (default 365), `logger` (default `console`) and `onEvent` (events after commit, see the `@n2ns/chat-core` README).
3. **Configure Fastify**:
   - Register `@fastify/cors`, `@fastify/rate-limit`, and set `trustProxy` when behind a reverse proxy.
   - `await app.register(chat.fastify)`: every channel's routes (the web routes: [protocol](./docs/protocol.md)), started on `onReady` (idle handback sweep, channel jobs such as web presence, daily purge) and stopped on `onClose`. With Telegram roles, `chat.fastify` also mounts `POST /telegram/webhook` once.
   - Run as many API processes as needed against one database: sessions are serialized with PostgreSQL advisory locks, SSE streams get changes from other processes through `NOTIFY`, and background jobs run in one process at a time. Size the `pg.Pool` for the concurrent AI turns (each holds a connection while the model answers; see the `@n2ns/chat-core` README).
   - Treat the web UUIDv4 `sessionId` as a bearer credential: all web routes reject non-web channels with `404`, and host access logs should avoid recording raw session IDs in URL paths.
4. **Mount the web widget**:
   - Render `<ChatWidget />` from `@n2ns/chat-widget` and import `@n2ns/chat-widget/styles.css`, or add the `@n2ns/chat-embed` script tag.
5. **Shutdown**: `await app.close()` stops the chat through its `onClose` hook (open SSE streams end, timers stop, in-flight work finishes); then close the PostgreSQL pool and Redis client, which the host owns.

See each package README for full API and configuration details, and [`docs/architecture.md`](./docs/architecture.md) for the design:
- [`packages/chat-core/README.md`](./packages/chat-core/README.md)
- [`packages/chat-tools/README.md`](./packages/chat-tools/README.md)
- [`packages/chat-web/README.md`](./packages/chat-web/README.md)
- [`packages/chat-telegram/README.md`](./packages/chat-telegram/README.md)
- [`packages/chat-widget/README.md`](./packages/chat-widget/README.md)
- [`packages/chat-embed/README.md`](./packages/chat-embed/README.md)
- [`packages/chat-admin/README.md`](./packages/chat-admin/README.md)
- [`packages/chat-eval/README.md`](./packages/chat-eval/README.md)

## Build and Test

Requires Node.js 24 or later. Run everything from the repository root:

```bash
npm ci
npm run build      # all 8 packages in dependency order
npm run typecheck  # all 8 packages (including tests) and examples
npm test           # unit tests of every package; database tests are skipped

# Full integration tests against 3 empty PostgreSQL databases
# (chat-core and chat-web share CHAT_CORE_TEST_DATABASE_URL sequentially)
createdb n2n_chat_core_test
createdb n2n_chat_telegram_test
createdb n2n_chat_admin_test
CHAT_CORE_TEST_DATABASE_URL="postgres:///n2n_chat_core_test?host=/var/run/postgresql" \
CHAT_TELEGRAM_TEST_DATABASE_URL="postgres:///n2n_chat_telegram_test?host=/var/run/postgresql" \
CHAT_ADMIN_TEST_DATABASE_URL="postgres:///n2n_chat_admin_test?host=/var/run/postgresql" \
npm test
dropdb n2n_chat_core_test
dropdb n2n_chat_telegram_test
dropdb n2n_chat_admin_test
```

A single package runs with `-w`, for example `npm test -w packages/chat-core`. Verify a package's tarball contents with `npm pack --dry-run -w packages/<name>`.

The CI workflow (`.github/workflows/ci.yml`) runs the same build, typecheck, and all PostgreSQL integration suites against a PostgreSQL service on every push to `main` and every pull request.

## Releasing

All packages share one version. Pushing a tag `v<version>` runs `.github/workflows/publish.yml`: it checks that the tag matches every package's version (and that the packages built on `@n2ns/chat-core` depend on `^<version>` of it, `@n2ns/chat-embed` on that of `@n2ns/chat-widget`, and `@n2ns/chat-telegram` on that of `@n2ns/chat-web`), builds and tests with the integration suites, then publishes `@n2ns/chat-core`, `@n2ns/chat-web`, `@n2ns/chat-telegram`, `@n2ns/chat-widget`, `@n2ns/chat-embed`, `@n2ns/chat-admin` and `@n2ns/chat-eval` in that order through npm Trusted Publishing. A rerun skips package versions that are already on npm.

## License

Licensed under the [Apache-2.0 License](./LICENSE). Each package ships the same `LICENSE` file.
