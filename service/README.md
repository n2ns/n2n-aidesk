# n2n-chat service

The standalone n2n-chat service: one Node.js process per website, started with one configuration file. It serves the chat window (`GET /widget.js`), the chat API of `@n2ns/chat-web` and, when configured, the Telegram support group (and private chats with the bot) of `@n2ns/chat-telegram`, and reaches the site's business logic through its MCP server or OpenAPI document (`@n2ns/chat-tools`).

```bash
node service/dist/main.js --config /etc/n2n-chat/config.json
node service/dist/main.js backup /var/backups/n2n-chat.db --config /etc/n2n-chat/config.json
```

The service stops on `SIGTERM` (or `SIGINT`): it stops taking requests, finishes the work in flight, closes the database and the connection to the site. `backup` copies the database with SQLite's online backup while the service runs.

The configuration fields are described in [`src/config.ts`](./src/config.ts).

## Records API

With `adminToken` in the configuration, the site's admin pages can read conversations (`Authorization: Bearer <adminToken>`; no token or a wrong one answers 401; without `adminToken` the routes do not exist):

- `GET /admin/sessions?locale=&mode=ai|human&q=&limit=50&offset=0`: `{ total, items }`, newest activity first; each item has `id`, `channel`, `locale`, `mode`, `createdAt`, `lastMessageAt`, `messageCount`. `q` matches any message text literally; `limit` is at most 200.
- `GET /admin/sessions/:id`: the conversation with all its messages (`role`, `content`, `status`, `model`, token counts, `staffNote`, `createdAt`) and `tokens: { prompt, completion }`; 404 for an unknown id.

## Events

With `site.eventsUrl` in the configuration, the service sends the site `session_started`, `handoff_started` and `handoff_closed` events, signed with `site.secret` (header `X-N2n-Signature`), retried with backoff; see "Site Events" in the `@n2ns/chat-core` README for the bodies and the signature.
