// A Telegram Bot API client for one bot and its support supergroup (forum topics).
// The token and the group id are passed in; nothing here reads the application's configuration.

const MAX_TEXT = 4096; // Telegram's limit per message
const MAX_TIMEOUT_MS = 2_147_483_647;
export const DEFAULT_TELEGRAM_TIMEOUT_MS = 10_000;

export type TelegramBotOptions = {
  token: string;
  // the support supergroup (needed for the forum-topic methods only)
  chatId?: string | number;
  timeoutMs?: number;
};

export type SendPartsOptions = {
  skipParts?: number;
  signal?: AbortSignal;
  onPartSent?: (sentParts: number) => Promise<void> | void;
};

export class TelegramApiError extends Error {
  readonly method: string;
  readonly httpStatus: number;
  readonly errorCode: number;
  readonly description?: string;
  readonly retryAfter?: number;
  // Telegram rejected the request with a 4xx error, so this call posted nothing (HandoffChannel delivery contract).
  // A 5xx answer, possibly from a gateway, leaves the outcome unknown.
  readonly notDelivered: boolean;

  constructor(method: string, httpStatus: number, errorCode: number, description?: string, retryAfter?: number) {
    super(`Telegram ${method} failed: ${description ?? errorCode}`);
    this.name = "TelegramApiError";
    this.method = method;
    this.httpStatus = httpStatus;
    this.errorCode = errorCode;
    this.notDelivered = httpStatus >= 400 && httpStatus < 500 && errorCode < 500;
    if (description !== undefined) this.description = description;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

// Permanent customer-delivery Telegram Bot API errors (403 bot blocked / user deactivated or 400 bad request
// such as chat not found) cannot succeed on retry; 401/404 (bot token or endpoint misconfiguration), 408, 429,
// 5xx, and network/timeout errors are retryable.
export function isPermanentTelegramError(err: unknown): boolean {
  const code = err instanceof TelegramApiError
    ? err.errorCode
    : typeof (err as { errorCode?: unknown })?.errorCode === "number"
      ? (err as { errorCode: number }).errorCode
      : typeof (err as { httpStatus?: unknown })?.httpStatus === "number"
        ? (err as { httpStatus: number }).httpStatus
        : undefined;
  return code === 400 || code === 403;
}

function resolveStartPart(skipParts: number | undefined, total: number): number {
  if (skipParts === undefined) return 0;
  if (!Number.isInteger(skipParts) || skipParts < 0) {
    throw new RangeError("Telegram skipParts must be a non-negative integer");
  }
  return Math.min(skipParts, total);
}

export function createTelegramBot({ token, chatId, timeoutMs = DEFAULT_TELEGRAM_TIMEOUT_MS }: TelegramBotOptions) {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`Telegram bot timeoutMs must be a positive integer <= ${MAX_TIMEOUT_MS}`);
  }

  const groupId = () => {
    if (chatId === undefined) throw new Error("createTelegramBot: chatId (the support group) is required for forum topics");
    return chatId;
  };

  // Calls a Bot API method with a per-request timeout; throws on any error reported by Telegram.
  async function call<T>(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
      signal: requestSignal,
    });
    let body: { ok?: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } } | undefined;
    try {
      body = (await res.json()) as typeof body;
    } catch {
      if (!res.ok) throw new TelegramApiError(method, res.status, res.status);
      throw new Error(`Telegram ${method} returned invalid JSON (HTTP ${res.status})`);
    }
    if (!body?.ok) {
      const errorCode = typeof body?.error_code === "number" ? body.error_code : res.status;
      throw new TelegramApiError(method, res.status, errorCode, body?.description, body?.parameters?.retry_after);
    }
    return body.result as T;
  }

  return {
    ...(chatId === undefined ? {} : { supportChatId: String(chatId) }),
    call,
    async createTopic(name: string) {
      const topic = await call<{ message_thread_id: number }>("createForumTopic", { chat_id: groupId(), name: name.slice(0, 128) });
      return topic.message_thread_id;
    },
    async editTopic(threadId: number, name: string) {
      await call("editForumTopic", { chat_id: groupId(), message_thread_id: threadId, name: name.slice(0, 128) });
    },
    // Sends text to a topic, split into several messages if it is too long.
    async sendToTopic(threadId: number, text: string, options?: SendPartsOptions) {
      const parts = split(text);
      const start = resolveStartPart(options?.skipParts, parts.length);
      for (let i = start; i < parts.length; i++) {
        await call("sendMessage", { chat_id: groupId(), message_thread_id: threadId, text: parts[i] }, options?.signal);
        await options?.onPartSent?.(i + 1);
      }
    },
    // Sends text to a private Telegram chat, split into several messages if it is too long.
    async sendToChat(privateChatId: number | string, text: string, options?: SendPartsOptions) {
      const parts = split(text);
      const start = resolveStartPart(options?.skipParts, parts.length);
      for (let i = start; i < parts.length; i++) {
        await call("sendMessage", { chat_id: privateChatId, text: parts[i] }, options?.signal);
        await options?.onPartSent?.(i + 1);
      }
    },
    // Sends a map point to a topic. Telegram takes an accuracy of up to 1500 m; a rougher one is left out.
    async sendLocationToTopic(threadId: number, latitude: number, longitude: number, accuracy?: number) {
      await call("sendLocation", {
        chat_id: groupId(),
        message_thread_id: threadId,
        latitude,
        longitude,
        ...(accuracy !== undefined && accuracy <= 1500 ? { horizontal_accuracy: accuracy } : {}),
      });
    },
  };
}

export type TelegramBot = ReturnType<typeof createTelegramBot>;

function split(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > MAX_TEXT) {
    const cut = rest.lastIndexOf("\n", MAX_TEXT);
    let at = cut > 0 ? cut : MAX_TEXT;
    if (at > 1) {
      const prev = rest.charCodeAt(at - 1);
      const next = rest.charCodeAt(at);
      if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        at--;
      }
    }
    parts.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^\n/, "");
  }
  if (rest.length > 0) parts.push(rest);
  return parts.filter(part => part.trim().length > 0);
}
