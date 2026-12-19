# n2n-chat service

The standalone n2n-chat service: one Node.js process per website, started with one configuration file. It serves the chat window (`GET /widget.js`), the chat API of `@n2ns/chat-web` and, when configured, the Telegram support group (and private chats with the bot) of `@n2ns/chat-telegram`, and reaches the site's business logic through its MCP server or OpenAPI document (`@n2ns/chat-tools`).

```bash
node service/dist/main.js --config /etc/n2n-chat/config.json
node service/dist/main.js backup /var/backups/n2n-chat.db --config /etc/n2n-chat/config.json
```

The service stops on `SIGTERM` (or `SIGINT`): it stops taking requests, finishes the work in flight, closes the database and the connection to the site. `backup` copies the database with SQLite's online backup while the service runs.

The configuration fields are described in [`src/config.ts`](./src/config.ts).
