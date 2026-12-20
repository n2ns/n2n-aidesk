import { assertSameOrigin, createSafeFetch, DEFAULT_MAX_REDIRECTS, DEFAULT_MAX_RESPONSE_BYTES, DEFAULT_TIMEOUT_MS, validateOriginUrl, validateSecret } from "./http.js";
import { createOpenApiToolProvider } from "./openapi.js";

// Discovery and operations share the origin configured by the site owner.
export async function loadOpenApiToolProvider(url: string, secret: string) {
  const endpoint = validateOriginUrl(url, "OpenAPI document URL");
  const request = createSafeFetch({
    allowedOrigin: endpoint.origin,
    secret: validateSecret(secret, "OpenAPI"),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
    maxRedirects: DEFAULT_MAX_REDIRECTS,
  });
  const response = await request(endpoint);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`The OpenAPI document answered HTTP ${response.status}`);
  }
  const document = await response.json() as Record<string, unknown>;
  const server = Array.isArray(document?.servers) ? document.servers[0]?.url : undefined;
  const target = new URL(typeof server === "string" ? server : "/", endpoint);
  assertSameOrigin(target, endpoint.origin, "OpenAPI server");
  return createOpenApiToolProvider({ document, baseUrl: target.href, secret });
}
