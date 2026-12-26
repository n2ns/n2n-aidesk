# n2n-aidesk

Add an AI support chat to your website. When a visitor needs a person, your team can reply from a Telegram support group while the visitor stays in the same chat window.

[![npm](https://img.shields.io/npm/v/@n2ns/aidesk-service?style=flat&label=npm&color=007ec6)](https://www.npmjs.com/package/@n2ns/aidesk-service)
[![Monthly downloads](https://img.shields.io/npm/dm/@n2ns/aidesk-service?style=flat&label=Monthly%20downloads&color=2ea44f)](https://www.npmjs.com/package/@n2ns/aidesk-service)
[![CI](https://img.shields.io/github/actions/workflow/status/n2ns/n2n-aidesk/ci.yml?branch=main&style=flat&label=CI)](https://github.com/n2ns/n2n-aidesk/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/n2ns/n2n-aidesk?style=flat&label=License&color=64748b)](https://github.com/n2ns/n2n-aidesk/blob/main/LICENSE)
[![Stars](https://img.shields.io/github/stars/n2ns/n2n-aidesk?style=flat&label=Stars&color=e3b341&logo=github&cacheSeconds=300)](#-star-history)

[Try the local demo](#try-the-local-demo) · [Deploy the service](./docs/deployment.md) · [Connect your website](./docs/integration.md)

<p align="center">
  <img src="docs/images/local-chat.png" width="42%" alt="The local chat widget replies using the example model">
  <img src="docs/images/staff-reply.png" width="42%" alt="The same widget switches to human support and displays an agent reply">
</p>

*Left: the local demo. Right: a separate handoff test using a simulated Telegram Bot API and an incoming staff message.*

## Try the local demo

With Node.js 24+ and npm, run these commands from the repository root in a Unix shell. The demo uses a simulated model and a local SQLite file. It needs no API keys and leaves Telegram handoff disabled.

```bash
npm ci
npm run build
DATABASE_PATH=/tmp/n2n_aidesk_demo.db node examples/server.ts
```

Open <http://127.0.0.1:3000>, click the chat button at the bottom right and send `Hello`. You should see a demo reply quoting your message. Stop the server with Ctrl+C. The [example guide](./examples/README.md) includes cleanup instructions.

⭐ If this demo helped you try AI support chat on your own machine, [star n2n-aidesk on GitHub](https://github.com/n2ns/n2n-aidesk).

## Goal

Run one support service per website. Embed the chat with a script tag and keep conversations in the service's own SQLite database. Your application keeps its existing backend and decides which business operations to expose.

## What it does

- **AI answers**: an OpenAI-compatible model answers visitors in the chat window, from the assistant's instructions, the knowledge files and the site's own knowledge, in the site's languages.
- **The site's business logic**: the AI calls the site's tools (an MCP server, or HTTP endpoints described by an OpenAPI document) to look things up and act, with the conversation's context; the site can also adjust each turn and take part in it.
- **Human handoff**: with a Telegram support group, a conversation goes to staff in a forum topic when the visitor asks for a person or the AI cannot help; staff answer there and give it back to the AI. Optionally, visitors can also chat with the Telegram bot privately.
- **Records and events**: the site's admin pages can read the conversations, and the site can receive events when a conversation starts and when a handoff starts or ends.

## Two ways to use it

- **Run the service** (`@n2ns/aidesk-service`): what a website normally does; the site keeps its own backend and adds the chat to its pages. See [Deployment](./docs/deployment.md).
- **Build your own server from the packages** (`@n2ns/aidesk-*`): for those who need to assemble the parts themselves. See [Using the packages directly](./docs/packages.md).

## Documentation

- [Deployment](./docs/deployment.md): installing the service from npm, the configuration, starting, HTTPS, Telegram, backups, adding the chat window to a site.
- [Site integration](./docs/integration.md): the site's tools over MCP or OpenAPI (with Next.js and Laravel), site settings, site knowledge, turn tools, events, the records API.
- [Using the packages directly](./docs/packages.md): the packages and how to assemble a server from them.
- [Development](./docs/development.md): building, testing and releasing.
- [Architecture](./docs/architecture.md) and the [chat protocol](./docs/protocol.md).
- [Examples](./examples): a local demo and a Laravel integration.

## More from N2NS Lab

- [Laravel Site Stats](https://github.com/n2ns/laravel-site-stats) — Track visits and events for one or more sites in your own Laravel database.

## ⭐ Star History

<a href="https://www.star-history.com/#n2ns/n2n-aidesk&amp;Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=n2ns/n2n-aidesk&amp;type=Date&amp;theme=dark">
    <img src="https://api.star-history.com/svg?repos=n2ns/n2n-aidesk&amp;type=Date" alt="n2n-aidesk Star History" width="100%">
  </picture>
</a>

## License

Licensed under the [Apache-2.0 License](./LICENSE). Each package ships the same `LICENSE` file.

---

Built by [N2NS Lab](https://n2ns.com).
