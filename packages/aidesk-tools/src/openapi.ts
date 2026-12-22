import type { ToolCallContext, ToolProvider, ToolResult, ToolSpec } from "@n2ns/aidesk-core/types";
import {
  assertSameOrigin,
  createSafeFetch,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_TIMEOUT_MS,
  parseToolHints,
  sanitizeHeaderContextValue,
  type ToolLogger,
  validateOriginUrl,
  validatePositiveInt,
  validateSecret,
  validateToolArgs,
} from "./http.js";

const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;
type HttpMethod = (typeof HTTP_METHODS)[number];

const FORBIDDEN_HEADER_PARAMS = new Set([
  "authorization",
  "host",
  "cookie",
  "proxy-authorization",
  "x-n2n-session",
  "x-n2n-channel",
  "x-n2n-locale",
  "x-n2n-place",
]);

export type OpenApiToolProviderOptions = {
  document: Record<string, unknown> | string;
  baseUrl: string;
  secret: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRedirects?: number;
  fetch?: typeof fetch;
  logger?: ToolLogger;
};

type CompiledParam = {
  name: string;
  location: "path" | "query" | "header";
  required: boolean;
  schema: Record<string, unknown>;
};

type CompiledBody = { mediaType: string } & ({
  required: boolean;
  flattened: true;
  paramNames: Set<string>;
  schema: Record<string, unknown>;
} | {
  required: boolean;
  flattened: false;
});

type CompiledOperation = {
  spec: ToolSpec;
  method: string;
  pathTemplate: string;
  params: CompiledParam[];
  body?: CompiledBody;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else {
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
  }
  return Object.freeze(value);
}

function resolvePointer(root: Record<string, unknown>, ref: string): unknown {
  const pointer = ref.startsWith("#") ? decodeURIComponent(ref.slice(1)) : "";
  if (!pointer.startsWith("/")) {
    throw new Error(`External OpenAPI $ref "${ref}" is not allowed`);
  }
  const segments = pointer
    .slice(1)
    .split("/")
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: unknown = root;
  for (const segment of segments) {
    if (Array.isArray(current) && /^(0|[1-9]\d*)$/.test(segment) && Number(segment) < current.length) {
      current = current[Number(segment)];
      continue;
    }
    if (!isRecord(current) || !Object.hasOwn(current, segment)) {
      throw new Error(`Unresolved OpenAPI $ref "${ref}"`);
    }
    current = current[segment];
  }
  return current;
}

function dereference(root: Record<string, unknown>, value: unknown, seen = new Set<string>()): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => dereference(root, item, seen));
  }
  if (!isRecord(value)) return value;
  if (typeof value.$ref === "string") {
    const ref = value.$ref;
    if (seen.has(ref)) {
      throw new Error(`Circular OpenAPI $ref "${ref}" is not supported`);
    }
    const nextSeen = new Set(seen);
    nextSeen.add(ref);
    const target = resolvePointer(root, ref);
    return dereference(root, target, nextSeen);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = dereference(root, v, seen);
  }
  return fromOpenApi30(out);
}

// OpenAPI 3.0 schema forms that JSON Schema validators refuse: boolean exclusive bounds, and nullable without a type.
function fromOpenApi30(schema: Record<string, unknown>): Record<string, unknown> {
  for (const [exclusive, bound] of [["exclusiveMinimum", "minimum"], ["exclusiveMaximum", "maximum"]] as const) {
    if (typeof schema[exclusive] !== "boolean") continue;
    const strict = schema[exclusive] && typeof schema[bound] === "number";
    delete schema[exclusive];
    if (strict) {
      schema[exclusive] = schema[bound];
      delete schema[bound];
    }
  }
  if (typeof schema.nullable === "boolean" && schema.type === undefined) {
    const { nullable, ...rest } = schema;
    return nullable ? { anyOf: [rest, { type: "null" }] } : rest;
  }
  return schema;
}

// Follows the $ref of one object without expanding what is inside it.
function resolveRef(root: Record<string, unknown>, value: unknown): unknown {
  const seen = new Set<string>();
  while (isRecord(value) && typeof value.$ref === "string") {
    if (seen.has(value.$ref)) throw new Error(`Circular OpenAPI $ref "${value.$ref}" is not supported`);
    seen.add(value.$ref);
    value = resolvePointer(root, value.$ref);
  }
  return value;
}

function normalizePathTemplate(pathKey: string): string {
  if (!pathKey.startsWith("/") || pathKey.startsWith("//") || pathKey.includes("://")) {
    throw new Error(`Invalid OpenAPI path "${pathKey}": must be a relative path starting with "/"`);
  }
  return pathKey;
}

function fallbackOperationName(method: HttpMethod, pathTemplate: string): string {
  const slug = pathTemplate
    .replace(/[{}]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `${method}_${slug || "root"}`.slice(0, 64);
}

function sanitizeToolName(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!cleaned) {
    throw new Error(`Invalid OpenAPI operationId "${raw}"`);
  }
  return cleaned.slice(0, 64);
}

function parseDocument(input: Record<string, unknown> | string): Record<string, unknown> {
  const parsed = typeof input === "string" ? JSON.parse(input) : input;
  if (!isRecord(parsed) || !isRecord(parsed.paths)) {
    throw new Error("createOpenApiToolProvider: document must be an OpenAPI object with a paths map");
  }
  return parsed;
}

function collectParameters(
  root: Record<string, unknown>,
  pathItemParams: unknown,
  opParams: unknown,
): CompiledParam[] {
  const byKey = new Map<string, CompiledParam>();
  const lists = [Array.isArray(pathItemParams) ? pathItemParams : [], Array.isArray(opParams) ? opParams : []];
  for (const list of lists) {
    for (const raw of list) {
      const resolved = dereference(root, raw);
      if (!isRecord(resolved)) continue;
      const location = resolved.in;
      const name = resolved.name;
      if (typeof name !== "string" || !name) continue;
      if (location !== "path" && location !== "query" && location !== "header") continue;
      if (location === "header" && FORBIDDEN_HEADER_PARAMS.has(name.toLowerCase())) continue;
      const schema = isRecord(resolved.schema) ? resolved.schema : { type: "string" };
      const description = typeof resolved.description === "string" ? resolved.description : undefined;
      byKey.set(`${location}:${location === "header" ? name.toLowerCase() : name}`, {
        name,
        location,
        required: location === "path" || resolved.required === true,
        schema: description && !schema.description ? { ...schema, description } : schema,
      });
    }
  }
  return [...byKey.values()];
}

function compileDocument(doc: Record<string, unknown>): Map<string, CompiledOperation> {
  const operations = new Map<string, CompiledOperation>();
  const paths = doc.paths as Record<string, unknown>;

  for (const [rawPath, rawPathItem] of Object.entries(paths)) {
    const pathTemplate = normalizePathTemplate(rawPath);
    // only parameters and request bodies are expanded: responses are not used and may be recursive
    const pathItem = resolveRef(doc, rawPathItem);
    if (!isRecord(pathItem)) continue;

    for (const method of HTTP_METHODS) {
      const rawOp = resolveRef(doc, pathItem[method]);
      if (!isRecord(rawOp)) continue;

      const name =
        typeof rawOp.operationId === "string" && rawOp.operationId.trim()
          ? sanitizeToolName(rawOp.operationId.trim())
          : fallbackOperationName(method, pathTemplate);
      if (operations.has(name)) {
        throw new Error(`Duplicate OpenAPI tool name "${name}"`);
      }

      const summary = typeof rawOp.summary === "string" ? rawOp.summary.trim() : "";
      const desc = typeof rawOp.description === "string" ? rawOp.description.trim() : "";
      const description = [summary, desc].filter(Boolean).join(" — ") || `${method.toUpperCase()} ${pathTemplate}`;

      const params = collectParameters(doc, pathItem.parameters, rawOp.parameters);
      const properties: Record<string, unknown> = {};
      const required: string[] = [];

      for (const param of params) {
        if (Object.hasOwn(properties, param.name)) {
          throw new Error(`Conflicting parameter name "${param.name}" in OpenAPI operation "${name}"`);
        }
        properties[param.name] = param.schema;
        if (param.required) required.push(param.name);
      }

      let body: CompiledBody | undefined;
      let additionalProperties: unknown = false;
      if (rawOp.requestBody !== undefined) {
        const resolvedBody = dereference(doc, rawOp.requestBody);
        if (isRecord(resolvedBody) && isRecord(resolvedBody.content)) {
          const content = resolvedBody.content;
          const types = Object.keys(content).filter(type => {
            const media = content[type];
            return isRecord(media) && isRecord(media.schema);
          });
          const mediaType = types.find(type => type === "application/json")
            ?? types.find(type => /^application\/json\s*(?:;|$)/i.test(type))
            ?? types.find(type => /^application\/[^*;\s/]+\+json\s*(?:;|$)/i.test(type));
          const jsonMedia = mediaType && resolvedBody.content[mediaType];
          if (mediaType && isRecord(jsonMedia) && jsonMedia.schema !== undefined) {
            const bodySchema = dereference(doc, jsonMedia.schema);
            if (isRecord(bodySchema)) {
              const bodyRequired = resolvedBody.required === true;
              const bodyProps = isRecord(bodySchema.properties) ? bodySchema.properties : null;
              const fields = Array.isArray(bodySchema.required)
                ? bodySchema.required.filter((key): key is string => typeof key === "string")
                : [];
              const canFlatten =
                bodyProps !== null &&
                (bodySchema.type === "object" || bodySchema.type === undefined) &&
                fields.every((key) => !Object.hasOwn(properties, key)) &&
                Object.keys(bodyProps).every((key) => !Object.hasOwn(properties, key));

              if (canFlatten && bodyProps) {
                const paramNames = new Set(Object.keys(properties));
                additionalProperties = bodySchema.additionalProperties ?? false;
                // Optional bodies are validated when supplied, keeping root combinators out of tool schemas.
                if (bodyRequired) required.push(...fields);
                for (const [key, propSchema] of Object.entries(bodyProps)) {
                  properties[key] = propSchema;
                }
                body = { mediaType, required: bodyRequired, flattened: true, paramNames, schema: deepFreeze(bodySchema) };
              } else {
                if (Object.hasOwn(properties, "body")) {
                  throw new Error(`Conflicting parameter name "body" in OpenAPI operation "${name}"`);
                }
                properties.body = bodySchema;
                if (bodyRequired && !required.includes("body")) required.push("body");
                body = {
                  mediaType,
                  required: bodyRequired,
                  flattened: false,
                };
              }
            }
          }
        }
      }

      const parametersSchema: Record<string, unknown> = deepFreeze({
        type: "object",
        properties,
        additionalProperties,
        ...(required.length > 0 ? { required } : {}),
      });

      operations.set(name, {
        spec: { name, description, parameters: parametersSchema },
        method: method.toUpperCase(),
        pathTemplate,
        params,
        ...(body ? { body } : {}),
      });
    }
  }

  return operations;
}

function formatPrimitiveParam(value: unknown, paramName: string, location: "path" | "query" | "header"): string {
  if (typeof value === "string") {
    if (location === "header" && /[\r\n]/.test(value)) {
      throw new Error(`Invalid header parameter "${paramName}": newlines are not allowed`);
    }
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  throw new Error(`Invalid ${location} parameter "${paramName}": expected a primitive value`);
}

function buildOperationUrl(baseUrl: URL, pathTemplate: string, args: Record<string, unknown>): URL {
  const resolvedPath = pathTemplate.replace(/\{([^}]+)\}/g, (_, paramName: string) => {
    const raw = args[paramName];
    if (raw === undefined || raw === null || raw === "") {
      throw new Error(`Missing required path parameter "${paramName}"`);
    }
    const str = formatPrimitiveParam(raw, paramName, "path");
    if (str === "" || str === "." || str === "..") {
      throw new Error(`Invalid path parameter "${paramName}": dot segments are not allowed`);
    }
    return encodeURIComponent(str);
  });

  const basePath = baseUrl.pathname.replace(/\/+$/, "");
  const joinedPath = `${basePath}${resolvedPath.startsWith("/") ? resolvedPath : `/${resolvedPath}`}`;
  const target = new URL(baseUrl.origin);
  target.pathname = joinedPath;
  assertSameOrigin(target, baseUrl.origin, "OpenAPI request URL");
  if (basePath !== "" && target.pathname !== basePath && !target.pathname.startsWith(`${basePath}/`)) {
    throw new Error(`OpenAPI request path "${target.pathname}" escapes configured base path "${basePath}"`);
  }
  return target;
}

// Creates a ToolProvider that converts OpenAPI 3.x operations into callable HTTP tools pinned to baseUrl's origin.
export function createOpenApiToolProvider(options: OpenApiToolProviderOptions): ToolProvider {
  const baseUrl = validateOriginUrl(options.baseUrl, "createOpenApiToolProvider: baseUrl");
  const secret = validateSecret(options.secret, "createOpenApiToolProvider");
  const timeoutMs = validatePositiveInt(options.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs");
  const maxResponseBytes = validatePositiveInt(
    options.maxResponseBytes,
    DEFAULT_MAX_RESPONSE_BYTES,
    "maxResponseBytes",
  );
  const maxRedirects = validatePositiveInt(options.maxRedirects, DEFAULT_MAX_REDIRECTS, "maxRedirects");
  const logger: ToolLogger = options.logger ?? console;

  const doc = parseDocument(options.document);
  const operations = compileDocument(doc);
  const safeFetch = createSafeFetch({
    allowedOrigin: baseUrl.origin,
    secret,
    timeoutMs,
    maxResponseBytes,
    maxRedirects,
    fetchImpl: options.fetch,
  });

  return {
    async list(signal: AbortSignal): Promise<ToolSpec[]> {
      if (signal.aborted) {
        throw signal.reason ?? new Error("OpenAPI list aborted");
      }
      return [...operations.values()].map((op) => ({
        name: op.spec.name,
        description: op.spec.description,
        parameters: op.spec.parameters,
      }));
    },

    async call(name: string, rawArgs: unknown, context: ToolCallContext, signal: AbortSignal): Promise<ToolResult> {
      const op = operations.get(name);
      if (!op) {
        throw new Error(`Unknown OpenAPI tool "${name}"`);
      }
      if (rawArgs !== undefined && rawArgs !== null && !isRecord(rawArgs)) {
        throw new Error(`OpenAPI tool "${name}" arguments must be a JSON object`);
      }
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      validateToolArgs(op.spec.parameters, args, name);

      const url = buildOperationUrl(baseUrl, op.pathTemplate, args);
      const headers = new Headers({ Accept: "application/json, text/plain;q=0.9, */*;q=0.1" });

      for (const param of op.params) {
        const value = args[param.name];
        if (value === undefined || value === null) {
          if (param.required) {
            throw new Error(`Missing required ${param.location} parameter "${param.name}" for tool "${name}"`);
          }
          continue;
        }
        if (param.location === "query") {
          if (Array.isArray(value)) {
            for (const item of value) {
              url.searchParams.append(param.name, formatPrimitiveParam(item, param.name, "query"));
            }
          } else {
            url.searchParams.set(param.name, formatPrimitiveParam(value, param.name, "query"));
          }
        } else if (param.location === "header") {
          headers.set(param.name, formatPrimitiveParam(value, param.name, "header"));
        }
      }

      let bodyStr: string | undefined;
      if (op.body) {
        if (op.body.flattened) {
          const { paramNames } = op.body;
          const payload = Object.fromEntries(Object.entries(args).filter(([key]) => !paramNames.has(key)));
          if (Object.keys(payload).length > 0 || op.body.required) {
            validateToolArgs(op.body.schema, payload, name);
            bodyStr = JSON.stringify(payload);
          }
        } else if (args.body !== undefined) {
          bodyStr = JSON.stringify(args.body);
        } else if (op.body.required) {
          throw new Error(`Missing required request body for tool "${name}"`);
        }
        if (bodyStr !== undefined) headers.set("Content-Type", op.body.mediaType);
      }

      const sessionHeader = sanitizeHeaderContextValue(context.sessionId);
      const channelHeader = sanitizeHeaderContextValue(context.channel);
      const localeHeader = sanitizeHeaderContextValue(context.locale);
      if (sessionHeader) headers.set("X-N2n-Session", sessionHeader);
      if (channelHeader) headers.set("X-N2n-Channel", channelHeader);
      if (localeHeader) headers.set("X-N2n-Locale", localeHeader);
      if (context.place) {
        headers.set("X-N2n-Place", JSON.stringify(context.place));
      }

      const response = await safeFetch(url, {
        method: op.method,
        headers,
        ...(bodyStr !== undefined ? { body: bodyStr } : {}),
        signal,
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`OpenAPI tool "${name}" failed with HTTP ${response.status}`);
      }
      const text = await response.text();

      // the text hints are percent-encoded UTF-8 (a header carries ASCII only); a value that does not decode is dropped
      const textHint = (header: string, hint: string): string | undefined => {
        const raw = response.headers.get(header);
        if (raw === null) return undefined;
        try {
          return decodeURIComponent(raw);
        } catch {
          logger.warn(`OpenAPI tool "${name}": dropped ${hint} hint that is not valid percent-encoding`);
          return undefined;
        }
      };
      const hints = parseToolHints(
        {
          action: response.headers.get("x-n2n-action") ?? undefined,
          staffNote: textHint("x-n2n-staff-note", "staffNote"),
          handoffLabel: textHint("x-n2n-handoff-label", "handoffLabel"),
          handoff: response.headers.get("x-n2n-handoff") ?? undefined,
          clearPlace: response.headers.get("x-n2n-clear-place") ?? undefined,
          connecting: textHint("x-n2n-connecting", "connecting"),
        },
        { allowStringBoolean: true, source: `OpenAPI tool "${name}"`, logger },
      );
      return { text, ...hints };
    },
  };
}
