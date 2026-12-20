# Laravel Integration Example (`laravel/mcp`)

Minimal example showing how a Laravel website (PHP + MySQL or any other database) integrates with a standalone `n2n-aidesk` instance:

- Adds the chat widget via a single `<script>` tag in a Blade layout.
- Exposes site business-logic tools (`get_order_status`, `check_product_stock`) over MCP Streamable HTTP using the official [`laravel/mcp`](https://github.com/laravel/mcp) package (`v1.4.0`, MIT, PHP `^8.2`, Laravel `12.41.1+` / `13.x`, docs: <https://laravel.com/docs/mcp>).
- Authenticates requests from `n2n-aidesk` with a shared secret (`Authorization: Bearer <secret>`) verified in constant time via `hash_equals`.

## Step-by-Step Setup in a Laravel App

1. **Install the official Laravel MCP package**:

   ```bash
   composer require laravel/mcp
   php artisan vendor:publish --tag=ai-routes
   ```

2. **Configure environment variables** in `.env`:

   ```dotenv
   N2N_AIDESK_URL=https://chat.example.com
   N2N_AIDESK_SECRET=replace-with-a-long-random-secret
   ```

   Add the `n2n_aidesk` entry from [`config/services.php`](./config/services.php) into your app's `config/services.php`.

3. **Copy the middleware, tools, server, and route**:

   - [`app/Http/Middleware/VerifyN2nAideskSecret.php`](./app/Http/Middleware/VerifyN2nAideskSecret.php) — validates `Authorization: Bearer <secret>` using `hash_equals`.
   - [`app/Mcp/Tools/GetOrderStatusTool.php`](./app/Mcp/Tools/GetOrderStatusTool.php) — looks up order status after verifying ownership (`phone_last4`, or a site-side customer lookup via `n2n-aidesk/session` without returning the session credential to the model), reads `n2n-aidesk/locale` from `$request->meta()`, and returns an `n2n-aidesk/action` hint via `Response::make(...)->withMeta(...)` (swap the sample array for your own Eloquent query).
   - [`app/Mcp/Tools/CheckProductStockTool.php`](./app/Mcp/Tools/CheckProductStockTool.php) — checks product stock by SKU.
   - [`app/Mcp/Servers/SupportChatServer.php`](./app/Mcp/Servers/SupportChatServer.php) — registers the tools on the MCP server.
   - [`routes/ai.php`](./routes/ai.php) — mounts `POST /mcp/chat` via `Mcp::web(...)` with `VerifyN2nAideskSecret`.

   > Note: `POST /mcp/chat` is a server-to-server API endpoint called by `n2n-aidesk`, not a browser form. Exclude `/mcp/*` from CSRF verification if your app applies web CSRF middleware globally (in `bootstrap/app.php`: `$middleware->validateCsrfTokens(except: ['mcp/*'])`).

4. **Embed the chat window in your Blade layout**:

   Add the single `<script>` tag shown in [`resources/views/layouts/app.blade.php`](./resources/views/layouts/app.blade.php):

   ```blade
   <script src="{{ rtrim(config('services.n2n_aidesk.url'), '/') }}/widget.js" defer></script>
   ```

5. **Point `n2n-aidesk` at your Laravel MCP endpoint**:

   In the standalone `n2n-aidesk` service configuration file (see [Deployment](../../docs/deployment.md#configuration)), allow your Laravel origin, configure the `confirm-delivery` action button returned by `GetOrderStatusTool`, and set `site.mcpUrl` and `site.secret` to the same shared secret:

   ```json
   {
     "origins": ["https://shop.example.com"],
     "languages": [{ "locale": "en" }, { "locale": "zh" }],
     "actions": [
       {
         "name": "confirm-delivery",
         "label": { "en": "Confirm delivery", "zh": "确认收货" },
         "message": { "en": "Confirmed delivery", "zh": "已确认收货" }
       }
     ],
     "site": {
       "mcpUrl": "https://shop.example.com/mcp/chat",
       "secret": "replace-with-a-long-random-secret"
     }
   }
   ```

   Or, if assembling a server in code with `@n2ns/aidesk-tools`:

   ```ts
   import { createMcpToolProvider } from "@n2ns/aidesk-tools";
   import { createBasicTurnPlugin } from "@n2ns/aidesk-core/helpers";

   const toolProvider = createMcpToolProvider({
     url: "https://shop.example.com/mcp/chat",
     secret: process.env.N2N_AIDESK_SECRET!,
   });

   const turn = createBasicTurnPlugin({
     locales: ["en", "zh"],
     system: "You are Example Store's support assistant.",
     toolProvider,
   });
   ```

## Fallback for Older Laravel Versions (OpenAPI + Standard Routes)

If your Laravel app is on an older version before Laravel 12.41.1 (where `laravel/mcp` cannot be installed), expose ordinary JSON routes protected by the same `VerifyN2nAideskSecret` middleware (for example `GET /api/chat-tools/orders/{order_id}`), describe them in an OpenAPI 3.x JSON document, and configure its URL as `site.openApiUrl` in the standalone `n2n-aidesk` service config (or pass it to `createOpenApiToolProvider({ document, baseUrl, secret })` when assembling a server in code).
