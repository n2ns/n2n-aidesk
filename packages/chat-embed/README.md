# `@n2ns/chat-embed`

Single-file browser bundle (`dist/chat-embed.js`) that mounts `@n2ns/chat-widget` inside an isolated Shadow DOM on any website, with React and widget styles bundled in.

## Usage

### Automatic mount via `<script>` tag

Add one script tag with `data-api-url` (and optional `data-locale`, `data-assistant-name`, `data-storage-key`, `data-enable-location`, `data-enable-handoff`, `data-phone`, `data-hidden`):

```html
<script
  src="https://cdn.example.com/chat-embed.js"
  data-api-url="https://api.example.com"
  data-locale="en"
  data-assistant-name="Acme Support"
  defer
></script>
```

The auto-mounted instance handle is exposed on `window.N2nChat.auto` so the host page can call `window.N2nChat.auto?.update({ hidden: false })` or `window.N2nChat.auto?.unmount()`. At most one auto-mounted instance is created per page; loading the script again is a no-op.

### Manual mount via `window.N2nChat.mount(options)`

Omit `data-api-url` on the script tag and call `window.N2nChat.mount(options)` with the full `@n2ns/chat-widget` prop set plus optional `target`, `theme` (CSS custom properties), and `css`. Each active mounted instance must use a distinct `storageKey` (default `"chat-widget"`); calling `mount()` with a `storageKey` already in use throws an error.

```html
<script src="https://cdn.example.com/chat-embed.js"></script>
<script>
  const chat = window.N2nChat.mount({
    apiUrl: "https://api.example.com",
    locale: "zh",
    assistantName: "客服助手",
    theme: { "--chat-accent": "#2563eb" },
    onEvent: (event, data) => console.log(event, data),
  });
  // Later: chat.update({ hidden: true }) or chat.unmount()
</script>
```

## Style Isolation

All widget styles live inside the open Shadow DOM (`[data-n2n-chat-host]`), so host page CSS does not break the widget and widget styles never leak into the host page.

## Building and Testing

Run from the root of the [n2n-chat repository](https://github.com/n2ns/n2n-chat) after `npm ci`:

```bash
npm run build -w packages/chat-widget -w packages/chat-embed
npm test -w packages/chat-embed
```

## License

[Apache-2.0](./LICENSE)
