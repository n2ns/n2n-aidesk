# Local End-to-End Example

A runnable example combining `@n2ns/chat-core`, `@n2ns/chat-web`, and `@n2ns/chat-embed` with a fake `LlmClient` (no OpenAI or Telegram credentials required).

## Prerequisites

- Node.js 24+
- PostgreSQL running locally
- Packages built from the repository root (`npm ci && npm run build`)

## Run

```bash
createdb n2n_chat_demo
DATABASE_URL="postgres:///n2n_chat_demo?host=/var/run/postgresql" node examples/server.ts
```

Open <http://127.0.0.1:3000> in your browser and click the chat button in the bottom-right corner to chat in English or Chinese.

When finished:

```bash
dropdb n2n_chat_demo
```
