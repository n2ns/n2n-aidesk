# `@n2ns/aidesk-tools`

Site business-logic tool providers for `n2n-aidesk`:

- **`createMcpToolProvider({ url, secret })`**: connects to a site's MCP server over Streamable HTTP using `@modelcontextprotocol/sdk`, discovers its tools, and calls them. `readResources(signal)` reads the server's resources: every page of `resources/list` (at most 1000), each read with `resources/read`, as `{ uri, name, title?, description?, meta?, text }` with the `text` contents joined by a line break (`blob` contents left out); `null` when the server does not declare the `resources` capability.
- **`createOpenApiToolProvider({ document, baseUrl, secret })`**: turns an OpenAPI 3.x document into tools and calls the site's HTTP endpoints. A response gives its hints in the headers `X-N2n-Action`, `X-N2n-Staff-Note`, `X-N2n-Handoff-Label`, `X-N2n-Handoff`, `X-N2n-Connecting` and `X-N2n-Clear-Place` (`true`: forget the conversation's shared location). The three text hints (`X-N2n-Staff-Note`, `X-N2n-Handoff-Label`, `X-N2n-Connecting`) are percent-encoded UTF-8, as `encodeURIComponent` gives, so they may hold any language (a literal `%` is written `%25`). A value that does not decode is dropped with a warning, like any invalid hint; decoded values are checked like MCP hints.

## Authentication and Safety

- Every outbound request carries `Authorization: Bearer <secret>`. Sites should verify it with constant-time comparison (`timingSafeEqual` / `hash_equals`).
- Endpoints must use `https:`; `http:` is allowed only for loopback addresses (`localhost`, `127.0.0.0/8`, `::1`).
- Requests are pinned to the configured `url` / `baseUrl` origin (`protocol + host + port`). OpenAPI `servers`, absolute URLs in paths, external `$ref` pointers, and cross-origin redirects are rejected.
- Every request enforces a timeout (`timeoutMs`, default 15 s) and a streaming response byte cap (`maxResponseBytes`, default 1 MiB).

## Testing

```bash
npm run build -w packages/aidesk-core -w packages/aidesk-tools
npm run typecheck -w packages/aidesk-tools
npm test -w packages/aidesk-tools
```

## License

[Apache-2.0](./LICENSE)
