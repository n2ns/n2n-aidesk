# n2n-chat architecture

This document lists the decided design. The goal is stated in the [README](../README.md#goal). A change that needs a different design updates this document first.

## Deployment shape

- n2n-chat is a standalone service. Each website runs its own copy; nothing is shared between sites.
- One instance per website. It is a single Node.js (TypeScript) process.
- The website's own backend and database are not involved in running it: the site may use any framework, backend language or database.

## Storage

- An embedded SQLite database (Node's built-in `node:sqlite`), one file on the service's local disk, in WAL mode.
- No database server and no Redis are required.
- Every write is its own short transaction; no transaction stays open while waiting for the model or for Telegram.
- Backups use SQLite's online backup, not a copy of the live file.
- The schema is created and upgraded by the service at start-up.

## Concurrency

- Requests of one conversation run one at a time through an in-process queue per conversation.
- Different conversations run in parallel; model and Telegram calls are asynchronous.
- A configurable limit caps concurrent model requests; requests above it wait.
- Agent replies to visitors are delivered by an in-process background task, in order per conversation.
- Rate-limit counters are kept in memory.

## Website integration

- The service serves the chat window itself. A site adds one tag: `<script src="https://<service>/widget.js" defer></script>`. The window runs inside a Shadow DOM, so it works on any page and the page's styles do not affect it.
- React sites may also use the React component of the chat window.
- The service accepts requests only from the site origins listed in its configuration.

## Site business logic

- The site's business logic and data stay on the site. The service reaches them as tools the AI can call.
- Primary: the site exposes an MCP server; the service is an MCP client and discovers the site's tools from it.
- Fallback for sites without MCP: HTTP endpoints described by an OpenAPI document, which the service turns into tools.
- Requests from the service to the site are authenticated with a shared secret set in both configurations.

## Human handoff

- Handoff to a Telegram support group is optional: it runs only when the bot token and group are configured.
- When it is not configured, the chat window has no handoff button and the service never asks for contact details.
- Staff answer in the forum topic the handoff opens and send `/close` to give the conversation back to the AI.

## Configuration

- One configuration file per instance: listen address, site origins, model provider and key, the AI's instructions and knowledge, the site's MCP server or OpenAPI document and its shared secret, and the optional Telegram bot and group.

## Packaging

- Releases are shipped as a ready-to-run package: compiled code with its dependencies, started with `node`, without `npm install` or a build step on the server.
