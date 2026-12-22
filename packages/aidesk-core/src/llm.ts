import type { ChatMessage, JsonReply, JsonRequest, LlmClient, ModelRequest, StreamEvent, ToolCall, ToolSpec } from "./types.js";

const STREAM_TIMEOUT_MS = 25_000;

export type OpenAiClientOptions = {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
  extraBody?: Record<string, unknown>;
  onHttpError?: (status: number) => void;
};

type ToolCallFragment = {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
};

function toOpenAiTool(tool: ToolSpec) {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}

// Assistant tool calls and tool results in OpenAI's format; any other message is sent as it is.
function toOpenAiMessage(message: ChatMessage) {
  if (message.role === "tool") {
    return { role: "tool", tool_call_id: message.tool_call_id, content: message.content };
  }
  if (message.role === "assistant" && message.tool_calls?.length) {
    return {
      role: "assistant",
      content: message.content || null,
      tool_calls: message.tool_calls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.args },
      })),
    };
  }
  return message;
}

export function createOpenAiClient(options: OpenAiClientOptions): LlmClient {
  const endpoint = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${options.apiKey}`,
  };

  return {
    model: options.model,

    async stream(request: ModelRequest, signal: AbortSignal): Promise<AsyncGenerator<StreamEvent>> {
      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: options.model,
          messages: [{ role: "system", content: request.system }, ...request.messages.map(toOpenAiMessage)],
          stream: true,
          stream_options: { include_usage: true },
          temperature: 0,
          max_tokens: options.maxTokens,
          ...(request.tools?.length ? { tools: request.tools.map(toOpenAiTool) } : {}),
          ...(request.forceTool ? { tool_choice: { type: "function", function: { name: request.forceTool } } } : {}),
          ...options.extraBody,
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(STREAM_TIMEOUT_MS)]),
      });
      if (!res.ok) options.onHttpError?.(res.status);
      if (!res.ok || !res.body) throw Object.assign(new Error(`LLM returned HTTP ${res.status}`), { status: res.status });
      const events = streamEvents(res.body, request.handoffTool, request.requireComplete);
      const first = await events.next();
      if (first.done) throw new Error("LLM returned nothing");
      let firstPending = true;
      let closed = false;
      const close = async (): Promise<IteratorResult<StreamEvent, undefined>> => {
        firstPending = false;
        if (!closed) {
          closed = true;
          await events.return(undefined);
        }
        return { value: undefined, done: true };
      };
      const generator: AsyncGenerator<StreamEvent> = {
        async next() {
          if (closed) return { value: undefined, done: true };
          if (firstPending) {
            firstPending = false;
            return { value: first.value, done: false };
          }
          const next = await events.next();
          if (next.done) closed = true;
          return next;
        },
        return: close,
        async throw(err) {
          await close();
          throw err;
        },
        [Symbol.asyncIterator]() {
          return this;
        },
        async [Symbol.asyncDispose]() {
          await close();
        },
      };
      return generator;
    },

    async json(request: JsonRequest, signal: AbortSignal): Promise<JsonReply> {
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: options.model,
          temperature: 0,
          response_format: { type: "json_object" },
          ...options.extraBody,
          max_tokens: request.maxTokens,
          messages: [
            { role: "system", content: request.system },
            { role: "user", content: request.user },
          ],
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(request.timeoutMs)]),
      });
      if (!response.ok) {
        options.onHttpError?.(response.status);
        throw Object.assign(new Error(`LLM JSON request returned HTTP ${response.status}`), { status: response.status });
      }
      const result = await response.json();
      return {
        content: result.choices?.[0]?.message?.content ?? "",
        promptTokens: result.usage?.prompt_tokens ?? 0,
        completionTokens: result.usage?.completion_tokens ?? 0,
      };
    },
  };
}

// Turns OpenAI-compatible SSE chunks into text, handoff, tool batches and usage events.
async function* streamEvents(body: ReadableStream<Uint8Array>, handoffTool?: string, requireComplete = false): AsyncGenerator<StreamEvent> {
  const decoder = new TextDecoder();
  let buf = "";
  let finished = false;
  let hasText = false;
  let hasOutput = false;
  let usage: StreamEvent | undefined;
  let handoff = false;
  const calls = new Map<number | undefined, ToolCall>();
  // Some OpenAI-compatible servers finish a tool call with "stop" or no finish reason at all,
  // so the assembled calls are emitted at any finish reason and at [DONE].
  function* flushCalls(): Generator<StreamEvent> {
    const complete = [...calls.values()];
    calls.clear();
    if (handoffTool && !handoff && complete.some(call => call.name === handoffTool)) {
      handoff = true;
      yield { type: "handoff" };
    }
    const batch = complete.filter((call) => call.name !== handoffTool);
    if (batch.length > 0) yield { type: "tools", calls: batch };
  }
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") {
        if (!finished && calls.size === 0) throw new Error("LLM omitted the finish reason");
        yield* flushCalls();
        // usage alone is no reply: the stream then ends empty, which callers treat as a failed request
        if (usage && hasOutput) yield usage;
        return;
      }
      const json = JSON.parse(data);
      if (json.error) throw new Error("LLM stream failed");
      const choice = json.choices?.[0];
      if (choice?.finish_reason) {
        if (!["stop", "tool_calls", "length"].includes(choice.finish_reason)) throw new Error("LLM reply was incomplete");
        finished = true;
      }
      const delta = choice?.delta;
      if (delta?.content) {
        hasOutput = true;
        if (delta.content.trim()) hasText = true;
        yield { type: "text", text: delta.content };
      }
      const fragments = (delta?.tool_calls ?? []) as ToolCallFragment[];
      for (const fragment of fragments) {
        const call = calls.get(fragment.index) ?? { name: "", args: "" };
        if (fragment.id && !call.id) call.id = fragment.id;
        call.name += fragment.function?.name ?? "";
        call.args += fragment.function?.arguments ?? "";
        calls.set(fragment.index, call);
        hasOutput = true;
      }
      // A reply cut at max_tokens is kept as far as it goes; a cut tool call or an empty reply is not usable.
      if (choice?.finish_reason === "length" && (requireComplete || !hasText || calls.size > 0)) throw new Error("LLM reply was incomplete");
      if (choice?.finish_reason) yield* flushCalls();
      // Some servers repeat the running total in every chunk: only the last one counts.
      if (json.usage) usage = { type: "usage", prompt: json.usage.prompt_tokens, completion: json.usage.completion_tokens };
    }
  }
  throw new Error("LLM stream ended unexpectedly");
}
