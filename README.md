# n2n-aidesk

Version `0.1.2`. Licensed under [Apache-2.0](./LICENSE).

## Goal

n2n-aidesk provides online AI customer support for websites.

- A visitor chats with an AI assistant on the website; the assistant answers from the site's own knowledge.
- When the assistant cannot help, or the visitor asks for a person, the conversation is handed to the site's staff, who reply from their support group; the visitor keeps chatting in the same window.
- Any website can add it quickly, whatever its framework, backend language or database. The site's own database is left untouched.
- Each site's business logic and business data stay with the site; n2n-aidesk provides what every site needs in the same way.

## What it does

- **AI answers**: an OpenAI-compatible model answers visitors in the chat window, from the assistant's instructions, the knowledge files and the site's own knowledge, in the site's languages.
- **The site's business logic**: the AI calls the site's tools (an MCP server, or HTTP endpoints described by an OpenAPI document) to look things up and act, with the conversation's context; the site can also adjust each turn and take part in it.
- **Human handoff**: with a Telegram support group, a conversation goes to staff in a forum topic when the visitor asks for a person or the AI cannot help; staff answer there and give it back to the AI. Optionally, visitors can also chat with the Telegram bot privately.
- **Records and events**: the site's admin pages can read the conversations, and the site can receive events when a conversation starts and when a handoff starts or ends.

## Two ways to use it

- **Run the service** (`@n2ns/aidesk-service`): what a website normally does; the site keeps its own backend and adds the chat to its pages. See [Deployment](./docs/deployment.md).
- **Build your own server from the packages** (`@n2ns/aidesk-*`): for those who need to assemble the parts themselves. See [Using the packages directly](./docs/packages.md).

## Which sites it fits

Any website that wants AI customer support with an optional handoff to staff: its backend can be any framework or language (Laravel and Next.js examples are included), and its database stays untouched. The site's business logic stays on the site, behind an MCP server or HTTP endpoints. Each site runs its own service instance.

## Documentation

- [Deployment](./docs/deployment.md): installing the service from npm, the configuration, starting, HTTPS, Telegram, backups, adding the chat window to a site.
- [Site integration](./docs/integration.md): the site's tools over MCP or OpenAPI (with Next.js and Laravel), site settings, site knowledge, turn tools, events, the records API.
- [Using the packages directly](./docs/packages.md): the packages and how to assemble a server from them.
- [Development](./docs/development.md): building, testing and releasing.
- [Architecture](./docs/architecture.md) and the [chat protocol](./docs/protocol.md).
- [Examples](./examples): a local demo and a Laravel integration.

## License

Licensed under the [Apache-2.0 License](./LICENSE). Each package ships the same `LICENSE` file.

---

Built by [N2NS Lab](https://n2ns.com).
