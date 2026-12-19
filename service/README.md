# n2n-chat service

The standalone n2n-chat service: one Node.js process per website, started with one configuration file. It serves the chat window (`GET /widget.js`), the chat API of `@n2ns/chat-web`, the window settings (`GET /chat/config`) and, when configured, the Telegram support group (and private chats with the bot) of `@n2ns/chat-telegram`; it reaches the site's business logic through its MCP server or OpenAPI document (`@n2ns/chat-tools`). Conversations are stored in one SQLite file on the service's disk; no database server or Redis is needed.

## Deployment

1. **Build the release** on a build machine with this repository (Node.js 24 or later, access to the npm registry):

   ```bash
   npm ci
   npm run package -w service   # release/n2n-chat-service-<version>.tar.gz
   ```

   The package holds the compiled code and its production dependencies; the server needs Node.js 24 or later and nothing else (no `npm install`, no build).

2. **Install it on the server**, for example under `/opt/n2n-chat`, as a user of its own:

   ```bash
   tar -xzf n2n-chat-service-<version>.tar.gz -C /opt
   ln -sfn /opt/n2n-chat-service-<version> /opt/n2n-chat
   ```

3. **Write the configuration** (see Configuration), for example `/etc/n2n-chat/config.json` with the instructions and knowledge files next to it. The file holds secrets (the model key, the site secret, the admin token, the bot token): make it readable by the service user only, for example `chown n2n-chat /etc/n2n-chat/config.json && chmod 600 /etc/n2n-chat/config.json`.

4. **Start it** with the system's process manager (for example a systemd service running as the service user):

   ```bash
   node /opt/n2n-chat/service/dist/main.js --config /etc/n2n-chat/config.json
   ```

   The schema of the SQLite file is created or upgraded at start. The service logs JSON lines to stdout. It stops on `SIGTERM` (or `SIGINT`): it stops taking requests, finishes the work in flight, closes the database and the connection to the site. Run one process per site and database file.

5. **Put it behind HTTPS**: a reverse proxy (nginx, Caddy, …) forwards a host name such as `chat.example.com` to `listen`; set `trustProxy: true` so rate limits see the visitors' addresses. SSE (`GET /chat/:sessionId/events`) needs response buffering off for that path.

6. **Telegram** (optional): create the bot, add it as an admin of a supergroup with topics enabled, and point the bot's webhook at the service with the configured secret:

   ```bash
   curl "https://api.telegram.org/bot<botToken>/setWebhook" -d url=https://chat.example.com/telegram/webhook -d secret_token=<webhookSecret>
   ```

7. **Backups**: `backup` copies the database with SQLite's online backup while the service runs (never copy the live file). For example, a daily cron entry of the service user:

   ```cron
   15 3 * * * node /opt/n2n-chat/service/dist/main.js backup /var/backups/n2n-chat/chat-$(date +\%F).db --config /etc/n2n-chat/config.json
   ```

To upgrade, install the new release next to the old one, switch the link and restart the service.

## Configuration

One JSON file, given with `--config`. Relative file paths in it are read relative to the file. Required fields are marked; the service refuses to start and names the first problem when a field is missing or wrong, or when a key is not one of the fields below (a misspelt key is reported, not ignored).

| Field | Meaning |
| --- | --- |
| `listen.host`, `listen.port` (required) | The address the service listens on, for example `127.0.0.1` and `3000` behind a reverse proxy. |
| `trustProxy` | `true` behind a reverse proxy, so the visitor's address comes from `X-Forwarded-For` (default `false`). |
| `databasePath` (required) | The SQLite file; it and its directory are created when missing. |
| `origins` (required) | The site origins allowed to call the chat API from a browser, for example `["https://www.example.com"]` (scheme, host and port only). |
| `model.baseUrl`, `model.apiKey`, `model.model` (required), `model.maxTokens` | An OpenAI-compatible chat completions API, its key, the model, and the longest reply in tokens (default 800). |
| `maxConcurrentModelRequests` | The most model requests running at once; the others wait their turn (default 4). |
| `assistant.instructions` (required), `assistant.knowledge` | The AI's instructions, and the files of its knowledge (a list); their text becomes the system prompt, read at start. |
| `languages` (required) | The site's languages, the first being the default: `[{ "locale": "en", "handoffPhrases": ["…"] }]`. `handoffPhrases` lists phrases that announce a handoff in that language, so a reply saying it connects a person hands over even when the model did not call the handoff tool. |
| `phone` | Phone-number recognition for one country: `countryCode` (digits, for example `"855"`), `trunkPrefix` (for example `"0"`, so `012 345 678` is read as `+85512345678`) and `digitSets` (strings of ten digits from zero to nine read as 0-9, for example Khmer `"០១២៣៤៥៦៧៨៩"`). Without it, only international numbers and plain 8-15 digit numbers are recognized. |
| `locationCountsTowardDailyLimit` | Whether a message that shares a location counts toward the daily message limit (default `true`). |
| `actions` | Action buttons: `[{ "name": "book", "label": { "en": "Book now" }, "message": { "en": "I want to book" } }]`, with a label and a message for every language. A tool result that names an action shows its button under the reply. |
| `site.mcpUrl` or `site.openApiUrl`, `site.secret` | The site's MCP server (Streamable HTTP), or the URL of its OpenAPI document (fetched at start; operations are called on its first `servers` URL, or on the document's origin), and the shared secret sent as `Authorization: Bearer <secret>`. Both URLs must use https (http only for `localhost` and `127.0.0.1`). Without `site`, the AI has no site tools. |
| `site.eventsUrl` | Where the service sends its events (see Events), signed with `site.secret`. |
| `adminToken` | The token of the records API (see Records API); without it the API is off. |
| `telegram.botToken`, `telegram.supportChatId`, `telegram.webhookSecret` | The Telegram bot, the support supergroup (forum topics) and the webhook secret. Without `telegram` there is no handoff: the chat window has no handoff button and contact details are never asked for. |
| `telegram.privateChats` | `true` lets visitors also chat with the bot privately, with the same AI, tools and handoff (default `false`). |
| `telegram.staffLanguage` | The language of the texts staff read in the support group, `"en"` or `"zh"` (default `"en"`). |

A complete example:

```json
{
  "listen": { "host": "127.0.0.1", "port": 3000 },
  "trustProxy": true,
  "databasePath": "/var/lib/n2n-chat/chat.db",
  "origins": ["https://www.example.com"],
  "model": { "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-…", "model": "gpt-4o-mini", "maxTokens": 800 },
  "maxConcurrentModelRequests": 4,
  "assistant": { "instructions": "instructions.md", "knowledge": ["faq.md", "prices.md"] },
  "languages": [{ "locale": "en", "handoffPhrases": ["connecting you to a colleague"] }, { "locale": "zh" }],
  "phone": { "countryCode": "855", "trunkPrefix": "0", "digitSets": ["០១២៣៤៥៦៧៨៩"] },
  "locationCountsTowardDailyLimit": false,
  "actions": [{ "name": "book", "label": { "en": "Book now", "zh": "立即预订" }, "message": { "en": "I want to book", "zh": "我要预订" } }],
  "site": { "mcpUrl": "https://www.example.com/mcp", "secret": "…", "eventsUrl": "https://www.example.com/n2n-chat/events" },
  "adminToken": "…",
  "telegram": { "botToken": "123456:…", "supportChatId": "-100…", "webhookSecret": "…", "privateChats": false, "staffLanguage": "zh" }
}
```

## Adding the chat to a website

Every site adds the chat window with one tag and puts its origin into `origins`; the window reads its settings (`GET /chat/config`) from the service.

- **Laravel**: add the tag to the main Blade layout (for example `resources/views/layouts/app.blade.php`), before `</body>`:

  ```html
  <script src="https://chat.example.com/widget.js" defer></script>
  ```

- **Next.js**: add it once in the root layout (`app/layout.tsx`) with `next/script`:

  ```tsx
  import Script from "next/script";

  // inside <body>
  <Script src="https://chat.example.com/widget.js" strategy="afterInteractive" />
  ```

  React sites may use the React component of the chat window instead (see `@n2ns/chat-widget`).

Then fill in the configuration for the site: its origin in `origins`, and, for its business logic, `site` (MCP server or OpenAPI document and the shared secret).

## Records API

With `adminToken` in the configuration, the site's admin pages can read conversations (`Authorization: Bearer <adminToken>`; no token or a wrong one answers 401; without `adminToken` the routes do not exist):

- `GET /admin/sessions?locale=&mode=ai|human&q=&limit=50&offset=0`: `{ total, items }`, newest activity first; each item has `id`, `channel`, `locale`, `mode`, `createdAt`, `lastMessageAt`, `messageCount`. `q` matches any message text literally; `limit` is at most 200.
- `GET /admin/sessions/:id`: the conversation with all its messages (`role`, `content`, `status`, `model`, token counts, `staffNote`, `createdAt`) and `tokens: { prompt, completion }`; 404 for an unknown id.

## Events

With `site.eventsUrl` in the configuration, the service sends the site `session_started`, `handoff_started` and `handoff_closed` events, signed with `site.secret` (header `X-N2n-Signature`), retried with backoff; see "Site Events" in the `@n2ns/chat-core` README for the bodies and the signature.
