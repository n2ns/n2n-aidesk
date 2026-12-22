import AjvModule, { type ValidateFunction } from "ajv";
import Ajv2020Module from "ajv/dist/2020.js";
import type { ToolResult } from "@n2ns/aidesk-core/types";

export type ToolLogger = { warn(message: string): void };

export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MAX_REDIRECTS = 5;
export const MAX_ERROR_CHARS = 300;
export const MAX_ACTION_CHARS = 64;
export const MAX_STAFF_NOTE_CHARS = 2000;
export const MAX_HANDOFF_LABEL_CHARS = 128;
export const MAX_CONNECTING_CHARS = 2000;

export const ACTION_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SINGLE_LINE_CTRL_RE = /[\x00-\x1f\x7f]/;
const MULTILINE_CTRL_RE = /[\x00-\x08\x0b-\x1f\x7f]/;

export function sanitizeHeaderContextValue(value: string): string {
  return value.replace(/[\r\n\0]/g, "").trim();
}

export type RawToolHints = {
  action?: unknown;
  staffNote?: unknown;
  handoffLabel?: unknown;
  handoff?: unknown;
  connecting?: unknown;
  clearPlace?: unknown;
};

// Validates optional service hints returned by a tool (from MCP _meta or OpenAPI headers).
// Invalid values are dropped and logged instead of failing the tool call or poisoning downstream state.
export function parseToolHints(
  raw: RawToolHints,
  options: { allowStringBoolean: boolean; source: string; logger: ToolLogger },
): Omit<ToolResult, "text"> {
  const { allowStringBoolean, source, logger } = options;
  const hints: Omit<ToolResult, "text"> = {};

  if (raw.action !== undefined && raw.action !== null) {
    if (typeof raw.action === "string") {
      const trimmed = raw.action.trim();
      if (trimmed.length > 0 && trimmed.length <= MAX_ACTION_CHARS && ACTION_NAME_RE.test(trimmed)) {
        hints.action = trimmed;
      } else {
        logger.warn(`${source}: dropped invalid action hint`);
      }
    } else {
      logger.warn(`${source}: dropped non-string action hint`);
    }
  }

  if (raw.staffNote !== undefined && raw.staffNote !== null) {
    if (typeof raw.staffNote === "string") {
      const trimmed = raw.staffNote.replace(/\r\n/g, "\n").trim();
      if (trimmed.length > 0 && trimmed.length <= MAX_STAFF_NOTE_CHARS && !MULTILINE_CTRL_RE.test(trimmed)) {
        hints.staffNote = trimmed;
      } else {
        logger.warn(`${source}: dropped invalid staffNote hint`);
      }
    } else {
      logger.warn(`${source}: dropped non-string staffNote hint`);
    }
  }

  if (raw.handoffLabel !== undefined && raw.handoffLabel !== null) {
    if (typeof raw.handoffLabel === "string") {
      const trimmed = raw.handoffLabel.trim();
      if (trimmed.length > 0 && trimmed.length <= MAX_HANDOFF_LABEL_CHARS && !SINGLE_LINE_CTRL_RE.test(trimmed)) {
        hints.handoffLabel = trimmed;
      } else {
        logger.warn(`${source}: dropped invalid handoffLabel hint`);
      }
    } else {
      logger.warn(`${source}: dropped non-string handoffLabel hint`);
    }
  }

  for (const key of ["handoff", "clearPlace"] as const) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "boolean") {
      if (value) hints[key] = true;
    } else if (allowStringBoolean && typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      if (normalized === "true") hints[key] = true;
      else if (normalized !== "false") logger.warn(`${source}: dropped invalid ${key} hint`);
    } else {
      logger.warn(`${source}: dropped invalid ${key} hint`);
    }
  }

  if (raw.connecting !== undefined && raw.connecting !== null) {
    if (typeof raw.connecting === "string") {
      const trimmed = raw.connecting.replace(/\r\n/g, "\n").trim();
      if (trimmed.length > 0 && trimmed.length <= MAX_CONNECTING_CHARS && !MULTILINE_CTRL_RE.test(trimmed)) {
        hints.connecting = trimmed;
      } else {
        logger.warn(`${source}: dropped invalid connecting hint`);
      }
    } else {
      logger.warn(`${source}: dropped non-string connecting hint`);
    }
  }

  return hints;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_COMPILED_VALIDATORS = 500;

type AjvInstance = {
  compile(schema: Record<string, unknown>): ValidateFunction;
  errorsText(errors?: ValidateFunction["errors"]): string;
};
type AjvCtor = new (opts?: Record<string, unknown>) => AjvInstance;

const Ajv7Ctor = ((AjvModule as unknown as { default?: AjvCtor }).default ?? AjvModule) as unknown as AjvCtor;
const Ajv2020Ctor = ((Ajv2020Module as unknown as { default?: AjvCtor }).default ?? Ajv2020Module) as unknown as AjvCtor;

const createAjv7 = () => new Ajv7Ctor({ allErrors: true, strict: false, validateFormats: false });
const createAjv2020 = () => new Ajv2020Ctor({ allErrors: true, strict: false, validateFormats: false });

let ajvDraft7 = createAjv7();
let ajvDraft2020 = createAjv2020();
let compiledValidators = new Map<string, { ajv: AjvInstance; validate: ValidateFunction }>();

export function truncateErrorMessage(message: string, maxChars = MAX_ERROR_CHARS): string {
  const compact = message.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function truncateError(err: unknown, maxChars = MAX_ERROR_CHARS): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const truncated = truncateErrorMessage(raw, maxChars);
  if (err instanceof Error && err.message === truncated) return err;
  const out = new Error(truncated);
  // the HTTP status of a transport error (StreamableHTTPError's numeric code) is kept for the caller's log
  const code = err instanceof Error ? (err as { code?: unknown }).code : undefined;
  if (typeof code === "number") Object.assign(out, { code });
  return out;
}

function getValidator(schema: Record<string, unknown>): { ajv: AjvInstance; validate: ValidateFunction } {
  const rawSchemaUri = typeof schema.$schema === "string" ? schema.$schema : "";
  const use2020 = rawSchemaUri.includes("2020-12");

  const cleaned: Record<string, unknown> = { ...schema };
  delete cleaned.$id;
  if (rawSchemaUri && !use2020 && !rawSchemaUri.includes("draft-07")) {
    delete cleaned.$schema;
  }

  const cacheKey = `${use2020 ? "2020:" : "7:"}${JSON.stringify(cleaned)}`;
  const cached = compiledValidators.get(cacheKey);
  if (cached) return cached;

  // Ajv retains compiled schemas in its instance scope; drop and recreate both instances once the cache cap is hit.
  if (compiledValidators.size >= MAX_COMPILED_VALIDATORS) {
    ajvDraft7 = createAjv7();
    ajvDraft2020 = createAjv2020();
    compiledValidators = new Map();
  }

  let ajv = use2020 ? ajvDraft2020 : ajvDraft7;
  let validate: ValidateFunction;
  try {
    validate = ajv.compile(cleaned);
  } catch {
    const fallback = { ...cleaned };
    delete fallback.$schema;
    ajv = ajvDraft7;
    validate = ajv.compile(fallback);
  }

  const entry = { ajv, validate };
  compiledValidators.set(cacheKey, entry);
  return entry;
}

export function validateToolArgs(schema: Record<string, unknown>, args: unknown, toolName: string): void {
  const { ajv, validate } = getValidator(schema);
  if (!validate(args)) {
    const reason = ajv.errorsText(validate.errors);
    throw new Error(truncateErrorMessage(`Invalid arguments for tool "${toolName}": ${reason}`));
  }
}

export function isLoopbackHost(hostname: string): boolean {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (bare === "localhost" || bare === "::1") return true;
  const parts = bare.split(".");
  if (parts.length !== 4 || parts[0] !== "127") return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

export function validateOriginUrl(rawUrl: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`${label} must be a valid URL`);
  }
  if (url.username || url.password) {
    throw new Error(`${label} must not contain embedded credentials`);
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return url;
  throw new Error(`${label} must use https (http is allowed only for loopback addresses)`);
}

export function assertSameOrigin(target: URL, allowedOrigin: string, label: string): void {
  if (target.username || target.password) {
    throw new Error(`${label} must not contain embedded credentials`);
  }
  if (target.protocol !== "https:" && !(target.protocol === "http:" && isLoopbackHost(target.hostname))) {
    throw new Error(`${label} protocol "${target.protocol}" is not allowed`);
  }
  if (target.origin !== allowedOrigin) {
    throw new Error(`${label} origin "${target.origin}" does not match configured origin "${allowedOrigin}"`);
  }
}

export function validateSecret(secret: string, label: string): string {
  if (typeof secret !== "string" || secret.trim().length === 0) {
    throw new Error(`${label} requires a non-empty secret`);
  }
  return secret;
}

export function validatePositiveInt(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number`);
  }
  return Math.floor(value);
}

function withBoundedBody(response: Response, maxResponseBytes: number): Response {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxResponseBytes) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Response size ${declared} exceeds maxResponseBytes (${maxResponseBytes})`);
    }
  }
  if (!response.body) return response;

  let received = 0;
  const bounded = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > maxResponseBytes) {
          controller.error(new Error(`Response exceeded maxResponseBytes (${maxResponseBytes})`));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );

  return new Response(bounded, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export type SafeFetchOptions = {
  allowedOrigin: string;
  secret: string;
  timeoutMs: number;
  maxResponseBytes: number;
  maxRedirects: number;
  fetchImpl?: typeof fetch;
};

// Fetch wrapper pinned to a single configured origin, injecting Bearer auth,
// enforcing per-request timeouts, blocking cross-origin redirects, and capping response bytes.
export function createSafeFetch(options: SafeFetchOptions): (input: string | URL, init?: RequestInit) => Promise<Response> {
  const { allowedOrigin, secret, timeoutMs, maxResponseBytes, maxRedirects } = options;
  const baseFetch = options.fetchImpl ?? globalThis.fetch;

  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    let currentUrl: URL;
    try {
      currentUrl = input instanceof URL ? new URL(input.href) : new URL(input);
    } catch {
      throw new Error(`Invalid request URL: ${String(input)}`);
    }
    assertSameOrigin(currentUrl, allowedOrigin, "Request URL");

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;

    let method = (init?.method ?? "GET").toUpperCase();
    let body = init?.body;
    const baseHeaders = new Headers(init?.headers);
    baseHeaders.set("Authorization", `Bearer ${secret}`);

    let redirects = 0;
    for (;;) {
      const response = await baseFetch(currentUrl, {
        ...init,
        method,
        body,
        headers: new Headers(baseHeaders),
        redirect: "manual",
        signal,
      });

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        if (!location) return withBoundedBody(response, maxResponseBytes);

        await response.body?.cancel().catch(() => {});
        redirects += 1;
        if (redirects > maxRedirects) {
          throw new Error(`Too many redirects (exceeded ${maxRedirects})`);
        }

        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new Error(`Invalid redirect target: ${location}`);
        }
        assertSameOrigin(nextUrl, allowedOrigin, "Redirect target");

        if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
          baseHeaders.delete("content-type");
          baseHeaders.delete("content-length");
        }
        currentUrl = nextUrl;
        continue;
      }

      return withBoundedBody(response, maxResponseBytes);
    }
  };
}
