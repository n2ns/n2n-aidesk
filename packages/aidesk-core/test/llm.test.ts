import assert from "node:assert/strict";
import { test } from "node:test";
import { createOpenAiClient } from "../dist/index.js";
import type { ChatMessage } from "../dist/types.js";

const client = () => createOpenAiClient({ baseUrl: "https://example.invalid", apiKey: "test", model: "test", maxTokens: 10 });
const sse = (chunks: object[]) => [...chunks.map((c) => "data: " + JSON.stringify(c)), "data: [DONE]", ""].join("\n");

test("stream() sends assistant tool calls and tool results in OpenAI's format and plain messages unchanged", async (t) => {
  let body: any;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return new Response(sse([{ choices: [{ delta: { content: "Done" }, finish_reason: "stop" }] }]));
  });
  const messages: ChatMessage[] = [
    { role: "user", content: "Where is order 7?" },
    { role: "assistant", content: "", tool_calls: [{ id: "call_1", name: "order_status", args: "{\"id\":7}" }] },
    { role: "tool", tool_call_id: "call_1", content: "shipped" },
    { role: "assistant", content: "It has shipped." },
  ];
  const stream = await client().stream({ system: "sys", messages }, new AbortController().signal);
  assert.deepEqual(await Array.fromAsync(stream), [{ type: "text", text: "Done" }]);
  assert.deepEqual(body.messages, [
    { role: "system", content: "sys" },
    { role: "user", content: "Where is order 7?" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "order_status", arguments: "{\"id\":7}" } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "shipped" },
    { role: "assistant", content: "It has shipped." },
  ]);
});

test("stream() keeps the id of each tool call the model makes", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(sse([
    { choices: [{ delta: { tool_calls: [
      { index: 0, id: "call_a", function: { name: "order_status", arguments: "{\"id\":" } },
      { index: 1, id: "call_b", function: { name: "faq", arguments: "{}" } },
    ] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "7}" } }] }, finish_reason: "tool_calls" }] },
  ])));
  const stream = await client().stream({ system: "", messages: [{ role: "user", content: "hi" }] }, new AbortController().signal);
  assert.deepEqual(await Array.fromAsync(stream), [{
    type: "tools",
    calls: [{ id: "call_a", name: "order_status", args: "{\"id\":7}" }, { id: "call_b", name: "faq", args: "{}" }],
  }]);
});
