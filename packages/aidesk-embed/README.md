# `@n2ns/aidesk-embed`

Self-contained browser bundle that mounts `@n2ns/aidesk-widget` inside an isolated Shadow DOM on any website, with React and widget styles bundled in (no runtime dependencies).

## Installation & Getting the Bundle

- **CDN (no build step)**: load the standalone IIFE script directly from jsDelivr or unpkg:
  - jsDelivr: `https://cdn.jsdelivr.net/npm/@n2ns/aidesk-embed@0.1.0/dist/aidesk-embed.js`
  - unpkg: `https://unpkg.com/@n2ns/aidesk-embed@0.1.0/dist/aidesk-embed.js`
- **npm (bundler ESM import or self-hosting)**:

```bash
npm i @n2ns/aidesk-embed
```

  - **Bundler ESM entry (`@n2ns/aidesk-embed`)**: exports `mount(options)` and all TypeScript types (`ChatEmbedOptions`, `MountedChat`, `ChatEmbedStrings`, etc.) without requiring `react` in the host project.
  - **Standalone IIFE script (`@n2ns/aidesk-embed/aidesk-embed.js` or `@n2ns/aidesk-embed/iife`)**: copy or serve `node_modules/@n2ns/aidesk-embed/dist/aidesk-embed.js` as a static asset for `<script>` tag embedding.

## Usage

### Automatic mount via `<script>` tag

When served directly from an `n2n-aidesk` service as `widget.js`, the script derives `apiUrl` from its own `src` and loads settings (such as `enableHandoff`, `enableLocation`, `locales`, and `actions`) from `GET /chat/config`, so a single tag is enough (an explicit `data-enable-location` or `data-enable-handoff` attribute on the tag overrides the server setting):

```html
<script src="https://chat.example.com/widget.js" defer></script>
```

The widget matches `data-locale` (or the page’s `lang` attribute) to the service’s supported locales. For example, `en-US` selects `en` when the service supports `en` and `zh`. If no language matches, the first service locale is used.

Changing `storageKey` or `apiUrl` via `update` starts a fresh widget and clears the draft. Use a different storage key for each account and service to keep their histories separate.

When loading `dist/aidesk-embed.js` from a CDN or another host, include `data-api-url` (and optional `data-locale`, `data-assistant-name`, `data-storage-key`, `data-enable-location`, `data-enable-handoff`, `data-phone`, `data-hidden`) to auto-mount:

```html
<script
  src="https://cdn.jsdelivr.net/npm/@n2ns/aidesk-embed@0.1.0/dist/aidesk-embed.js"
  data-api-url="https://api.example.com"
  data-locale="en"
  data-assistant-name="Acme Support"
  defer
></script>
```

The auto-mounted instance handle is exposed on `window.N2nAidesk.auto` so the host page can call `window.N2nAidesk.auto?.update({ hidden: false })` or `window.N2nAidesk.auto?.unmount()`. At most one auto-mounted instance is created per page; loading the script again is a no-op.

### Manual mount via `window.N2nAidesk.mount(options)`

Load `dist/aidesk-embed.js` without `data-api-url` (only `widget.js` auto-derives `apiUrl` from `src`), then call `window.N2nAidesk.mount(options)` with the full `@n2ns/aidesk-widget` prop set plus optional `target`, `theme` (CSS custom properties), and `css`. `update({ target })` moves the existing host into that element. Both `mount` and `update` require a nonblank API URL for the resulting widget. If mounting throws, the storage key is available for another attempt. Each active mounted instance must use a distinct `storageKey` (default `"chat-widget"`); calling `mount()` with a `storageKey` already in use throws an error.

```html
<script src="https://cdn.jsdelivr.net/npm/@n2ns/aidesk-embed@0.1.0/dist/aidesk-embed.js"></script>
<script>
  const chat = window.N2nAidesk.mount({
    apiUrl: "https://api.example.com",
    locale: "zh",
    assistantName: "客服助手",
    theme: { "--chat-accent": "#2563eb" },
    onEvent: (event, data) => console.log(event, data),
  });
  // Later: chat.update({ hidden: true }) or chat.unmount()
</script>
```

### Bundler ESM import (`import { mount } from "@n2ns/aidesk-embed"`)

In Vite, Astro, webpack, or any ESM bundler (including non-React apps), import `mount` directly from the package root:

```ts
import { mount, type ChatEmbedOptions } from "@n2ns/aidesk-embed";

const options: ChatEmbedOptions = {
  apiUrl: "https://api.example.com",
  locale: "en",
  assistantName: "Acme Support",
};
const chat = mount(options);
```

## Style Isolation

All widget styles live inside the open Shadow DOM (`[data-n2n-aidesk-host]`) with a fixed `16px` typography base (no `rem` units referencing the host document's `<html>` font-size), so host page CSS does not break the widget and widget styles never leak into the host page.

The styles are attached to the shadow root as a constructed style sheet (`adoptedStyleSheets`), which a Content Security Policy without `'unsafe-inline'` in `style-src` allows. The sheet is made in the document the host is in, also after `update({ target })` moves it to another document. Where that document has no constructed style sheets, a `<style>` element inside the shadow root is used instead and carries a nonce: the `data-nonce` attribute of the script tag, else the script tag's own `nonce`, or the `nonce` option of `mount(options)` and `update(options)`.

## Building and Testing

Run from the root of the [n2n-aidesk repository](https://github.com/n2ns/n2n-aidesk) after `npm ci`:

```bash
npm run build -w packages/aidesk-widget -w packages/aidesk-embed
npm test -w packages/aidesk-embed
```

## License

[Apache-2.0](./LICENSE)
