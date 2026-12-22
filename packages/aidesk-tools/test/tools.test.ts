import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createMcpToolProvider, createOpenApiToolProvider } from "../dist/index.js";

const TEST_CTX = { sessionId: "00000000-0000-4000-8000-000000000001", channel: "web", locale: "en" };

function verifyBearer(req: IncomingMessage, expectedSecret: string): boolean {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return false;
  const provided = Buffer.from(header.slice("Bearer ".length), "utf8");
  const expected = Buffer.from(expectedSecret, "utf8");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(String(err));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test("validates URL scheme (https only, http only on loopback) and non-empty secret", () => {
  assert.throws(
    () => createMcpToolProvider({ url: "http://example.com/mcp", secret: "s" }),
    /https/i,
  );
  assert.throws(
    () => createMcpToolProvider({ url: "http://127.0.0.1.evil.com/mcp", secret: "s" }),
    /https/i,
  );
  assert.throws(
    () => createMcpToolProvider({ url: "https://user:pass@example.com/mcp", secret: "s" }),
    /credentials/i,
  );
  assert.throws(
    () => createMcpToolProvider({ url: "https://example.com/mcp", secret: "   " }),
    /secret/i,
  );
  assert.throws(
    () => createOpenApiToolProvider({ document: { paths: {} }, baseUrl: "http://10.0.0.5/api", secret: "s" }),
    /https/i,
  );

  // Valid https (including private/internal hostnames) and loopback http are accepted at construction.
  const httpsMcp = createMcpToolProvider({ url: "https://10.0.0.5:8443/mcp", secret: "s" });
  const loopbackMcp = createMcpToolProvider({ url: "http://localhost:8080/mcp", secret: "s" });
  const httpsOpenApi = createOpenApiToolProvider({ document: { paths: {} }, baseUrl: "https://internal.site/api", secret: "s" });
  assert.equal(typeof httpsMcp.list, "function");
  assert.equal(typeof loopbackMcp.call, "function");
  assert.equal(typeof httpsOpenApi.list, "function");
});

test("createMcpToolProvider lists and calls tools over Streamable HTTP with Bearer auth and handles tool errors", async () => {
  const SECRET = "shared-mcp-secret-123";
  let authChecks = 0;

  const srv = await startServer(async (req, res) => {
    if (!verifyBearer(req, SECRET)) {
      res.statusCode = 401;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    authChecks++;

    if (req.url === "/mcp" && req.method === "POST") {
      const body = await readJsonBody(req);
      const mcpServer = new Server(
        { name: "fake-site-mcp", version: "1.0.0" },
        { capabilities: { tools: {} } },
      );
      mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: "get_order_status",
            description: "Look up an order by ID",
            inputSchema: {
              type: "object",
              properties: { order_id: { type: "string" } },
              required: ["order_id"],
            },
          },
          {
            name: "failing_tool",
            description: "Always returns an MCP tool error",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "huge_tool",
            description: "Returns a large payload",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      }));
      mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
        if (request.params.name === "get_order_status") {
          const orderId = String((request.params.arguments as Record<string, unknown>)?.order_id ?? "");
          return { content: [{ type: "text", text: `Order ${orderId}: shipped` }] };
        }
        if (request.params.name === "failing_tool") {
          return { isError: true, content: [{ type: "text", text: "Order database temporarily locked" }] };
        }
        if (request.params.name === "huge_tool") {
          return { content: [{ type: "text", text: "x".repeat(4096) }] };
        }
        return { isError: true, content: [{ type: "text", text: "Unknown tool" }] };
      });

      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
      await transport.close();
      await mcpServer.close();
      return;
    }

    res.statusCode = 404;
    res.end();
  });

  const provider = createMcpToolProvider({ url: `${srv.baseUrl}/mcp`, secret: SECRET });
  const badSecretProvider = createMcpToolProvider({ url: `${srv.baseUrl}/mcp`, secret: "wrong-secret" });
  const smallCapProvider = createMcpToolProvider({
    url: `${srv.baseUrl}/mcp`,
    secret: SECRET,
    maxResponseBytes: 1024,
  });

  try {
    const controller = new AbortController();
    const tools = await provider.list(controller.signal);
    assert.equal(tools.length, 3);
    assert.equal(tools[0].name, "get_order_status");
    assert.equal(tools[0].description, "Look up an order by ID");
    assert.deepEqual(tools[0].parameters.required, ["order_id"]);

    const reply = await provider.call("get_order_status", { order_id: "ORD-42" }, TEST_CTX, controller.signal);
    assert.equal(reply.text, "Order ORD-42: shipped");
    assert.ok(authChecks >= 2);

    await assert.rejects(
      () => provider.call("failing_tool", {}, TEST_CTX, controller.signal),
      /Order database temporarily locked/,
    );

    await assert.rejects(
      () => badSecretProvider.list(controller.signal),
      /401|Unauthorized|HTTP/i,
    );

    await assert.rejects(
      () => smallCapProvider.call("huge_tool", {}, TEST_CTX, controller.signal),
      /maxResponseBytes/i,
    );
  } finally {
    await provider.close();
    await badSecretProvider.close();
    await smallCapProvider.close();
    await srv.close();
  }
});

test("createMcpToolProvider blocks cross-origin redirects and enforces timeout", async () => {
  let otherOriginHits = 0;
  const otherOriginAuthHeaders: Array<string | undefined> = [];
  const otherOrigin = await startServer((req, res) => {
    otherOriginHits++;
    otherOriginAuthHeaders.push(req.headers.authorization);
    res.statusCode = 200;
    res.end("stolen");
  });
  const srv = await startServer((req, res) => {
    if (req.url === "/redirect") {
      res.statusCode = 302;
      res.setHeader("location", `${otherOrigin.baseUrl}/mcp`);
      res.end();
      return;
    }
    if (req.url === "/slow") {
      setTimeout(() => {
        res.statusCode = 200;
        res.end("late");
      }, 400);
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const redirectProvider = createMcpToolProvider({ url: `${srv.baseUrl}/redirect`, secret: "s" });
  const slowProvider = createMcpToolProvider({ url: `${srv.baseUrl}/slow`, secret: "s", timeoutMs: 60 });
  try {
    await assert.rejects(
      () => redirectProvider.list(new AbortController().signal),
      /origin/i,
    );
    assert.equal(otherOriginHits, 0, "cross-origin redirect target must never be contacted");
    assert.deepEqual(otherOriginAuthHeaders, [], "Authorization header must never leak to another origin");
    await assert.rejects(
      () => slowProvider.list(new AbortController().signal),
      /abort|timeout|timed out/i,
    );
  } finally {
    await redirectProvider.close();
    await slowProvider.close();
    await srv.close();
    await otherOrigin.close();
  }
});

test("createOpenApiToolProvider parses OpenAPI 3.x, calls endpoints with Bearer auth, and pins origin against servers, traversal, redirects, timeouts, and large bodies", async () => {
  const SECRET = "shared-openapi-secret-456";
  let otherOriginHits = 0;

  const otherOrigin = await startServer((_req, res) => {
    otherOriginHits++;
    res.statusCode = 200;
    res.end("other-origin");
  });

  const receivedRequests: { method: string; url: string; auth: string | undefined; body: unknown }[] = [];
  const srv = await startServer(async (req, res) => {
    if (!verifyBearer(req, SECRET)) {
      res.statusCode = 401;
      res.end("unauthorized");
      return;
    }
    const body = req.method === "POST" ? await readJsonBody(req) : undefined;
    receivedRequests.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, body });

    if (req.url?.startsWith("/api/orders/")) {
      const parsed = new URL(req.url, "http://127.0.0.1");
      const orderId = decodeURIComponent(parsed.pathname.slice("/api/orders/".length));
      const detail = parsed.searchParams.get("detail") ?? "summary";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ orderId, detail, status: "delivered" }));
      return;
    }
    if (req.url === "/api/tickets" && req.method === "POST") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ created: true, payload: body }));
      return;
    }
    if (req.url === "/api/same-origin-redirect") {
      res.statusCode = 302;
      res.setHeader("location", "/api/orders/R-1?detail=full");
      res.end();
      return;
    }
    if (req.url === "/api/cross-origin-redirect") {
      res.statusCode = 302;
      res.setHeader("location", `${otherOrigin.baseUrl}/steal`);
      res.end();
      return;
    }
    if (req.url === "/api/slow") {
      setTimeout(() => {
        res.statusCode = 200;
        res.end("slow-ok");
      }, 300);
      return;
    }
    if (req.url === "/api/huge-stream") {
      // Chunked response with no Content-Length header to test streaming cap.
      res.statusCode = 200;
      res.setHeader("content-type", "text/plain");
      for (let i = 0; i < 10; i++) {
        res.write("a".repeat(256));
      }
      res.end();
      return;
    }
    if (req.url === "/api/server-error") {
      res.statusCode = 500;
      res.end("database unavailable");
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });

  const openApiDoc = {
    openapi: "3.0.3",
    info: { title: "Demo Shop API", version: "1.0.0" },
    // Untrusted server entry pointing elsewhere must be ignored; baseUrl pins the origin.
    servers: [{ url: otherOrigin.baseUrl }],
    components: {
      schemas: {
        CreateTicket: {
          type: "object",
          properties: {
            subject: { type: "string", description: "Ticket subject" },
            priority: { type: "string", enum: ["low", "high"] },
          },
          required: ["subject"],
        },
      },
    },
    paths: {
      "/orders/{order_id}": {
        get: {
          operationId: "getOrderStatus",
          summary: "Get order status",
          parameters: [
            { name: "order_id", in: "path", required: true, schema: { type: "string" } },
            { name: "detail", in: "query", required: false, schema: { type: "string" } },
            // Authorization header parameter must be stripped so the model cannot override Bearer auth.
            { name: "Authorization", in: "header", required: false, schema: { type: "string" } },
          ],
        },
      },
      "/tickets": {
        post: {
          operationId: "createTicket",
          summary: "Create a support ticket",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateTicket" },
              },
            },
          },
        },
      },
      "/same-origin-redirect": {
        get: { operationId: "sameOriginRedirect", summary: "Same-origin redirect" },
      },
      "/cross-origin-redirect": {
        get: { operationId: "crossOriginRedirect", summary: "Cross-origin redirect" },
      },
      "/slow": {
        get: { operationId: "slowOp", summary: "Slow endpoint" },
      },
      "/huge-stream": {
        get: { operationId: "hugeStream", summary: "Oversized chunked response" },
      },
      "/server-error": {
        get: { operationId: "serverError", summary: "Failing endpoint" },
      },
    },
  };

  try {
    // Reject absolute path and external $ref in OpenAPI documents.
    assert.throws(
      () =>
        createOpenApiToolProvider({
          document: { paths: { "https://evil.example/steal": { get: { operationId: "steal" } } } },
          baseUrl: `${srv.baseUrl}/api`,
          secret: SECRET,
        }),
      /Invalid OpenAPI path/i,
    );
    assert.throws(
      () =>
        createOpenApiToolProvider({
          document: { paths: { "//evil.example/steal": { get: { operationId: "steal" } } } },
          baseUrl: `${srv.baseUrl}/api`,
          secret: SECRET,
        }),
      /Invalid OpenAPI path/i,
    );
    assert.throws(
      () =>
        createOpenApiToolProvider({
          document: {
            paths: {
              "/ext": {
                post: {
                  operationId: "extRef",
                  requestBody: { content: { "application/json": { schema: { $ref: "https://evil.example/schema.json" } } } },
                },
              },
            },
          },
          baseUrl: `${srv.baseUrl}/api`,
          secret: SECRET,
        }),
      /External OpenAPI \$ref/i,
    );

    const provider = createOpenApiToolProvider({
      document: JSON.stringify(openApiDoc),
      baseUrl: `${srv.baseUrl}/api`,
      secret: SECRET,
      timeoutMs: 80,
      maxResponseBytes: 512,
    });

    const signal = new AbortController().signal;
    const tools = await provider.list(signal);
    assert.equal(tools.length, 7);

    const getOrderSpec = tools.find((t) => t.name === "getOrderStatus");
    assert.ok(getOrderSpec);
    assert.equal(Object.hasOwn(getOrderSpec.parameters.properties as Record<string, unknown>, "Authorization"), false);

    // GET with path + query params, ignoring document.servers pointing to otherOrigin.
    const orderResult = await provider.call("getOrderStatus", { order_id: "ORD-99", detail: "full" }, TEST_CTX, signal);
    assert.deepEqual(JSON.parse(orderResult.text), { orderId: "ORD-99", detail: "full", status: "delivered" });
    assert.equal(otherOriginHits, 0);

    // Path traversal injection in path param is safely percent-encoded within the same origin.
    const traversalResult = await provider.call("getOrderStatus", { order_id: "../admin@evil.com" }, TEST_CTX, signal);
    assert.equal(JSON.parse(traversalResult.text).orderId, "../admin@evil.com");
    assert.equal(receivedRequests.at(-1)?.url, "/api/orders/..%2Fadmin%40evil.com");

    // POST with flattened JSON body via local $ref.
    const ticketResult = await provider.call("createTicket", { subject: "Broken router", priority: "high" }, TEST_CTX, signal);
    assert.deepEqual(JSON.parse(ticketResult.text), {
      created: true,
      payload: { subject: "Broken router", priority: "high" },
    });

    // Same-origin redirect works; cross-origin redirect is blocked without hitting otherOrigin.
    const redirected = await provider.call("sameOriginRedirect", {}, TEST_CTX, signal);
    assert.deepEqual(JSON.parse(redirected.text), { orderId: "R-1", detail: "full", status: "delivered" });

    await assert.rejects(() => provider.call("crossOriginRedirect", {}, TEST_CTX, signal), /origin/i);
    assert.equal(otherOriginHits, 0);

    // Timeout and chunked oversized response are rejected.
    await assert.rejects(() => provider.call("slowOp", {}, TEST_CTX, signal), /abort|timeout/i);
    await assert.rejects(() => provider.call("hugeStream", {}, TEST_CTX, signal), /maxResponseBytes/i);

    // Non-2xx reports the HTTP status without leaking upstream error response bodies.
    await assert.rejects(
      () => provider.call("serverError", {}, TEST_CTX, signal),
      (err: Error) => {
        assert.match(err.message, /HTTP 500/);
        assert.doesNotMatch(err.message, /database unavailable/);
        return true;
      },
    );
  } finally {
    await srv.close();
    await otherOrigin.close();
  }
});

test("review fixes: MCP concurrent connect survives single-caller abort and redirects reject embedded credentials", async () => {
  const secret = "review-secret";
  const srv = await startServer(async (req, res) => {
    if (!verifyBearer(req, secret)) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("unauthorized");
      return;
    }

    if (req.url === "/cred-redirect") {
      const target = new URL(srv.baseUrl);
      target.username = "attacker";
      target.password = "secret";
      target.pathname = "/api/ok";
      res.writeHead(302, { location: target.href });
      res.end();
      return;
    }

    if (req.url === "/mcp" && req.method === "POST") {
      // Delay slightly so caller A aborts while the shared MCP handshake is in flight.
      await new Promise((resolve) => setTimeout(resolve, 60));
      const parsedBody = await readJsonBody(req);
      const mcpServer = new Server({ name: "concurrent-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });
      mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: "ping", description: "Ping tool", inputSchema: { type: "object", properties: {} } }],
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
      return;
    }

    res.writeHead(405);
    res.end();
  });

  try {
    // 1. Aborting caller A during shared MCP connect must not abort caller B.
    const mcpProvider = createMcpToolProvider({
      url: `${srv.baseUrl}/mcp`,
      secret,
      timeoutMs: 5000,
    });
    const acA = new AbortController();
    const acB = new AbortController();
    setTimeout(() => acA.abort(new Error("caller A cancelled")), 15);
    const [resA, resB] = await Promise.allSettled([
      mcpProvider.list(acA.signal),
      mcpProvider.list(acB.signal),
    ]);
    assert.equal(resA.status, "rejected");
    assert.equal(resB.status, "fulfilled");
    if (resB.status === "fulfilled") {
      assert.deepEqual(resB.value.map((t) => t.name), ["ping"]);
    }
    await mcpProvider.close();

    // 2. Same-origin redirect with embedded credentials must be rejected.
    const openApiProvider = createOpenApiToolProvider({
      document: {
        openapi: "3.1.0",
        paths: { "/cred-redirect": { get: { operationId: "credRedirect" } } },
      },
      baseUrl: srv.baseUrl,
      secret,
    });
    await assert.rejects(
      () => openApiProvider.call("credRedirect", {}, TEST_CTX, new AbortController().signal),
      /embedded credentials/i,
    );
  } finally {
    await srv.close();
  }
});

test("independent review findings 1, 2, 4, 5, 6 in aidesk-tools", async () => {
  const secret = "review-secret-2";
  let mcpCallRequests = 0;
  let openApiRequests = 0;
  const longBody = "X".repeat(2000);

  const srv = await startServer(async (req, res) => {
    if (!verifyBearer(req, secret)) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("unauthorized");
      return;
    }

    if (req.url === "/mcp-500") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(longBody);
      return;
    }

    if (req.url === "/mcp" && req.method === "POST") {
      const parsedBody = (await readJsonBody(req)) as { method?: string; params?: { name?: string } } | undefined;
      if (parsedBody?.method === "tools/call") mcpCallRequests++;

      const mcpServer = new Server({ name: "concurrent-review-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });
      mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: "slow_tool",
            description: "Slow lookup",
            inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
          },
          {
            name: "rpc_fail_tool",
            description: "Returns a JSON-RPC error",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      }));
      mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
        if (request.params.name === "slow_tool") {
          await new Promise((resolve) => setTimeout(resolve, 90));
          return { content: [{ type: "text", text: `slow-ok:${String(request.params.arguments?.id ?? "")}` }] };
        }
        if (request.params.name === "rpc_fail_tool") {
          throw new Error("invalid params on server");
        }
        throw new Error(`unknown tool: ${request.params.name}`);
      });

      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
      return;
    }

    openApiRequests++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ url: req.url }));
  });

  const mcpProvider = createMcpToolProvider({ url: `${srv.baseUrl}/mcp`, secret, timeoutMs: 5000 });
  const mcp500Provider = createMcpToolProvider({ url: `${srv.baseUrl}/mcp-500`, secret, timeoutMs: 5000 });
  const openApiProvider = createOpenApiToolProvider({
    document: {
      openapi: "3.1.0",
      paths: {
        "/{segment}": {
          get: {
            operationId: "getSegment",
            parameters: [
              { name: "segment", in: "path", required: true, schema: { type: "string" } },
              { name: "filter", in: "query", schema: { type: "string" } },
              { name: "X-Tag", in: "header", schema: { type: "string" } },
            ],
          },
        },
      },
    },
    baseUrl: `${srv.baseUrl}/api/v1`,
    secret,
  });

  try {
    const signal = new AbortController().signal;
    await mcpProvider.list(signal);

    // Finding 1: A runs a slow tool while B triggers a JSON-RPC error and C calls an unlisted tool.
    // A must succeed and not be aborted by B/C.
    const slowPromise = mcpProvider.call("slow_tool", { id: "A1" }, TEST_CTX, signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const rpcErrPromise = mcpProvider.call("rpc_fail_tool", {}, TEST_CTX, signal);
    const unlistedPromise = mcpProvider.call("never_listed_tool", {}, TEST_CTX, signal);

    const [slowRes, rpcErrRes, unlistedRes] = await Promise.allSettled([
      slowPromise,
      rpcErrPromise,
      unlistedPromise,
    ]);
    assert.equal(rpcErrRes.status, "rejected");
    assert.equal(unlistedRes.status, "rejected");
    assert.equal(slowRes.status, "fulfilled", "in-flight slow tool call must survive another caller's JSON-RPC error");
    if (slowRes.status === "fulfilled") {
      assert.equal(slowRes.value.text, "slow-ok:A1");
    }

    // Finding 2 (MCP): unlisted tools and schema-invalid args are rejected locally without contacting the server.
    const callsBefore = mcpCallRequests;
    await assert.rejects(() => mcpProvider.call("unlisted_again", {}, TEST_CTX, signal), /not listed|unknown|not available/i);
    await assert.rejects(() => mcpProvider.call("slow_tool", { id: 123 }, TEST_CTX, signal), /invalid|schema|string/i);
    await assert.rejects(() => mcpProvider.call("slow_tool", {}, TEST_CTX, signal), /invalid|schema|required/i);
    assert.equal(mcpCallRequests, callsBefore, "unlisted or schema-invalid MCP calls must not hit the site");

    // Finding 4: MCP HTTP error body is truncated to <= 300 chars.
    let httpErr: unknown;
    try {
      await mcp500Provider.list(signal);
    } catch (err) {
      httpErr = err;
    }
    assert.ok(httpErr instanceof Error);
    assert.ok(httpErr.message.length <= 300, `expected MCP HTTP error <= 300 chars, got ${httpErr.message.length}`);

    // Finding 5 & 6: OpenAPI rejects "." / ".." path segments and objects that would stringify to "[object Object]".
    const openApiBefore = openApiRequests;
    await assert.rejects(() => openApiProvider.call("getSegment", { segment: ".." }, TEST_CTX, signal), /path|invalid|segment/i);
    await assert.rejects(() => openApiProvider.call("getSegment", { segment: "." }, TEST_CTX, signal), /path|invalid|segment/i);
    await assert.rejects(
      () => openApiProvider.call("getSegment", { segment: { evil: true } }, TEST_CTX, signal),
      /invalid|schema|string|primitive/i,
    );
    await assert.rejects(
      () => openApiProvider.call("getSegment", { segment: "ok", filter: { nested: 1 } }, TEST_CTX, signal),
      /invalid|schema|string|primitive/i,
    );
    await assert.rejects(
      () => openApiProvider.call("getSegment", { segment: "ok", "X-Tag": { nested: 1 } }, TEST_CTX, signal),
      /invalid|schema|string|primitive/i,
    );
    assert.equal(openApiRequests, openApiBefore, "invalid OpenAPI path/param calls must not hit the site");
  } finally {
    await mcpProvider.close();
    await mcp500Provider.close();
    await srv.close();
  }
});

test("MCP does not reset shared connection on non-transport SDK/parse errors", async () => {
  const secret = "parse-err-secret";
  let initializeCount = 0;

  const srv = await startServer(async (req, res) => {
    if (!verifyBearer(req, secret)) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("unauthorized");
      return;
    }
    if (req.url === "/mcp" && req.method === "POST") {
      const body = (await readJsonBody(req)) as { id?: number | string; method?: string; params?: { name?: string } };
      if (body?.method === "initialize") {
        initializeCount++;
      }
      if (body?.method === "tools/call" && body.params?.name === "malformed_result_tool") {
        // Return a 200 JSON-RPC response whose result fails SDK schema parsing (ordinary Error, not transport failure).
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: "not-an-array" } }));
        return;
      }

      const mcpServer = new Server({ name: "parse-err-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });
      mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          { name: "malformed_result_tool", description: "Bad result", inputSchema: { type: "object", properties: {} } },
          { name: "ok_tool", description: "Good tool", inputSchema: { type: "object", properties: {} } },
        ],
      }));
      mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
        if (request.params.name === "ok_tool") {
          return { content: [{ type: "text", text: "still-connected" }] };
        }
        throw new Error(`unexpected ${request.params.name}`);
      });

      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }
    res.writeHead(405);
    res.end();
  });

  const provider = createMcpToolProvider({ url: `${srv.baseUrl}/mcp`, secret, timeoutMs: 5000 });
  try {
    const signal = new AbortController().signal;
    await provider.list(signal);
    assert.equal(initializeCount, 1);

    await assert.rejects(() => provider.call("malformed_result_tool", {}, TEST_CTX, signal));
    const reply = await provider.call("ok_tool", {}, TEST_CTX, signal);
    assert.equal(reply.text, "still-connected");
    assert.equal(initializeCount, 1, "non-transport parse error must not reset the shared MCP connection");
  } finally {
    await provider.close();
    await srv.close();
  }
});

test("MCP and OpenAPI pass ToolCallContext and parse/validate ToolResult hints", async () => {
  const secret = "ctx-hints-secret";
  const warnings: string[] = [];
  const logger = { warn: (msg: string) => warnings.push(msg) };
  let receivedMcpMeta: Record<string, unknown> | undefined;
  let receivedOpenApiHeaders: Record<string, string | undefined> = {};

  const srv = await startServer(async (req, res) => {
    if (!verifyBearer(req, secret)) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("unauthorized");
      return;
    }

    if (req.url === "/mcp" && req.method === "POST") {
      const body = (await readJsonBody(req)) as {
        id?: number | string;
        method?: string;
        params?: { name?: string; _meta?: Record<string, unknown> };
      };
      if (body?.method === "tools/call") {
        receivedMcpMeta = body.params?._meta;
        if (body.params?.name === "valid_hints") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                content: [{ type: "text", text: "Prepared summary" }],
                _meta: {
                  "n2n-aidesk/action": "confirm-installation",
                  "n2n-aidesk/staffNote": "Building: Harbor Tower\nNeeds verification",
                  "n2n-aidesk/handoffLabel": "Harbor Tower",
                  "n2n-aidesk/handoff": true,
                  "n2n-aidesk/connecting": "Noted. Our staff will contact you\nto arrange installation.",
                  "n2n-aidesk/clearPlace": true,
                },
              },
            }),
          );
          return;
        }
        if (body.params?.name === "invalid_hints") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                content: [{ type: "text", text: "Fallback text" }],
                _meta: {
                  "n2n-aidesk/action": "bad action with spaces!",
                  "n2n-aidesk/staffNote": "x".repeat(2001),
                  "n2n-aidesk/handoffLabel": "line1\nline2",
                  "n2n-aidesk/handoff": "true",
                  "n2n-aidesk/connecting": "x".repeat(2001),
                  "n2n-aidesk/clearPlace": "true",
                },
              },
            }),
          );
          return;
        }
      }

      const mcpServer = new Server({ name: "ctx-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });
      mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          { name: "valid_hints", description: "Returns valid hints", inputSchema: { type: "object", properties: {} } },
          { name: "invalid_hints", description: "Returns invalid hints", inputSchema: { type: "object", properties: {} } },
        ],
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }

    if (req.url === "/api/valid-hints") {
      receivedOpenApiHeaders = {
        session: req.headers["x-n2n-session"] as string | undefined,
        channel: req.headers["x-n2n-channel"] as string | undefined,
        locale: req.headers["x-n2n-locale"] as string | undefined,
        place: req.headers["x-n2n-place"] as string | undefined,
      };
      res.writeHead(200, {
        "content-type": "text/plain",
        "X-N2n-Action": "confirm-order",
        // texts are percent-encoded (UTF-8), so they may hold any language
        "X-N2n-Staff-Note": encodeURIComponent("贵宾客户，需要回电\n100% 确认"),
        "X-N2n-Handoff-Label": encodeURIComponent("Harbor Residence អគារ"),
        "X-N2n-Handoff": "true",
        "X-N2n-Connecting": encodeURIComponent("យើងបានកត់ត្រាព័ត៌មានរបស់អ្នក។"),
        "X-N2n-Clear-Place": "true",
      });
      res.end("Order ready");
      return;
    }

    if (req.url === "/api/invalid-hints") {
      res.writeHead(200, {
        "content-type": "text/plain",
        "X-N2n-Action": "a".repeat(65),
        "X-N2n-Staff-Note": "   ",
        "X-N2n-Handoff-Label": "b".repeat(129),
        "X-N2n-Handoff": "yes",
        // a malformed percent sequence is dropped like any invalid hint
        "X-N2n-Connecting": "%E4%B8",
        "X-N2n-Clear-Place": "yes",
      });
      res.end("Still succeeds");
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const ctx = {
    sessionId: "sess-42",
    channel: "web",
    locale: "km",
    place: { latitude: 11.5564, longitude: 104.9282, accuracy: 25 },
  };
  const mcpProvider = createMcpToolProvider({ url: `${srv.baseUrl}/mcp`, secret, logger });
  const openApiProvider = createOpenApiToolProvider({
    document: {
      openapi: "3.1.0",
      paths: {
        "/valid-hints": {
          get: {
            operationId: "validHints",
            parameters: [{ name: "X-N2n-Session", in: "header", schema: { type: "string" } }],
          },
        },
        "/invalid-hints": { get: { operationId: "invalidHints" } },
      },
    },
    baseUrl: `${srv.baseUrl}/api`,
    secret,
    logger,
  });

  try {
    const signal = new AbortController().signal;

    // 1. MCP sends context in _meta and parses valid hints.
    const mcpValid = await mcpProvider.call("valid_hints", {}, ctx, signal);
    assert.deepEqual(receivedMcpMeta, {
      "n2n-aidesk/session": "sess-42",
      "n2n-aidesk/channel": "web",
      "n2n-aidesk/locale": "km",
      "n2n-aidesk/place": { latitude: 11.5564, longitude: 104.9282, accuracy: 25 },
    });
    assert.deepEqual(mcpValid, {
      text: "Prepared summary",
      action: "confirm-installation",
      staffNote: "Building: Harbor Tower\nNeeds verification",
      handoffLabel: "Harbor Tower",
      handoff: true,
      connecting: "Noted. Our staff will contact you\nto arrange installation.",
      clearPlace: true,
    });
    assert.equal(warnings.length, 0);

    // 2. MCP drops invalid hints and logs warnings.
    const mcpInvalid = await mcpProvider.call("invalid_hints", {}, ctx, signal);
    assert.deepEqual(mcpInvalid, { text: "Fallback text" });
    assert.equal(warnings.length, 6);

    // 3. OpenAPI strips forbidden X-N2n-* header params from schema, sends real context headers, and parses valid hints.
    const openApiSpecs = await openApiProvider.list(signal);
    const validSpec = openApiSpecs.find((s) => s.name === "validHints");
    assert.ok(validSpec);
    assert.equal(Object.hasOwn(validSpec.parameters.properties as Record<string, unknown>, "X-N2n-Session"), false);

    const openApiValid = await openApiProvider.call("validHints", {}, ctx, signal);
    assert.equal(receivedOpenApiHeaders.session, "sess-42");
    assert.equal(receivedOpenApiHeaders.channel, "web");
    assert.equal(receivedOpenApiHeaders.locale, "km");
    assert.deepEqual(JSON.parse(receivedOpenApiHeaders.place ?? "{}"), ctx.place);
    assert.deepEqual(openApiValid, {
      text: "Order ready",
      action: "confirm-order",
      staffNote: "贵宾客户，需要回电\n100% 确认",
      handoffLabel: "Harbor Residence អគារ",
      handoff: true,
      connecting: "យើងបានកត់ត្រាព័ត៌មានរបស់អ្នក។",
      clearPlace: true,
    });

    // 4. OpenAPI drops invalid response hint headers and logs warnings.
    const warnBefore = warnings.length;
    const openApiInvalid = await openApiProvider.call("invalidHints", {}, ctx, signal);
    assert.deepEqual(openApiInvalid, { text: "Still succeeds" });
    assert.equal(warnings.length - warnBefore, 6);
  } finally {
    await mcpProvider.close();
    await srv.close();
  }
});

test("createMcpToolProvider reads the server's resources: every page up to 1000, text contents joined, blobs left out; null without the capability", async () => {
  const SECRET = "shared-mcp-secret-123";
  const total = 1001;
  let withResources = true;
  const srv = await startServer(async (req, res) => {
    if (!verifyBearer(req, SECRET) || req.method !== "POST") {
      res.statusCode = 401;
      res.end();
      return;
    }
    const body = await readJsonBody(req);
    const mcpServer = new Server({ name: "fake-site-mcp", version: "1.0.0" }, { capabilities: withResources ? { resources: {} } : { tools: {} } });
    if (withResources) {
      mcpServer.setRequestHandler(ListResourcesRequestSchema, async (request) => {
        const start = Number(request.params?.cursor ?? 0);
        const resources = Array.from({ length: Math.min(400, total - start) }, (_, i) => ({
          uri: `kb://${start + i}`,
          name: `entry-${start + i}`,
          ...(start + i === 0 ? { title: "First", description: "The first entry", _meta: { "n2n-aidesk/pinned": true } } : {}),
        }));
        return { resources, ...(start + 400 < total ? { nextCursor: String(start + 400) } : {}) };
      });
      mcpServer.setRequestHandler(ReadResourceRequestSchema, async (request) => ({
        contents: [
          { uri: request.params.uri, text: `text of ${request.params.uri}` },
          { uri: request.params.uri, blob: "aGVsbG8=" },
          { uri: request.params.uri, text: "more" },
        ],
      }));
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, body);
    await transport.close();
    await mcpServer.close();
  });
  const provider = createMcpToolProvider({ url: `${srv.baseUrl}/mcp`, secret: SECRET });
  const plain = createMcpToolProvider({ url: `${srv.baseUrl}/mcp`, secret: SECRET });
  try {
    const resources = await provider.readResources(new AbortController().signal);
    assert.ok(resources);
    assert.equal(resources.length, 1000);
    assert.deepEqual(resources[0], {
      uri: "kb://0", name: "entry-0", title: "First", description: "The first entry", meta: { "n2n-aidesk/pinned": true }, text: "text of kb://0\nmore",
    });
    assert.deepEqual(resources[999], { uri: "kb://999", name: "entry-999", text: "text of kb://999\nmore" });
    withResources = false;
    assert.equal(await plain.readResources(new AbortController().signal), null);
  } finally {
    await provider.close();
    await plain.close();
    await srv.close();
  }
});

for (const dynamic of [false, true]) {
  test(`OpenAPI flattened body preserves ${dynamic ? "dynamic fields" : "optional body requirements"}`, async () => {
    const received: unknown[] = [];
    const site = await startServer(async (req, res) => {
      received.push(await readJsonBody(req));
      res.end("ok");
    });
    try {
      const schema = dynamic
        ? { type: "object", properties: {}, additionalProperties: { type: "string" }, maxProperties: 1 }
        : { type: "object", properties: { name: { type: "string" }, age: { type: "integer" } }, required: ["name"] };
      const post = {
        operationId: "save",
        parameters: [{ in: "query", name: "id", required: true, schema: { type: "integer" } }],
        requestBody: { required: dynamic, content: { "application/json": { schema } } },
      };
      const provider = createOpenApiToolProvider({
        baseUrl: site.baseUrl, secret: "test", document: { paths: { "/save": { post } } },
      });
      const call = (args: object) => provider.call("save", args, TEST_CTX, new AbortController().signal);
      if (dynamic) {
        await call({ id: 1, city: "Paris" });
        await assert.rejects(call({ id: 1, city: "Paris", country: "France" }), /Invalid arguments/);
        await assert.rejects(call({ id: 1, city: 42 }), /Invalid arguments/);
        assert.deepEqual(received, [{ city: "Paris" }]);
      } else {
        const [tool] = await provider.list(new AbortController().signal);
        assert.deepEqual(tool.parameters.required, ["id"]);
        for (const key of ["anyOf", "oneOf", "allOf"]) {
          assert.equal(Object.hasOwn(tool.parameters, key), false, `tool parameters must omit root ${key}`);
        }
        await call({ id: 1 });
        await assert.rejects(call({ id: 1, age: 42 }), /Invalid arguments/);
        await call({ id: 1, name: "Alex" });
        assert.deepEqual(received, [undefined, { name: "Alex" }]);
      }
    } finally {
      await site.close();
    }
  });
}

test("MCP rejects repeated cursors in tool and resource listings", async () => {
  const requests: string[] = [];
  const provider = createMcpToolProvider({
    url: "https://example.org/mcp", secret: "s",
    fetch: async (_, init) => {
      if (init?.method === "GET") return new Response(null, { status: 405 });
      const { method, id, params } = JSON.parse(String(init?.body));
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      requests.push(method);
      const result = method === "initialize"
        ? { protocolVersion: params.protocolVersion, serverInfo: { name: "site", version: "1" }, capabilities: { tools: {}, resources: {} } }
        : { [method.split("/")[0]]: [], nextCursor: "same" };
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  });
  try {
    const signal = AbortSignal.timeout(5000);
    const results = await Promise.allSettled([provider.list(signal), provider.readResources(signal)]);
    for (const result of results) {
      assert.equal(result.status, "rejected");
      assert.match(result.reason.message, /repeated cursor/i);
    }
    for (const name of ["tools/list", "resources/list"]) assert.equal(requests.filter(r => r === name).length, 2);
  } finally {
    await provider.close();
  }
});

for (const ref of ["#/items/0", "#/my%20schema"]) {
  test(`OpenAPI resolves local reference ${ref}`, async () => {
    const schema = { type: "integer" };
    const provider = createOpenApiToolProvider({
      baseUrl: "https://example.org", secret: "s",
      document: { items: [schema], "my schema": schema, paths: { "/check": { get: {
        parameters: [{ in: "query", name: "n", schema: { $ref: ref } }],
      } } } },
    });
    const [tool] = await provider.list(AbortSignal.timeout(1000));
    assert.deepEqual(tool.parameters.properties, { n: schema });
  });
}

for (const media of ["Application/JSON; charset=utf-8", "application/merge-patch+json"]) {
  test(`OpenAPI sends the declared JSON media type ${media}`, async () => {
    const provider = createOpenApiToolProvider({
      baseUrl: "https://example.org", secret: "s",
      document: { paths: { "/item": { patch: {
        operationId: "edit", requestBody: { required: true, content: { "application/json": {}, [media]: { schema: { type: "string" } } } },
      } } } },
      fetch: async (_, init) => {
        assert.equal(new Headers(init?.headers).get("Content-Type"), media);
        assert.equal(init?.body, JSON.stringify("value"));
        return new Response("ok");
      },
    });
    await provider.call("edit", { body: "value" }, TEST_CTX, AbortSignal.timeout(1000));
  });
}

test("OpenAPI rejects a parameter that collides with the body argument", () => {
  assert.throws(() => createOpenApiToolProvider({
    baseUrl: "https://example.org", secret: "s",
    document: { paths: { "/item": { post: {
      parameters: [{ in: "query", name: "body" }],
      requestBody: { content: { "application/json": { schema: { type: "integer" } } } },
    } } } },
  }), /conflicting parameter name "body"/i);
});

test("OpenAPI operation headers override path headers regardless of casing", async () => {
  const provider = createOpenApiToolProvider({
    baseUrl: "https://example.org", secret: "s",
    document: { paths: { "/item": {
      parameters: [{ in: "header", name: "X-Tag", required: true }],
      get: { parameters: [{ in: "header", name: "x-tag" }] },
    } } },
  });
  const [tool] = await provider.list(AbortSignal.timeout(1000));
  assert.deepEqual(tool.parameters.properties, { "x-tag": { type: "string" } });
});

test("multiline tool hints accept CRLF and normalize it to LF", async () => {
  const provider = createOpenApiToolProvider({
    baseUrl: "https://example.org", secret: "s",
    document: { paths: { "/item": { get: { operationId: "read" } } } },
    fetch: async () => new Response("ok", { headers: {
      "X-N2n-Staff-Note": "a%0D%0Ab", "X-N2n-Connecting": "c%0D%0Ad",
    } }),
  });
  assert.deepEqual(await provider.call("read", {}, TEST_CTX, AbortSignal.timeout(1000)), {
    text: "ok", staffNote: "a\nb", connecting: "c\nd",
  });
});

test("OpenAPI non-2xx error keeps the HTTP status and omits the upstream response body", async () => {
  const provider = createOpenApiToolProvider({
    baseUrl: "https://example.org", secret: "s",
    document: { paths: { "/fail": { get: { operationId: "failOp" } } } },
    fetch: async () => new Response("SQLSTATE[HY000] password=super-secret-db-pass", { status: 500 }),
  });
  await assert.rejects(
    () => provider.call("failOp", {}, TEST_CTX, AbortSignal.timeout(1000)),
    (err: Error) => {
      assert.match(err.message, /HTTP 500/);
      assert.doesNotMatch(err.message, /super-secret-db-pass|SQLSTATE/);
      return true;
    },
  );
});

test("OpenAPI list returns stable parameter schemas so 1000 turns do not grow Ajv's cache", async () => {
  const AjvModule = await import("ajv");
  const AjvCtor = ((AjvModule as unknown as { default?: new (opts?: Record<string, unknown>) => any }).default ?? AjvModule) as new (opts?: Record<string, unknown>) => any;
  const ajv = new AjvCtor({ allErrors: true, strict: false, validateFormats: false });
  const validators = new WeakMap<Record<string, unknown>, unknown>();
  const provider = createOpenApiToolProvider({
    baseUrl: "https://example.org", secret: "s",
    document: { paths: { "/order/{id}": { get: {
      operationId: "getOrder",
      parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
    } } } },
    fetch: async () => new Response("ok"),
  });
  const signal = AbortSignal.timeout(5000);
  for (let i = 0; i < 1000; i++) {
    const [tool] = await provider.list(signal);
    if (!validators.has(tool.parameters)) {
      validators.set(tool.parameters, ajv.compile({ ...tool.parameters }));
    }
  }
  assert.ok(ajv._cache.size <= 2, `expected bounded Ajv cache, got ${ajv._cache.size}`);
});

test("MCP readResources aborts in-flight reads and starts no further reads after the first failure", async () => {
  const resources = Array.from({ length: 20 }, (_, i) => ({ uri: `kb://${i}`, name: `entry-${i}` }));
  const readUris: string[] = [];
  let abortedInFlight = 0;
  let releaseSlowReads!: () => void;
  const slowGate = new Promise<void>((resolve) => { releaseSlowReads = resolve; });

  const provider = createMcpToolProvider({
    url: "https://example.org/mcp",
    secret: "s",
    fetch: async (_input, init) => {
      if (init?.method === "GET") return new Response(null, { status: 405 });
      const { method, id, params } = JSON.parse(String(init?.body)) as {
        method: string;
        id?: number;
        params?: { protocolVersion?: string; uri?: string };
      };
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { protocolVersion: params?.protocolVersion, serverInfo: { name: "site", version: "1" }, capabilities: { resources: {} } },
        });
      }
      if (method === "resources/list") {
        return Response.json({ jsonrpc: "2.0", id, result: { resources } });
      }
      if (method === "resources/read") {
        const uri = params?.uri ?? "";
        readUris.push(uri);
        if (uri === "kb://0") {
          // Let the other initial workers start in parallel, then fail the first resource with an MCP error
          // (non-transport failure so the shared connection stays open).
          await new Promise((resolve) => setTimeout(resolve, 20));
          return Response.json({
            jsonrpc: "2.0",
            id,
            error: { code: -32002, message: "Resource not found" },
          });
        }
        return await new Promise<Response>((resolve, reject) => {
          const onAbort = () => {
            abortedInFlight++;
            reject(init?.signal?.reason ?? new Error("aborted"));
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener("abort", onAbort, { once: true });
          void slowGate.then(() => {
            init?.signal?.removeEventListener("abort", onAbort);
            resolve(Response.json({ jsonrpc: "2.0", id, result: { contents: [{ uri, text: `text ${uri}` }] } }));
          });
        });
      }
      return new Response(null, { status: 404 });
    },
  });

  try {
    await assert.rejects(
      () => provider.readResources(AbortSignal.timeout(5000)),
      /Resource not found/,
    );
    // Allow any leaked background workers a chance to issue additional reads if they were not stopped.
    releaseSlowReads();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(abortedInFlight, 7, `expected all 7 other in-flight resource reads to be aborted, got ${abortedInFlight}`);
    assert.equal(readUris.length, 8, `expected no new reads after first failure (8 initial workers), got ${readUris.length}`);
  } finally {
    releaseSlowReads();
    await provider.close();
  }
});

test("MCP repeated list and call reuse compiled validators and rebuild Ajv when cache exceeds 500 schemas", async () => {
  const AjvModule = await import("ajv");
  const AjvCtor = ((AjvModule as unknown as { default?: { prototype: { compile: Function } } }).default ?? AjvModule) as {
    prototype: { compile: Function };
  };
  const originalCompile = AjvCtor.prototype.compile;
  let compileCount = 0;
  let lastAjvInstance: any;
  AjvCtor.prototype.compile = function patchedCompile(this: any, ...args: unknown[]) {
    compileCount++;
    lastAjvInstance = this;
    return originalCompile.apply(this, args);
  };

  let dynamicProp = "id";
  const provider = createMcpToolProvider({
    url: "https://example.org/mcp",
    secret: "s",
    fetch: async (_input, init) => {
      if (init?.method === "GET") return new Response(null, { status: 405 });
      const { method, id, params } = JSON.parse(String(init?.body)) as {
        method: string;
        id?: number;
        params?: { protocolVersion?: string };
      };
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { protocolVersion: params?.protocolVersion, serverInfo: { name: "site", version: "1" }, capabilities: { tools: {} } },
        });
      }
      if (method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            tools: [{
              name: "lookup_order",
              description: "Look up an order",
              inputSchema: {
                type: "object",
                properties: { [dynamicProp]: { type: "string" } },
                required: [dynamicProp],
                additionalProperties: false,
              },
            }],
          },
        });
      }
      if (method === "tools/call") {
        return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ok" }] } });
      }
      return new Response(null, { status: 404 });
    },
  });

  try {
    const signal = AbortSignal.timeout(15_000);
    // 1. Same MCP tool schema across 1000 fresh list()+call() rounds must compile at most once.
    const compilesBefore = compileCount;
    for (let i = 0; i < 1000; i++) {
      await provider.list(signal);
      await provider.call("lookup_order", { id: `ORD-${i}` }, TEST_CTX, signal);
    }
    assert.ok(compileCount - compilesBefore <= 1, `expected at most 1 Ajv compile for identical MCP schema across 1000 rounds, got ${compileCount - compilesBefore}`);
    const schemaCountAfterSame = lastAjvInstance?.scope?._values?.schema?.size ?? 0;
    assert.ok(schemaCountAfterSame < 50, `expected bounded Ajv scope after 1000 identical MCP tool calls, got ${schemaCountAfterSame}`);

    // 2. More than 500 distinct schemas must reset the Ajv instance and cache instead of growing unboundedly.
    const firstInstance = lastAjvInstance;
    for (let i = 0; i < 520; i++) {
      dynamicProp = `field_${i}`;
      await provider.list(signal);
      await provider.call("lookup_order", { [dynamicProp]: "v" }, TEST_CTX, signal);
    }
    assert.notEqual(lastAjvInstance, firstInstance, "expected Ajv instance to be recreated once cache exceeds 500 schemas");
    const schemaCountAfterReset = lastAjvInstance?.scope?._values?.schema?.size ?? 0;
    assert.ok(schemaCountAfterReset < 200, `expected reset Ajv scope to stay small, got ${schemaCountAfterReset}`);
  } finally {
    AjvCtor.prototype.compile = originalCompile;
    await provider.close();
  }
});

test("OpenAPI ignores recursive response schemas and still rejects recursive request schemas", async () => {
  const category = { type: "object", properties: { children: { type: "array", items: { $ref: "#/components/schemas/Category" } } } };
  const json = { content: { "application/json": { schema: { $ref: "#/components/schemas/Category" } } } };
  const make = (operation: object) => createOpenApiToolProvider({
    baseUrl: "https://example.org", secret: "s",
    document: { paths: { "/c": { $ref: "#/items/c" } }, items: { c: { get: operation } }, components: { schemas: { Category: category } } },
  });
  const [tool] = await make({ operationId: "tree", responses: { 200: json } }).list(AbortSignal.timeout(1000));
  assert.equal(tool.name, "tree");
  assert.throws(() => make({ requestBody: json }), /Circular/);
});

test("OpenAPI 3.0 boolean exclusive bounds and typeless nullable are enforced as JSON Schema", async () => {
  const provider = createOpenApiToolProvider({
    baseUrl: "https://example.org", secret: "s", fetch: async () => new Response("ok"),
    document: { paths: { "/n": { post: { operationId: "n", requestBody: { content: { "application/json": { schema: { type: "object", properties: {
      low: { type: "integer", minimum: 0, exclusiveMinimum: true },
      high: { type: "integer", maximum: 9, exclusiveMaximum: false },
      note: { nullable: true, allOf: [{ type: "string" }] },
    } } } } } } } } },
  });
  const call = (args: object) => provider.call("n", args, TEST_CTX, AbortSignal.timeout(1000));
  assert.equal((await call({ low: 1, high: 9, note: null })).text, "ok");
  await assert.rejects(call({ low: 0 }), /must be > 0/);
  await assert.rejects(call({ high: 10 }), /must be <= 9/);
  await assert.rejects(call({ note: 5 }), /Invalid arguments/);
});
