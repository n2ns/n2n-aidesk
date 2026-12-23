# `@n2ns/aidesk-widget`

Standalone React chat widget targeting the HTTP and SSE endpoints exposed by `@n2ns/aidesk-web` (`POST /chat`, `POST /chat/handoff`, `GET /chat/:sessionId/messages`, `GET /chat/:sessionId/events`). Ships with built-in `en` and `zh` string presets and overridable CSS custom properties, without depending on any specific frontend framework or i18n library.

## Installation

Install the package with its peer dependencies `react` (`^19.0.0`) and `react-dom` (`^19.0.0`):

```bash
npm i @n2ns/aidesk-widget react react-dom
```

The package ships compiled ESM (`dist/index.js`, `dist/index.d.ts`) and `dist/styles.css`. Install `react` and `react-dom` once in the host application; linking the package from a local checkout (`file:` or `npm link`) resolves them from the checkout's own `node_modules` instead and can load a second `react` in the bundle.

## Integration

Import the component and stylesheet:

```tsx
import { ChatWidget } from "@n2ns/aidesk-widget";
import "@n2ns/aidesk-widget/styles.css";

export function SupportChat() {
  return <ChatWidget apiUrl="https://api.example.com" locale="en" assistantName="Acme Support" />;
}
```

### `ChatWidgetProps`

| Prop | Required | Description |
| --- | --- | --- |
| `apiUrl` | Yes | Base URL of the chat API (the widget calls `/chat`, `/chat/handoff`, `/chat/:id/messages`, `/chat/:id/events`) |
| `locale` | No | Preferred language for the UI, chat and handoff. The widget matches it against `GET /chat/config` locales by full tag, base language, then another variant of the same language. It defaults to the first configured locale. The first send waits up to five seconds for configuration before using the supplied locale or `en`. A later response still updates the controls and the language for subsequent requests |
| `strings` | No | Partial or full `ChatStrings` override (`Partial<ChatStrings>`) merged over the built-in preset for `locale`: `open`, `openUnread(count)`, `close`, `title`, `sub`, `subHuman`, `greeting`, `placeholder`, `send`, `typing`, `error`, `note`, `human`, `humanJoined`, `humanEnded`, `agent`, `humanError`, `humanUnavailable`, and location strings (`sendLocation`, `myLocation`, `locating`, `locationDenied`, `locationTimeout`, `locationUnavailable`, `locationUnsupported`) |
| `assistantName` | No | Assistant display name interpolated into the built-in preset strings (`title`, `greeting`, `error`, `note`, `humanEnded`); defaults to `"Online Support"` (`en`) or `"在线客服"` (`zh`) |
| `storageKey` | No | Browser storage key (also used for cross-tab locking), defaults to `"chat-widget"`. Each widget instance on the same origin must pass its own distinct `storageKey` so separate widgets do not share or overwrite each other's session state |
| `onEvent` | No | Analytics callback `(event, data?) => void`. See **Analytics Events** below |
| `contact` | No | Fallback contact info shown on errors: `{ phone?, telHref? }`. When `phone` is set, the built-in `error`, `humanError`, and `humanUnavailable` presets include it as a clickable link. `telHref` accepts only `tel:`, `https:`, `http:`, and `mailto:` URLs (case-insensitive) and falls back to the sanitized `tel:` link otherwise |
| `enableLocation` | No | Whether to render the "share location" button. When omitted, follows `enableLocation` from `GET /chat/config` (defaulting to `false`); passing `true` or `false` takes precedence over the server setting |
| `enableHandoff` | No | Whether to render the "human agent" button in AI mode (defaults to `true`). Set to `false` on AI-only sites without a configured `agent` channel. If the button is left enabled and `POST /chat/handoff` responds `409` with `code: "chat_handoff_unavailable"`, the widget shows `strings.humanUnavailable` and hides the button for the current session |
| `hidden` | No | When `true`, hides the floating launcher, header launcher (`children(null)`), and chat panel while keeping `children` mounted (defaults to `false`) |
| `actions` | No | Map of extra action buttons triggered by the `X-Chat-Action` response header: `Record<string, ChatActionConfig>` (`label`, `message?`, `className?`, `storageFlag?`) |
| `icons` | No | Custom icon overrides `{ chat?, pin?, send?, close? }` |
| `children` | No | React nodes or render prop `(headerLauncher) => ReactNode` to mount the unread-badge launcher inside a site header |

Changing `storageKey` or `apiUrl` remounts the chat and clears the draft. The widget only restores conversations for the current API. Older records without an API URL are associated with the first API that reads them. Use distinct keys to preserve separate histories when switching services.

### Analytics Events (`onEvent`)

`onEvent(event, data?)` is called for the following events:

| Event | `data` | When emitted |
| --- | --- | --- |
| `"chat_open"` | `undefined` | When the visitor opens the chat panel via the launcher button |
| `"call_click"` | `{ place: "chat" }` | When the visitor clicks the fallback phone link rendered inside an error notice |

### Storage and Expiration

- Transcript state (`apiUrl`, `sessionId`, `msgs`, `mode`, `started`, `seen`, `everHuman`, `rev`, `syncedMaxId`) is persisted in `localStorage` under `storageKey` (default `"chat-widget"`).
- **365-day expiration**: on read, messages whose timestamp (`at`) is older than **365 days** are dropped. If all saved messages have expired, the `storageKey` entry is removed and a fresh session starts next time the visitor writes.
- Legacy `sessionStorage` transcripts stored under `storageKey` are migrated into `localStorage` when the visitor opens the chat and `localStorage` is empty.
- Cross-tab updates are serialized with `navigator.locks` (when supported) and synchronized through browser `storage` events. If browser storage is unavailable or full, the active chat stays usable in memory.
- Session and message IDs use `crypto.randomUUID()` or UUIDv4 generated with `crypto.getRandomValues()` when the former is unavailable.
- The browser handles ordinary SSE reconnects. If the stream closes permanently (for example, after a 429 or 503), the widget opens a replacement from the latest saved cursor. Retries start after 3 seconds and double up to a minute. Hiding or unmounting the widget cancels pending retries.

### Responsive Layout and Breakpoints

- **Full-screen mobile breakpoint (`max-width: 1100px`)**: at viewports `<= 1100px`, `.chat-panel` expands to full-screen (`100dvh`), sets `aria-modal="true"` with Tab focus trapping, adds `chat-open` to `document.body` to lock background scrolling, and tracks `window.visualViewport` (`--chat-top`, `--chat-height`) so the input stays visible above on-screen keyboards.
- **Narrow mobile header (`max-width: 359px`)**: moves the human-handoff button onto the subtitle row so the title keeps its own line.
- **Mobile floating button (`max-width: 640px`)**: adjusts `.chat-fab` edge spacing to `16px`.
- Styling: override any `--chat-*` CSS custom property in host CSS (`--chat-accent`, `--chat-accent-hover`, `--chat-bg`, `--chat-border`, `--chat-head-bg`, `--chat-log-bg`, `--chat-header-height`, `--chat-panel-bottom`, `--chat-edge`, etc.).

### Links

Messages are shown as plain text; `http://` and `https://` addresses in them become links that open in a new tab. An address ends at the first space or non-ASCII character, so text in Chinese or Japanese may follow it directly. Markdown and HTML are not rendered.

### Message Delivery

Every typed message carries a new `clientMessageId` in `POST /chat`. When a send fails before the server accepts it (network error, non-2xx response or the `chat_rate_limit` notice), the text goes back into the input; sending that same text again in the same session reuses the `clientMessageId`, so a message `@n2ns/aidesk-core` already forwarded to staff is not forwarded twice. Editing the text, a location share or an action button sends a new message with a new ID. When the server answers with the `chat_delivery_unknown` code (staff may already have received the message), the text still goes back into the input but the next send uses a new ID, so the customer is never stuck on a message the server will not forward again. The retry ID is kept in memory only (a page reload starts fresh).

## Testing

Run from the root of the [n2n-aidesk repository](https://github.com/n2ns/n2n-aidesk) after `npm ci`:

```bash
npm run build -w packages/aidesk-widget
npm test -w packages/aidesk-widget
```

`test/render.test.ts` checks server-side rendering, built-in `en`/`zh` presets, `enableHandoff`, `hidden`, and contact URL sanitization; `test/interaction.test.ts` mounts the built widget in a `happy-dom` document with a fake `fetch` and `EventSource` and covers sending, retries with `clientMessageId`, SSE mode and agent messages, links in messages, the human button, `409 chat_handoff_unavailable`, `hidden` / `enableHandoff` behavior, and cross-tab updates.

## License

[Apache-2.0](./LICENSE)
