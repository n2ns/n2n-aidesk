# `@n2ns/chat-widget`

Standalone React chat widget targeting the HTTP and SSE endpoints exposed by `@n2ns/chat-core` (`POST /chat`, `POST /chat/handoff`, `GET /chat/:sessionId/messages`, `GET /chat/:sessionId/events`). Ships with overridable CSS custom properties and does not depend on any specific frontend framework or i18n library.

## Installation and Build

The host application must provide `react` (`^19.0.0`) and `react-dom` (`^19.0.0`):

```bash
npm ci
npm run build
```

Build output is emitted to `dist/index.js`, `dist/index.d.ts`, and `dist/styles.css`. Host application dependency:

```json
{
  "dependencies": {
    "@n2ns/chat-widget": "file:../path/to/packages/chat-widget"
  }
}
```

## Integration

Import the component and stylesheet:

```tsx
import { ChatWidget } from "@n2ns/chat-widget";
import "@n2ns/chat-widget/styles.css";
```

### `ChatWidgetProps`

| Prop | Required | Description |
| --- | --- | --- |
| `apiUrl` | Yes | Base URL of the chat API (the widget calls `/chat`, `/chat/handoff`, `/chat/:id/messages`, `/chat/:id/events`) |
| `locale` | Yes | Active UI locale code sent with each request |
| `strings` | Yes | UI strings (`ChatStrings`): `open`, `openUnread(count)`, `close`, `title`, `sub`, `subHuman`, `greeting`, `placeholder`, `send`, `typing`, `error`, `note`, `human`, `humanJoined`, `humanEnded`, `agent`, `humanError`, plus optional location strings when enabled (`sendLocation`, `myLocation`, `locating`, `locationDenied`, `locationTimeout`, `locationUnavailable`, `locationUnsupported`) |
| `storageKey` | No | Browser storage key (also used for cross-tab locking), defaults to `"chat-widget"`. Each widget instance on the same origin must pass its own distinct `storageKey` so separate widgets do not share or overwrite each other's session state |
| `onEvent` | No | Analytics callback `(event, data?) => void` |
| `contact` | No | Fallback contact info shown on errors: `{ phone?, telHref? }`. `telHref` accepts only `tel:`, `https:`, `http:`, and `mailto:` URLs (case-insensitive) and falls back to the sanitized `tel:` link otherwise |
| `enableLocation` | No | Whether to render the "share location" button |
| `actions` | No | Map of extra action buttons triggered by the `X-Chat-Action` response header: `Record<string, ChatActionConfig>` (`label`, `message?`, `className?`, `storageFlag?`) |
| `icons` | No | Custom icon overrides `{ chat?, pin?, send?, close? }` |
| `children` | No | React nodes or render prop `(headerLauncher) => ReactNode` to mount the unread-badge launcher inside a site header |

Message delivery: every typed message carries a new `clientMessageId` in `POST /chat`. When a send fails before the server accepts it (network error, non-2xx response or the `chat_rate_limit` notice), the text goes back into the input; sending that same text again in the same session reuses the `clientMessageId`, so a message `@n2ns/chat-core` already forwarded to staff is not forwarded twice. Editing the text, a location share or an action button sends a new message with a new ID. The retry ID is kept in memory only (a page reload starts fresh).

Styling: override any `--chat-*` CSS custom property in host CSS (`--chat-accent`, `--chat-accent-hover`, `--chat-bg`, `--chat-border`, `--chat-head-bg`, `--chat-log-bg`, `--chat-header-height`, `--chat-panel-bottom`, `--chat-edge`, etc.).

## Testing

```bash
npm run build
npm test
```

`test/render.test.mjs` checks server-side rendering; `test/interaction.test.mjs` mounts the built widget in a `happy-dom` document with a fake `fetch` and `EventSource` and covers sending, retries with `clientMessageId`, SSE mode and agent messages, the human button, and cross-tab updates.
