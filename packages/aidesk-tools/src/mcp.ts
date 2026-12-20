import { AsyncLocalStorage } from "node:async_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { ToolCallContext, ToolProvider, ToolResult, ToolSpec } from "@n2ns/aidesk-core/types";
import {
  createSafeFetch,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_TIMEOUT_MS,
  parseToolHints,
  type ToolLogger,
  truncateError,
  truncateErrorMessage,
  validateOriginUrl,
  validatePositiveInt,
  validateSecret,
  validateToolArgs,
} from "./http.js";

const MAX_LIST_PAGES = 50;
const MAX_LIST_TOOLS = 500;
const MAX_RESOURCES = 1000;
// resources read at once
const READ_CONCURRENCY = 8;

const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "ECONNABORTED",
  "ERR_SOCKET_CLOSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED",
]);

function hasNetworkCause(err: unknown, depth = 0): boolean {
  if (depth > 3 || !err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; cause?: unknown; message?: unknown };
  if (typeof rec.code === "string" && NETWORK_ERROR_CODES.has(rec.code)) return true;
  if (err instanceof TypeError && typeof rec.message === "string" && /fetch failed|network|socket/i.test(rec.message)) {
    return true;
  }
  return rec.cause !== undefined && hasNetworkCause(rec.cause, depth + 1);
}

export type McpToolProviderOptions = {
  url: string;
  secret: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRedirects?: number;
  clientInfo?: { name: string; version: string };
  fetch?: typeof fetch;
  logger?: ToolLogger;
};

// One resource of the server: its listing, and the text contents read from it joined (blob contents left out).
export type McpResource = {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  meta?: Record<string, unknown>;
  text: string;
};

export type McpToolProvider = ToolProvider & {
  // The server's resources (all pages of resources/list, at most 1000, each read), or null when the server does not
  // declare the resources capability.
  readResources(signal: AbortSignal): Promise<McpResource[] | null>;
  close(): Promise<void>;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatContentItem(item: Record<string, unknown>): string {
  if (item.type === "text" && typeof item.text === "string") return item.text;
  if (item.type === "resource" && isPlainObject(item.resource)) {
    if (typeof item.resource.text === "string") return item.resource.text;
    if (typeof item.resource.uri === "string") return `[resource: ${item.resource.uri}]`;
  }
  if (item.type === "resource_link" && typeof item.uri === "string") {
    return typeof item.name === "string" ? `[${item.name}: ${item.uri}]` : `[resource: ${item.uri}]`;
  }
  if (item.type === "image" || item.type === "audio") {
    const mime = typeof item.mimeType === "string" ? item.mimeType : item.type;
    return `[${mime}]`;
  }
  return JSON.stringify(item);
}

function formatCallResult(result: unknown): { text: string; isError: boolean } {
  if (!isPlainObject(result)) return { text: String(result ?? ""), isError: false };
  const isError = result.isError === true;
  const parts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const entry of result.content) {
      if (isPlainObject(entry)) {
        const formatted = formatContentItem(entry);
        if (formatted) parts.push(formatted);
      }
    }
  }
  if (parts.length > 0) return { text: parts.join("\n"), isError };
  if (result.structuredContent !== undefined) {
    return { text: JSON.stringify(result.structuredContent), isError };
  }
  return { text: "", isError };
}

// Creates a ToolProvider backed by a remote MCP server over Streamable HTTP.
export function createMcpToolProvider(options: McpToolProviderOptions): McpToolProvider {
  const endpoint = validateOriginUrl(options.url, "createMcpToolProvider: url");
  const secret = validateSecret(options.secret, "createMcpToolProvider");
  const timeoutMs = validatePositiveInt(options.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs");
  const maxResponseBytes = validatePositiveInt(
    options.maxResponseBytes,
    DEFAULT_MAX_RESPONSE_BYTES,
    "maxResponseBytes",
  );
  const maxRedirects = validatePositiveInt(options.maxRedirects, DEFAULT_MAX_REDIRECTS, "maxRedirects");
  const clientInfo = options.clientInfo ?? { name: "n2n-aidesk", version: "0.1.0" };
  const logger: ToolLogger = options.logger ?? console;

  const safeFetch = createSafeFetch({
    allowedOrigin: endpoint.origin,
    secret,
    timeoutMs,
    maxResponseBytes,
    maxRedirects,
    fetchImpl: options.fetch,
  });
  // StreamableHTTPClientTransport only forwards its own close signal to fetch; scope per-batch read signals here.
  const requestSignals = new AsyncLocalStorage<AbortSignal>();
  const scopedFetch = (input: string | URL, init?: RequestInit): Promise<Response> => {
    const scoped = requestSignals.getStore();
    if (!scoped) return safeFetch(input, init);
    const combined = init?.signal ? AbortSignal.any([init.signal, scoped]) : scoped;
    return safeFetch(input, { ...init, signal: combined });
  };

  type Connection = {
    client: Client;
    transport: StreamableHTTPClientTransport;
    inFlight: number;
    stale: boolean;
  };
  let active: Connection | null = null;
  let connecting: Promise<Connection> | null = null;
  let generation = 0;
  let knownTools: Map<string, ToolSpec> | null = null;

  async function disconnect(conn: Connection | null): Promise<void> {
    if (!conn) return;
    await conn.client.close().catch(() => {});
    await conn.transport.close().catch(() => {});
  }

  function isTransportFailure(err: unknown): boolean {
    if (err instanceof McpError) {
      return err.code === ErrorCode.ConnectionClosed;
    }
    if (err instanceof StreamableHTTPError) {
      const status = err.code;
      return status === 401 || status === 403 || status === 404 || (status !== undefined && status >= 500);
    }
    return hasNetworkCause(err);
  }

  async function markConnectionStale(target: Connection): Promise<void> {
    if (active === target) {
      active = null;
    }
    target.stale = true;
    if (target.inFlight === 0) {
      await disconnect(target);
    }
  }

  function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      return Promise.reject(signal.reason ?? new Error("MCP operation aborted"));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason ?? new Error("MCP operation aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  async function ensureConnected(signal: AbortSignal): Promise<Connection> {
    if (signal.aborted) {
      throw signal.reason ?? new Error("MCP operation aborted");
    }
    if (active) return active;
    if (!connecting) {
      const connectGen = generation;
      let pending: Promise<Connection> | null = null;
      pending = (async () => {
        const transport = new StreamableHTTPClientTransport(endpoint, {
          fetch: scopedFetch,
          requestInit: {
            headers: { Authorization: `Bearer ${secret}` },
          },
          reconnectionOptions: {
            initialReconnectionDelay: 200,
            maxReconnectionDelay: 1000,
            reconnectionDelayGrowFactor: 1.5,
            maxRetries: 0,
          },
        });
        const client = new Client(clientInfo);
        const conn: Connection = { client, transport, inFlight: 0, stale: false };
        try {
          await client.connect(transport, { timeout: timeoutMs });
          if (connectGen !== generation) {
            await disconnect(conn);
            throw new Error("MCP provider closed during connection");
          }
          active = conn;
          return conn;
        } catch (err) {
          await disconnect(conn);
          throw truncateError(err);
        } finally {
          if (connecting === pending) {
            connecting = null;
          }
        }
      })();
      connecting = pending;
      // Prevent unhandled rejection if all callers abort before the shared connect settles.
      pending.catch(() => {});
    }
    return waitWithSignal(connecting, signal);
  }

  async function withClient<T>(signal: AbortSignal, run: (client: Client) => Promise<T>): Promise<T> {
    const conn = await ensureConnected(signal);
    conn.inFlight += 1;
    try {
      return await run(conn.client);
    } catch (err) {
      if (!signal.aborted && isTransportFailure(err)) {
        await markConnectionStale(conn);
      }
      throw signal.aborted ? err : truncateError(err);
    } finally {
      conn.inFlight -= 1;
      if (conn.stale && conn.inFlight === 0) {
        await disconnect(conn);
      }
    }
  }

  async function listTools(signal: AbortSignal): Promise<ToolSpec[]> {
    const specs = await withClient(signal, async (client) => {
      const out: ToolSpec[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const response = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: timeoutMs });
        for (const tool of response.tools) {
          if (out.length >= MAX_LIST_TOOLS) {
            throw new Error(`MCP server returned more than ${MAX_LIST_TOOLS} tools`);
          }
          out.push({
            name: tool.name,
            description: tool.description ?? "",
            parameters: (tool.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
          });
        }
        if (!response.nextCursor) break;
        cursor = response.nextCursor;
        if (seen.has(cursor)) throw new Error("MCP server returned a repeated cursor");
        seen.add(cursor);
      }
      return out;
    });
    knownTools = new Map(specs.map((spec) => [spec.name, spec]));
    return specs;
  }

  async function readResources(signal: AbortSignal): Promise<McpResource[] | null> {
    return withClient(signal, async (client) => {
      if (!client.getServerCapabilities()?.resources) return null;
      const listed: Omit<McpResource, "text">[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      // every page counts at least one resource, or the listing stops at the limit of pages
      for (let page = 0; page < MAX_RESOURCES && listed.length < MAX_RESOURCES; page++) {
        const response = await client.listResources(cursor ? { cursor } : undefined, { signal, timeout: timeoutMs });
        for (const resource of response.resources.slice(0, MAX_RESOURCES - listed.length)) {
          listed.push({
            uri: resource.uri,
            name: resource.name,
            ...(typeof resource.title === "string" ? { title: resource.title } : {}),
            ...(typeof resource.description === "string" ? { description: resource.description } : {}),
            ...(isPlainObject(resource._meta) ? { meta: resource._meta } : {}),
          });
        }
        if (!response.nextCursor) break;
        cursor = response.nextCursor;
        if (seen.has(cursor)) throw new Error("MCP server returned a repeated cursor");
        seen.add(cursor);
      }
      const out: McpResource[] = new Array(listed.length);
      let next = 0;
      const batchAbort = new AbortController();
      const readSignal = AbortSignal.any([signal, batchAbort.signal]);
      let firstError: unknown;
      let failed = false;
      const worker = async () => {
        while (!readSignal.aborted && next < listed.length) {
          const index = next++;
          const entry = listed[index]!;
          try {
            const read = await requestSignals.run(readSignal, () =>
              client.readResource({ uri: entry.uri }, { signal: readSignal, timeout: timeoutMs }),
            );
            const text = read.contents
              .map((content) => ("text" in content && typeof content.text === "string" ? content.text : undefined))
              .filter((t): t is string => t !== undefined)
              .join("\n");
            out[index] = { ...entry, text };
          } catch (err) {
            if (!failed) {
              failed = true;
              firstError = err;
              batchAbort.abort();
            }
            return;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, listed.length) }, worker));
      if (failed) throw firstError;
      return out;
    });
  }

  return {
    list: listTools,
    readResources,

    async call(name: string, args: unknown, context: ToolCallContext, signal: AbortSignal): Promise<ToolResult> {
      if (knownTools === null) {
        await listTools(signal);
      }
      const spec = knownTools?.get(name);
      if (!spec) {
        throw new Error(`MCP tool "${name}" is not listed by the server`);
      }
      if (args !== undefined && args !== null && !isPlainObject(args)) {
        throw new Error(`MCP tool "${name}" arguments must be a JSON object`);
      }
      const normalizedArgs = (args ?? {}) as Record<string, unknown>;
      validateToolArgs(spec.parameters, normalizedArgs, name);

      const meta: Record<string, unknown> = {
        "n2n-aidesk/session": context.sessionId,
        "n2n-aidesk/channel": context.channel,
        "n2n-aidesk/locale": context.locale,
        ...(context.place ? { "n2n-aidesk/place": context.place } : {}),
      };

      const result = await withClient(signal, (client) =>
        client.callTool(
          { name, arguments: normalizedArgs, _meta: meta },
          undefined,
          { signal, timeout: timeoutMs },
        ),
      );
      const { text, isError } = formatCallResult(result);
      if (isError) {
        throw new Error(truncateErrorMessage(text || `MCP tool "${name}" returned an error`));
      }
      const rawMeta = isPlainObject(result) && isPlainObject(result._meta) ? result._meta : undefined;
      const hints = rawMeta
        ? parseToolHints(
            {
              action: rawMeta["n2n-aidesk/action"],
              staffNote: rawMeta["n2n-aidesk/staffNote"],
              handoffLabel: rawMeta["n2n-aidesk/handoffLabel"],
              connecting: rawMeta["n2n-aidesk/connecting"],
              handoff: rawMeta["n2n-aidesk/handoff"],
              clearPlace: rawMeta["n2n-aidesk/clearPlace"],
            },
            { allowStringBoolean: false, source: `MCP tool "${name}"`, logger },
          )
        : {};
      return { text, ...hints };
    },

    async close(): Promise<void> {
      generation += 1;
      const prev = active;
      active = null;
      if (prev) {
        prev.stale = true;
        await disconnect(prev);
      }
    },
  };
}
