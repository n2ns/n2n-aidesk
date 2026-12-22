import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import Fastify from "fastify";
import { createChat } from "@n2ns/aidesk-core";
import { chatContext } from "@n2ns/aidesk-core/internal";
import type { LlmClient, StreamEvent, TurnPlugin } from "@n2ns/aidesk-core/types";
import { webChannel } from "../dist/index.js";
import { tempDatabase } from "./temp-db.ts";

const SETTINGS = { ipDaily: 100, sessionDaily: 100, messageMinute: 100, handoffMinute: 100, idleMinutes: 30 };

// what the fake model does for the next turn
let script: "reply" | "handoff" | "fail" = "reply";

function turnPlugin(): TurnPlugin {
  return {
    locales: ["en"],
    settings: async () => SETTINGS,
    languageOf: (_text, siteLocale) => siteLocale,
    askedForPlace: () => false,
    formatStored: (content) => content,
    text: { connecting: { en: "Connecting." }, askContact: { en: "Phone?" }, withoutHandoffAnnouncement: (t) => t },
    rateLimit: { prefix: `na-${randomUUID()}:`, timezoneOffsetMs: 0 },
    limitNotice: () => ({ code: "chat_rate_limit", message: "Slow down" }),
    contact: {},
    beforeModel: async () => ({ state: null }),
    keepsPendingAction: () => false,
    modelRequest: async () => ({ system: "test" }),
    selectCalls: (_state, calls) => calls,
    finalize: async (_turn, _state, draft) => {
      if (script === "fail") throw new Error("finalize failed");
      return { text: draft.text, status: "complete", handoff: draft.handoff };
    },
    failureNote: () => "failed",
  };
}

const llm: LlmClient = {
  model: "fake",
  async stream() {
    const mode = script;
    return (async function* (): AsyncGenerator<StreamEvent> {
      yield { type: "text", text: mode === "handoff" ? "Let me get a colleague." : "AI answer" };
      if (mode === "handoff") yield { type: "handoff" };
    })();
  },
  async json() { return { content: "{}", promptTokens: 0, completionTokens: 0 }; },
};

test("a chat without an agent channel never asks for contact or leaves a pending handoff", async (t) => {
  const database = tempDatabase();
  const warnings: string[] = [];
  const errors: unknown[] = [];
  const chat = createChat({
    databasePath: database.path, llm, turn: turnPlugin(), customers: [webChannel()],
    logger: { error: (e) => { errors.push(e); }, warn: (m) => { warnings.push(m); } },
  });
  const app = Fastify();
  try {
    await app.register(chat.fastify);
    await app.ready();
    const send = (sessionId: string, content: string) => app.inject({
      method: "POST", url: "/chat", payload: { sessionId, locale: "en", messages: [{ role: "user", content }] },
    });
    const pending = async (sessionId: string) =>
      ({ ...chatContext(chat).db.get("SELECT mode, pending_handoff FROM chat_sessions WHERE id = ?", sessionId) });

    await t.test("POST /chat/handoff answers 409 chat_handoff_unavailable and the next message gets an AI reply", async () => {
      script = "reply";
      const sessionId = randomUUID();
      assert.equal((await send(sessionId, "hello")).statusCode, 200);
      const handoff = await app.inject({ method: "POST", url: "/chat/handoff", payload: { sessionId, locale: "en" } });
      assert.equal(handoff.statusCode, 409);
      assert.equal(handoff.json().code, "chat_handoff_unavailable");
      assert.equal(typeof handoff.json().error, "string");
      assert.deepEqual(await pending(sessionId), { mode: "ai", pending_handoff: null });
      const next = await send(sessionId, "still there?");
      assert.equal(next.statusCode, 200);
      assert.equal(next.body, "AI answer");
    });

    await t.test("a model handoff call is answered as a normal reply with one warning", async () => {
      script = "handoff";
      warnings.length = 0;
      const sessionId = randomUUID();
      const reply = await send(sessionId, "a person please");
      assert.equal(reply.statusCode, 200);
      assert.equal(reply.body, "Let me get a colleague.");
      assert.deepEqual(await pending(sessionId), { mode: "ai", pending_handoff: null });
      assert.equal(warnings.length, 1, JSON.stringify(warnings));
      script = "reply";
      assert.equal((await send(sessionId, "ok")).body, "AI answer");
    });

    await t.test("an AI failure answers 502 without a pending handoff, and the next turn works", async () => {
      script = "fail";
      const sessionId = randomUUID();
      const reply = await send(sessionId, "break");
      assert.equal(reply.statusCode, 502);
      assert.deepEqual(reply.json(), { error: "The assistant is unavailable" });
      assert.deepEqual(await pending(sessionId), { mode: "ai", pending_handoff: null });
      script = "reply";
      assert.equal((await send(sessionId, "again")).body, "AI answer");
    });
  } finally {
    await app.close();
    await chat.stop();
    database.remove();
  }
});

test("the presence sweep of a chat without an agent channel logs no error", async (t) => {
  const database = tempDatabase();
  const errors: unknown[] = [];
  const chat = createChat({
    databasePath: database.path, llm, turn: turnPlugin(), customers: [webChannel()],
    logger: { error: (e) => { errors.push(e); }, warn: () => {} },
  });
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    await chat.start();
    t.mock.timers.tick(60_000);
    for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(errors, []);
  } finally {
    await chat.stop();
    t.mock.timers.reset();
    database.remove();
  }
});
