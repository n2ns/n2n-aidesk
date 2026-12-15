// A Telegram Bot API client for one bot and its support supergroup (forum topics).
// The token and the group id are passed in; nothing here reads the application's configuration.

const MAX_TEXT = 4096; // Telegram's limit per message
const MAX_TIMEOUT_MS = 2_147_483_647;
export const DEFAULT_TELEGRAM_TIMEOUT_MS = 10_000;

export type TelegramBotOptions = {
  token: string;
  chatId: string | number;
  timeoutMs?: number;
};

export type SendPartsOptions = {
  skipParts?: number;
  onPartSent?: (sentParts: number) => Promise<void> | void;
};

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

  // Calls a Bot API method with a per-request timeout; throws on any error reported by Telegram.
  async function call<T>(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
      signal: requestSignal,
    });
    const body = (await res.json()) as { ok: boolean; result?: T; description?: string };
    if (!body.ok) throw new Error(`Telegram ${method} failed: ${body.description ?? res.status}`);
    return body.result as T;
  }

  return {
    call,
    async createTopic(name: string) {
      const topic = await call<{ message_thread_id: number }>("createForumTopic", { chat_id: chatId, name: name.slice(0, 128) });
      return topic.message_thread_id;
    },
    async editTopic(threadId: number, name: string) {
      await call("editForumTopic", { chat_id: chatId, message_thread_id: threadId, name: name.slice(0, 128) });
    },
    // Sends text to a topic, split into several messages if it is too long.
    async sendToTopic(threadId: number, text: string, options?: SendPartsOptions) {
      const parts = split(text);
      const start = resolveStartPart(options?.skipParts, parts.length);
      for (let i = start; i < parts.length; i++) {
        await call("sendMessage", { chat_id: chatId, message_thread_id: threadId, text: parts[i] });
        await options?.onPartSent?.(i + 1);
      }
    },
    // Sends text to a private Telegram chat, split into several messages if it is too long.
    async sendToChat(privateChatId: number | string, text: string, options?: SendPartsOptions) {
      const parts = split(text);
      const start = resolveStartPart(options?.skipParts, parts.length);
      for (let i = start; i < parts.length; i++) {
        await call("sendMessage", { chat_id: privateChatId, text: parts[i] });
        await options?.onPartSent?.(i + 1);
      }
    },
    // Sends a map point to a topic. Telegram takes an accuracy of up to 1500 m; a rougher one is left out.
    async sendLocationToTopic(threadId: number, latitude: number, longitude: number, accuracy?: number) {
      await call("sendLocation", {
        chat_id: chatId,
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
  return parts;
}
