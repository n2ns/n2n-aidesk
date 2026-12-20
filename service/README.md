# n2n-aidesk service

The standalone n2n-aidesk service: one Node.js process per website, started with one configuration file. It serves the chat window (`GET /widget.js`), the chat API of `@n2ns/aidesk-web`, the window settings (`GET /chat/config`) and, when configured, the Telegram support group (and private chats with the bot) of `@n2ns/aidesk-telegram`; it reaches the site's business logic through its MCP server or OpenAPI document (`@n2ns/aidesk-tools`). Conversations are stored in one SQLite file on the service's disk; no database server or Redis is needed.

How to build, install, configure and run it: [Deployment](../docs/deployment.md). How a site connects its business logic, settings, knowledge, turn tools, events and records: [Site integration](../docs/integration.md).
