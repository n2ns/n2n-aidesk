import assert from "node:assert/strict";
import { test } from "node:test";
import { createOpenAiClient } from "../dist/index.js";
import { translateReply } from "../dist/helpers/index.js";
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

test("stream() asks for usage, reports the last total once, and extraBody can override it", async (t) => {
  let body: any;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return new Response(sse([
      { choices: [{ delta: { content: "Done" } }], usage: { prompt_tokens: 9, completion_tokens: 1 } },
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: null },
      { choices: [], usage: { prompt_tokens: 9, completion_tokens: 4 } },
    ]));
  });
  const request = { system: "", messages: [{ role: "user" as const, content: "hi" }] };
  const events = await Array.fromAsync(await client().stream(request, new AbortController().signal));
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.deepEqual(events, [{ type: "text", text: "Done" }, { type: "usage", prompt: 9, completion: 4 }]);
  const custom = createOpenAiClient({ baseUrl: "https://example.invalid", apiKey: "k", model: "m", maxTokens: 10, extraBody: { stream_options: null } });
  await Array.fromAsync(await custom.stream(request, new AbortController().signal));
  assert.equal(body.stream_options, null);
});

test("stream() keeps a reply cut at max_tokens, but not a cut tool call or an empty reply", async (t) => {
  let deltas: object[] = [];
  t.mock.method(globalThis, "fetch", async () => new Response(sse([
    ...deltas.map((delta) => ({ choices: [{ delta }] })), { choices: [{ delta: {}, finish_reason: "length" }] },
  ])));
  const run = async () => Array.fromAsync(await client().stream({ system: "", messages: [{ role: "user", content: "hi" }] }, new AbortController().signal));
  deltas = [{ content: "A long answer" }];
  assert.deepEqual(await run(), [{ type: "text", text: "A long answer" }]);
  deltas = [];
  await assert.rejects(run(), /incomplete/);
  deltas = [{ content: "Let me check" }, { tool_calls: [{ index: 0, id: "a", function: { name: "f", arguments: "{" } }] }];
  await assert.rejects(run(), /incomplete/);
});

test("a translation cut at max_tokens is an error, so it never replaces a complete reply", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(sse([
    { choices: [{ delta: { content: "请在终端" } }] }, { choices: [{ delta: {}, finish_reason: "length" }] },
  ])));
  await assert.rejects(translateReply(client(), "Run this in a terminal.", "zh", new AbortController().signal), /incomplete/);
});

test("stream() rejects a reply with nothing but usage", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(sse([
    { choices: [{ delta: {}, finish_reason: "stop" }] }, { choices: [], usage: { prompt_tokens: 9, completion_tokens: 0 } },
  ])));
  await assert.rejects(client().stream({ system: "", messages: [{ role: "user", content: "hi" }] }, new AbortController().signal), /returned nothing/);
});
