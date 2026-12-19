# `@n2ns/chat-admin`

Read-only conversation records queries, Fastify routes, and React components for `@n2ns/chat-core` tables (`chat_sessions` and `chat_messages`).

## Subpaths

- **`@n2ns/chat-admin/queries`**: `listSessions(db, filters)` (locale, mode, channel, contact/message text search, date range, pagination) and `getSession(db, id)` (session metadata, token/model totals, and chronological messages).
- **`@n2ns/chat-admin/server`**: `chatAdminRoutes({ db, preHandler, prefix?, enrichSessions?, enrichSession? })` exposing read-only `GET /sessions` and `GET /sessions/:id`. **`preHandler` is required** (passing `undefined`, an empty array, or a non-function throws at registration) because these endpoints return sensitive customer data including visitor IP addresses, contact details, and full conversation transcripts.
- **`@n2ns/chat-admin/react`**: `ChatSessionList`, `ChatSessionDetail`, and `ChatTranscript` components with built-in `en` and `zh` strings plus `extraColumns` and `extraFacts` slots for site-specific fields.
- **`@n2ns/chat-admin/styles.css`**: Overridable standalone styles using `--chat-admin-*` custom properties.

## Installation

Install the package and only the peer dependencies needed by the subpaths you use (`fastify` `^5.0.0` for `/server`, `react` `^19.0.0` for `/react`):

```bash
npm i @n2ns/chat-admin @n2ns/chat-core
```

## Example

```ts
import Fastify from "fastify";
import { chatAdminRoutes } from "@n2ns/chat-admin/server";

const app = Fastify();
await app.register(
  chatAdminRoutes({
    db: pool,
    prefix: "/admin/chat",
    preHandler: requireAdminAuth,
  }),
);
```

## Testing

Run from the root of the [n2n-chat repository](https://github.com/n2ns/n2n-chat) after `npm ci`:

```bash
npm run build -w packages/chat-core -w packages/chat-admin
npm test -w packages/chat-admin

# Full PostgreSQL integration test against an empty database:
createdb chat_admin_test
CHAT_ADMIN_TEST_DATABASE_URL="postgres:///chat_admin_test?host=/var/run/postgresql" npm test -w packages/chat-admin
dropdb chat_admin_test
```

## License

[Apache-2.0](./LICENSE)
