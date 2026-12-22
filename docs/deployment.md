# Deployment

The standalone n2n-aidesk service: one Node.js process per website, started with one configuration file. It serves the chat window (`GET /widget.js`), the chat API of `@n2ns/aidesk-web`, the window settings (`GET /chat/config`) and, when configured, the Telegram support group (and private chats with the bot) of `@n2ns/aidesk-telegram`; it reaches the site's business logic through its MCP server or OpenAPI document (`@n2ns/aidesk-tools`). Conversations are stored in one SQLite file on the service's disk; no database server or Redis is needed.

## Overview

A website does not install or assemble the packages: it runs the n2n-aidesk service, the application in [`service/`](../service), next to it, and adds one script tag to its pages. The site's own backend can be any framework or language; it talks to the service only over HTTP. The sections below describe every step and every configuration field.

1. **Install it on the server** from npm, by version: `npm install @n2ns/aidesk-service@<version>` in a directory of its own. The server needs Node.js 24 or later and nothing else (no build, no database server).
2. **Write its configuration**, one JSON file: the address to listen on, the SQLite file, the site's origins, the model API, the assistant's instructions and knowledge files, the site's languages, and optionally the site's tools (`site`) and the Telegram support group (`telegram`):

   ```json
   {
     "listen": { "host": "127.0.0.1", "port": 3000 },
     "trustProxy": 1,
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
3. **Start it** with the system's process manager: `node /opt/n2n-aidesk/node_modules/@n2ns/aidesk-service/dist/main.js --config /etc/n2n-aidesk/config.json`. The database and its schema are created on the first start. Run one process per site.
4. **Put it behind HTTPS** with a reverse proxy, for example as `chat.example.com` (response buffering off for the SSE path `GET /chat/:sessionId/events`). Keep session IDs out of proxy logs.
5. **Add the chat window** to every page of the site, whatever its framework, with one tag before `</body>`:

   ```html
   <script src="https://chat.example.com/widget.js" defer></script>
   ```

   The window reads its settings (languages, whether handoff and location sharing are on, action buttons) from the service (`GET /chat/config`). React sites may render `ChatWidget` from `@n2ns/aidesk-widget` instead.

With `telegram` configured, the conversation is handed to staff in the support group's forum topics: staff answer in the topic the handoff opens and send `/close` to give it back to the AI; point the bot's webhook at `https://chat.example.com/telegram/webhook` with the configured secret. `telegram.privateChats: true` also lets visitors chat with the bot privately, with the same AI, tools and handoff. Without `telegram` the site is AI only: the chat window has no handoff button and contact details are never asked for.

The service calls Telegram's `getMe` at startup and caches the bot username. Restart after renaming the bot. In both the support group and private chats, commands without a suffix or with this bot's username work as usual. Commands addressed to another bot are silently ignored. If `getMe` fails, commands without a suffix still work and addressed commands retry the lookup.

**Upgrading an existing Telegram installation and changing groups:** Start the upgraded service once with the **original** `telegram.supportChatId` and wait for startup to complete. Only then change the group and restart. The first Telegram agent startup permanently associates old numeric topic IDs with the configured group. Using the new group first could send messages to unrelated topics with the same number. After a group change, conversations with unreachable topics return to AI and the next handoff opens a topic in the new group.

For a runnable local demo of the chat window with a fake model (no API keys required), built directly on `@n2ns/aidesk-core`, `@n2ns/aidesk-web` and `@n2ns/aidesk-embed`, see [`examples/`](../examples).

## Steps

1. **Install it on the server** from npm (Node.js 24 or later), for example under `/opt/n2n-aidesk`, pinned to one version:

   ```bash
   mkdir -p /opt/n2n-aidesk && cd /opt/n2n-aidesk
   echo '{"private": true}' > package.json
   npm install --omit=dev --save-exact @n2ns/aidesk-service@<version>
   ```

   This installs the service and the `@n2ns/aidesk-*` packages of the same release. Keep `package.json` and `package-lock.json`: `npm ci` there installs exactly the same again. To upgrade, change the version and install again. Every release of the packages and the service has the same version number and is published from the repository's `v<version>` tag by GitHub Actions, with provenance.

2. **Write the configuration** (see [Configuration](#configuration)), for example `/etc/n2n-aidesk/config.json` with the instructions and knowledge files next to it. The file holds secrets (the model key, the site secret, the admin token, the bot token): make it readable by the service user only, for example `chown n2n-aidesk /etc/n2n-aidesk/config.json && chmod 600 /etc/n2n-aidesk/config.json`.

3. **Start it** with the system's process manager (for example a systemd service running as the service user):

   ```bash
   node /opt/n2n-aidesk/node_modules/@n2ns/aidesk-service/dist/main.js --config /etc/n2n-aidesk/config.json
   ```

   The schema of the SQLite file is created or upgraded at start. The service logs JSON lines to stdout. Request logs use route templates because the session ID grants access to the conversation. It stops on `SIGTERM` (or `SIGINT`): it stops taking requests, finishes the work in flight, closes the database and the connection to the site. Run one process per site and database file.

4. **Put it behind HTTPS**: a reverse proxy (nginx, Caddy, …) forwards a host name such as `chat.example.com` to `listen`; with exactly one trusted proxy and no direct access, set `trustProxy: 1` so rate limits use the visitor address supplied by that proxy. SSE (`GET /chat/:sessionId/events`) needs response buffering off for that path. Omit raw request URLs from proxy logs for chat and admin routes to keep session IDs private.

5. **Telegram** (optional): create the bot, add it as an admin of a supergroup with topics enabled, and point the bot's webhook at the service with the configured secret:

   ```bash
   curl "https://api.telegram.org/bot<botToken>/setWebhook" -d url=https://chat.example.com/telegram/webhook -d secret_token=<webhookSecret>
   ```

6. **Backups**: `backup` copies the database with SQLite's online backup while the service runs (never copy the live file). For example, a daily cron entry of the service user:

   ```cron
   15 3 * * * node /opt/n2n-aidesk/node_modules/@n2ns/aidesk-service/dist/main.js backup /var/backups/n2n-aidesk/chat-$(date +\%F).db --config /etc/n2n-aidesk/config.json
   ```

To upgrade, install the new version (`npm install --omit=dev --save-exact @n2ns/aidesk-service@<version>` in the install directory) and restart the service.

## Configuration

One JSON file, given with `--config`. Relative file paths in it are read relative to the file. Required fields are marked; the service refuses to start and names the first problem when a field is missing or wrong, or when a key is not one of the fields below (a misspelt key is reported, not ignored).

| Field | Meaning |
| --- | --- |
| `listen.host`, `listen.port` (required) | The address the service listens on (port 1–65535), for example `127.0.0.1` and `3000` behind a reverse proxy. |
| `trustProxy` | Default `false` uses the direct peer. A positive integer trusts that many proxy hops, starting at the service. Use it only with a fixed path that clients cannot shorten. `true` trusts the entire forwarded chain and requires a proxy that overwrites incoming forwarding headers. |
| `databasePath` (required) | The SQLite file; it and its directory are created when missing. |
| `origins` (required) | The site origins allowed to call the chat API from a browser, for example `["https://www.example.com"]` (scheme, host and port only). They are the CORS allow-list, and the chat routes (`POST /chat`, `POST /chat/handoff`, `GET /chat/:sessionId/messages`, `GET /chat/:sessionId/events`, `GET /chat/config`) answer HTTP 403 to a request whose `Origin` header is not in the list. A request without an `Origin` header is not checked; `/widget.js`, the Telegram webhook and the records API are not affected. |
| `model.baseUrl`, `model.apiKey`, `model.model` (required), `model.maxTokens`, `model.extraBody` | An OpenAI-compatible chat completions API (HTTP or HTTPS URL without embedded credentials), its key, the model, the longest reply in tokens (default 800; a longer reply is cut there and sent as far as it goes), and fields merged into every request as they are (for example `{ "thinking": { "type": "disabled" } }` for DeepSeek). Requests ask for token counts with `stream_options: { "include_usage": true }`, which `extraBody` can override. |
| `maxConcurrentModelRequests` | The most model requests running at once; the others wait their turn (default 4). |
| `limits` | `ipDaily` and `sessionDaily` (messages per day per visitor address and per conversation, default 100), `messageMinute` (default 10), `handoffMinute` (default 5), `idleMinutes` (a conversation with staff where nobody wrote for that long goes back to the AI, default 30), and `utcOffsetMinutes`: daily counts restart at midnight of that offset from UTC (for example `420` for UTC+7; default 0). Counters are kept in memory. |
| `web.maxStreamsPerSession` | Open chat windows (event streams) allowed per conversation (default 3). |
| `web.enableLocation` | Whether the chat window shows the share-location button (default `false`), delivered by `GET /chat/config`. An explicit `data-enable-location` attribute on the script tag or `enableLocation` prop on `ChatWidget` takes precedence. |
| `assistant.instructions` (required), `assistant.knowledge` | The AI's instructions, and the files of its knowledge (a list); their text becomes the system prompt, read at start. |
| `assistant.handoffToolDescription` | Replaces the description the AI gets of its handoff tool `transfer_to_human` (when to hand the conversation to staff). It needs `telegram`: without it the AI has no handoff tool. |
| `languages` (required) | The site's languages, the first being the default: `[{ "locale": "en", "handoffPhrases": ["…"], "texts": { … } }]`. `handoffPhrases` lists phrases that announce a handoff in that language, so a reply saying it connects a person hands over even when the model did not call the handoff tool. `texts` holds the visitor-facing texts of the language: `connecting`, `askContact`, `toolError`, `failureNote` (the staff note of a failed reply), `minuteLimit` and `dayLimit` (the rate-limit notices, written in full, with the assistant's name and contacts if wanted), `locationAccuracy` (the note after a shared location, `{meters}` being the accuracy, its spacing and brackets included, for example `" (ភាពជាក់លាក់ប្រហែល {meters} ម៉ែត្រ)"`), and `telegram` with the private-chat texts `welcome`, `unsupported`, `unavailable`, `humanActive`, `myLocation`, `noHuman`. English and Chinese have built-in texts; any other language needs all of them (the `telegram` ones, but `noHuman`, when `telegram.privateChats` is on). |
| `phone` | Phone-number recognition for one country: `countryCode` (digits, for example `"855"`), `trunkPrefix` (for example `"0"`, so `012 345 678` is read as `+85512345678`) and `digitSets` (strings of ten digits from zero to nine read as 0-9, for example Khmer `"០១២៣៤៥៦៧៨៩"`). Without it, only international numbers and plain 8-15 digit numbers are recognized. |
| `locationCountsTowardDailyLimit` | Whether a message that shares a location counts toward the daily message limit (default `true`). |
| `actions` | Action buttons: `[{ "name": "book", "label": { "en": "Book now" }, "message": { "en": "I want to book" } }]`, with a label and a message for every language. The name has 1 to 64 letters (a-z), digits, `-` or `_`, starting with a letter or digit. A tool result that names an action shows its button under the reply. |
| `site.mcpUrl` or `site.openApiUrl`, `site.secret` | The site's MCP server (Streamable HTTP), or the URL of its OpenAPI document (fetched at start; operations are called on its first same-origin `servers` URL (a different origin is rejected), or on the document's origin), and the shared secret sent as `Authorization: Bearer <secret>`. Both URLs must use https (http only for `localhost` and `127.0.0.1`). Without `site`, the AI has no site tools. |
| `site.eventsUrl` | Where the service sends its events (see [Events](./integration.md#events)), signed with `site.secret`. HTTPS is required except on loopback. Embedded credentials prevent startup. Redirects count as failures. |
| `site.settingsTool` | The name of a site tool the service reads once per turn for that turn's settings: added instructions, limits and rate-limit and tool texts (see [Site settings](./integration.md#site-settings)). It needs `site.mcpUrl` or `site.openApiUrl`, and is not offered to the AI. |
| `site.beforeTurnTool`, `site.afterTurnTool` | The names of the site tools the service calls in each turn the AI answers: before the model, which may answer the turn instead, and with the final reply, which may replace it (see [Turn tools](./integration.md#turn-tools)). Each needs `site.mcpUrl` or `site.openApiUrl`, and is not offered to the AI. |
| `site.knowledge` | `refreshMinutes` (how often the site's resources are read again, default 5) and `results` (how many found resources a turn gets, default 5), positive integers (see [Site knowledge](./integration.md#site-knowledge)). Site knowledge is on whenever the site's MCP server declares resources; the field needs `site.mcpUrl`. |
| `adminToken` | The token of the records API (see [Records API](./integration.md#records-api)); without it the API is off. |
| `alerts.telegramChatId` | A Telegram chat (for example an operations group) the bot tells when the model API refuses the key (HTTP 401, 403) or the balance (402), at most once a day per reason, in `telegram.staffLanguage`. Needs `telegram`. |
| `telegram.botToken`, `telegram.supportChatId`, `telegram.webhookSecret` | The Telegram bot, the support supergroup (forum topics) and the webhook secret. Without `telegram` there is no handoff: the chat window has no handoff button and contact details are never asked for. |
| `telegram.privateChats` | `true` lets visitors also chat with the bot privately, with the same AI, tools and handoff (default `false`). |
| `telegram.staffLanguage` | The language of the texts staff read in the support group, `"en"` or `"zh"` (default `"en"`). |
| `telegram.notices` | Replaces any of the support group's notices: `closed`, `humanNonText`, `closedNonText`, `reopenedWeb`, `reopenedTelegram`, `anonymousAdminReminder`, `mainAreaReminder`, `unknownCommand`. The last notice answers unknown slash commands without a suffix or addressed to this bot. Both `/close` and `/close@BotName` are case-insensitive. |
| `telegram.staffTexts` | Replaces any of the texts staff read in a handoff topic: `languageName` (per locale), `speakers` (`user`, `assistant`, `agent`) with `historyLine` (`"{speaker}：{content}"`), `client` and `heading` (per channel, `web` and `telegram`), `source` (`button`, `system`, `customerRequest`), `replyHint`, `contact` (`"{contact}"`), `label` (`"{label}"`, the topic subject), `history`, `noHistory`, `customer` (`"{text}"`), `customerLocation` (`"{accuracy}"`, the accuracy note in the staff language), `presence` (`left`, `back`, `notThere`, `idle` with `"{minutes}"`) and `deliveryFailed`. Texts not given stay the built-in ones of `staffLanguage`. |

A complete example:

```json
{
  "listen": { "host": "127.0.0.1", "port": 3000 },
  "trustProxy": 1,
  "databasePath": "/var/lib/n2n-aidesk/chat.db",
  "origins": ["https://www.example.com"],
  "model": { "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-…", "model": "gpt-4o-mini", "maxTokens": 800 },
  "maxConcurrentModelRequests": 4,
  "assistant": { "instructions": "instructions.md", "knowledge": ["faq.md", "prices.md"] },
  "languages": [{ "locale": "en", "handoffPhrases": ["connecting you to a colleague"] }, { "locale": "zh" }],
  "phone": { "countryCode": "855", "trunkPrefix": "0", "digitSets": ["០១២៣៤៥៦៧៨៩"] },
  "locationCountsTowardDailyLimit": false,
  "actions": [{ "name": "book", "label": { "en": "Book now", "zh": "立即预订" }, "message": { "en": "I want to book", "zh": "我要预订" } }],
  "site": { "mcpUrl": "https://www.example.com/mcp", "secret": "…", "eventsUrl": "https://www.example.com/n2n-aidesk/events" },
  "adminToken": "…",
  "telegram": { "botToken": "123456:…", "supportChatId": "-100…", "webhookSecret": "…", "privateChats": false, "staffLanguage": "zh" }
}
```

## Adding the chat to a website

Every site adds the chat window with one tag and puts its origin into `origins`; the window reads its settings (`GET /chat/config`) from the service.

A site with a strict Content Security Policy needs the service's host in `script-src` and `connect-src`. The window's styles are attached as a constructed style sheet, which `style-src` without `'unsafe-inline'` allows. In a browser without constructed style sheets the window falls back to a `<style>` element that carries the nonce of the script tag (`<script nonce="…" src="…/widget.js">`, or `data-nonce="…"` on the tag), so give the tag the page's nonce.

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

  React sites may use the React component of the chat window instead (see `@n2ns/aidesk-widget`).

Then fill in the configuration for the site: its origin in `origins`, and, for its business logic, `site` (MCP server or OpenAPI document and the shared secret).
