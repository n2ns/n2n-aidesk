# Local End-to-End Example

A runnable example combining `@n2ns/aidesk-core`, `@n2ns/aidesk-web`, and `@n2ns/aidesk-embed` with a fake `LlmClient` (no OpenAI or Telegram credentials required).

## Prerequisites

- Node.js 24+
- Packages built from the repository root (`npm ci && npm run build`)

## Run

```bash
DATABASE_PATH=/tmp/n2n_aidesk_demo.db node examples/server.ts
```

The service creates the SQLite file and its schema on start.

Open <http://127.0.0.1:3000> in your browser and click the chat button in the bottom-right corner to chat in English or Chinese.

When finished:

```bash
rm -f /tmp/n2n_aidesk_demo.db /tmp/n2n_aidesk_demo.db-wal /tmp/n2n_aidesk_demo.db-shm
```
