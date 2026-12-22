import assert from "node:assert/strict";
import { test } from "node:test";
import {
  announcesHandoff,
  createBasicTurnPlugin,
  createCooldownAlert,
  createDefaultHandoffPlugin,
  createScriptLanguageDetector,
  formatStoredLocation,
  inLanguage,
  mapLink,
  stripHandoffAnnouncement,
  stripStoredLocation,
  TRANSFER_TO_HUMAN_TOOL,
  translateReply,
} from "../dist/helpers/index.js";
import type { AgentChannel, ChatEvent, ChatRedis, ChatStore, LlmClient, ModelRequest, StreamEvent, ToolProvider, TurnInput } from "../dist/types.js";
import { ctx, runAiTurn, useFixture } from "./runtime-fixture.ts";

test("TRANSFER_TO_HUMAN_TOOL defines a parameterless function tool", () => {
  assert.equal(TRANSFER_TO_HUMAN_TOOL.name, "transfer_to_human");
  assert.deepEqual(TRANSFER_TO_HUMAN_TOOL.parameters, {
    type: "object",
    properties: {},
    additionalProperties: false,
  });
});

test("mapLink, formatStoredLocation, and stripStoredLocation round-trip in en and zh", () => {
  const place = { latitude: 35.6762, longitude: 139.6503, accuracy: 24.6 };
  assert.equal(mapLink(place), "https://www.google.com/maps?q=35.6762,139.6503");

  const storedEn = formatStoredLocation("My location", place, "en");
  assert.equal(storedEn, "My location (within ~25 m)\nhttps://www.google.com/maps?q=35.6762,139.6503");
  assert.equal(stripStoredLocation(storedEn), "My location");

  const storedZh = formatStoredLocation("我的位置", place, "zh");
  assert.equal(storedZh, "我的位置（精度约 25 米）\nhttps://www.google.com/maps?q=35.6762,139.6503");
  assert.equal(stripStoredLocation(storedZh), "我的位置");

  const noAccuracy = formatStoredLocation("Here", { latitude: -33.8688, longitude: 151.2093 });
  assert.equal(noAccuracy, "Here\nhttps://www.google.com/maps?q=-33.8688,151.2093");
  assert.equal(stripStoredLocation(noAccuracy), "Here");
  assert.equal(formatStoredLocation("Plain text", undefined, "en"), "Plain text");
});

test("announcesHandoff distinguishes active transfers from offers and questions", () => {
  assert.equal(announcesHandoff("Connecting you to a colleague now.", "en"), true);
  assert.equal(announcesHandoff("I'm transferring you to support.", "en"), true);
  assert.equal(announcesHandoff("正在为您转接人工客服。", "zh"), true);
  assert.equal(announcesHandoff("我现在帮您转给同事处理。", "zh"), true);

  assert.equal(announcesHandoff("Would you like me to connect you to support?", "en"), false);
  assert.equal(announcesHandoff("If you need billing help, I can connect you to a human.", "en"), false);
  assert.equal(announcesHandoff("如果需要的话，我可以为您转接人工客服。", "zh"), false);
  assert.equal(announcesHandoff("需要我帮您转人工吗？", "zh"), false);

  // Review #2 counterexamples: questions, conditionals, and negations must never trigger handoff.
  assert.equal(announcesHandoff("Let me transfer you to a specialist. Is that okay?", "en"), false);
  assert.equal(announcesHandoff("I will connect you with our team once you confirm.", "en"), false);
  assert.equal(announcesHandoff("I am not transferring you to anyone.", "en"), false);
  assert.equal(announcesHandoff("I am connecting you with a colleague, if that is OK", "en"), false);
  assert.equal(announcesHandoff("您要我为您转接人工吗", "zh"), false);
});

test("announcesHandoff ignores non-human connections such as routers and networks", () => {
  assert.equal(announcesHandoff("路由器指示灯显示正在连接中。请重启路由器。", "zh"), false);
  assert.equal(announcesHandoff("电视盒子正在连接网络，请稍等一分钟。", "zh"), false);
  assert.equal(
    announcesHandoff("Our technician will be connecting you to the fiber network on Monday.", "en"),
    false,
  );
});

test("announcesHandoff keeps true transfers when unrelated negation or follow-up question appears", () => {
  assert.equal(announcesHandoff("No problem, I'm connecting you to a colleague now.", "en"), true);
  assert.equal(announcesHandoff("正在为您转接人工客服，请不要关闭窗口。", "zh"), true);
  assert.equal(announcesHandoff("I'm connecting you to a colleague now. Anything else?", "en"), true);

  // Negation modifying the transfer itself must still be false.
  assert.equal(announcesHandoff("I am not transferring you to a specialist.", "en"), false);
  assert.equal(announcesHandoff("我不会为您转接人工客服。", "zh"), false);

  // Review round 1 edge cases: zh/en negation symmetry, plural targets, and follow-up confirmation questions.
  assert.equal(announcesHandoff("我并没有正在为您转到人工客服。", "zh"), false);
  assert.equal(announcesHandoff("目前没有正在帮您转专员。", "zh"), false);
  assert.equal(announcesHandoff("I'm not currently connecting you to a specialist.", "en"), false);
  assert.equal(announcesHandoff("I'm not yet transferring you to a colleague.", "en"), false);
  assert.equal(announcesHandoff("I'm connecting you to one of our specialists.", "en"), true);
  assert.equal(announcesHandoff("Connecting you with one of our colleagues now.", "en"), true);
  assert.equal(announcesHandoff("I'm transferring you to our customer service representatives.", "en"), true);
  assert.equal(announcesHandoff("Let me transfer you to a specialist. Would you like that?", "en"), false);
  assert.equal(announcesHandoff("我先为您转接人工客服。请问可以吗？", "zh"), false);
  assert.equal(announcesHandoff("我先为您转接人工客服。可以吗。", "zh"), false);
});

test("stripHandoffAnnouncement removes transfer sentences while preserving lead text", () => {
  assert.equal(
    stripHandoffAnnouncement("Your refund needs manual review. Connecting you to a human agent now.", "en"),
    "Your refund needs manual review.",
  );
  assert.equal(
    stripHandoffAnnouncement("退款需要人工核实。正在为您转接人工客服。", "zh"),
    "退款需要人工核实。",
  );
  assert.equal(
    stripHandoffAnnouncement("Custom lead.\nSpecial transfer notice.", "en", ["Special transfer notice."]),
    "Custom lead.",
  );
  assert.equal(stripHandoffAnnouncement("Connecting you to a human agent now.", "en"), "");
});

test("stripHandoffAnnouncement handles both en and zh without locale and matches extras by whole sentence", () => {
  assert.equal(
    stripHandoffAnnouncement("退款需要人工核实。正在为您转接人工客服。"),
    "退款需要人工核实。",
  );
  assert.equal(
    stripHandoffAnnouncement("Refund requires review. Connecting you to a human agent now."),
    "Refund requires review.",
  );
  // Short sentence that is a substring of an extra announcement must not be stripped.
  assert.equal(
    stripHandoffAnnouncement("OK.\nSpecial transfer notice.", "en", ["OK, special transfer notice."]),
    "OK.\nSpecial transfer notice.",
  );
  // Whole-sentence match ignoring whitespace/punctuation strips the extra announcement.
  assert.equal(
    stripHandoffAnnouncement("Short lead.\nSpecial transfer notice", "en", ["Special transfer notice."]),
    "Short lead.",
  );
});

test("createScriptLanguageDetector detects configured scripts and falls back safely", () => {
  assert.throws(() => createScriptLanguageDetector([]));

  const detect = createScriptLanguageDetector(["en", "zh", "ja"]);
  assert.equal(detect("Hello there", "zh"), "en");
  assert.equal(detect("请问营业时间是几点？", "en"), "zh");
  assert.equal(detect("こんにちは、営業時間を確認したいです", "en"), "ja");
  assert.equal(detect("12345", "zh"), "zh");
  assert.equal(detect("12345", "fr"), "en");

  // Restricts detection strictly to configured locales (no hardcoded third locale).
  const enZhOnly = createScriptLanguageDetector(["en", "zh"]);
  assert.equal(enZhOnly("สวัสดี", "en"), "en");

  // Shared non-Latin scripts preserve fallbackLocale (e.g. ru/uk, ar/fa).
  const cyrillic = createScriptLanguageDetector(["ru", "uk"]);
  assert.equal(cyrillic("Привіт", "uk"), "uk");
  assert.equal(cyrillic("Привет", "ru"), "ru");
});

test("createScriptLanguageDetector preserves ja or zh on Han-only text when both are configured", () => {
  const detect = createScriptLanguageDetector(["en", "zh", "ja"]);
  assert.equal(detect("営業時間", "ja"), "ja");
  assert.equal(detect("营业时间", "zh"), "zh");
  assert.equal(detect("营业时间", "en"), "zh");
  assert.equal(detect("こんにちは、営業時間", "zh"), "ja");

  const regional = createScriptLanguageDetector(["en", "zh-CN", "ja-JP"]);
  assert.equal(regional("電話番号", "ja-JP"), "ja-JP");
  assert.equal(regional("电话号码", "zh-CN"), "zh-CN");
});

test("createScriptLanguageDetector reads English prose that cites a foreign name as English", () => {
  const detect = createScriptLanguageDetector(["en", "zh", "km"]);
  assert.equal(detect("Can I get internet at Morgan EnMaison (摩根天御)?", "en"), "en");
  assert.equal(detect("Can I get internet at Morgan EnMaison (摩根天御)?", "zh"), "en");
  assert.equal(detect("How much is the internet at 摩根天御?", "en"), "en");
  assert.equal(detect("摩根天御（Morgan EnMaison）能装吗？", "en"), "zh");
  assert.equal(detect("free google and facebook acceleration service 是什么意思？", "zh"), "zh");
  assert.equal(detect("ABA（可以用吗）", "en"), "zh");
  assert.equal(detect("请看 https://example.com/the-best-plan-in-town", "en"), "zh");
  assert.equal(detect("我的邮箱 is.in.the@example.com", "en"), "zh");
  assert.equal(detect("wifi is not working 怎么办？", "en"), "zh");
  assert.equal(detect("free google and facebook acceleration service 是什么意思？", "en"), "zh");
  assert.equal(createScriptLanguageDetector(["en", "zh", "ja"])("please send the 資料", "ja"), "ja");
  assert.equal(createScriptLanguageDetector(["zh", "km"])("Is it at 摩根天御?", "km"), "zh");
});

test("inLanguage verifies prose script while ignoring URLs, quotes, and embedded names", () => {
  assert.equal(inLanguage("We are open from 9am to 6pm. See https://example.com/zh", "en"), true);
  assert.equal(inLanguage("Our office near 东京塔 is open today.", "en"), true);
  assert.equal(inLanguage("我们每天上午 9 点营业。", "zh"), true);
  assert.equal(inLanguage("我们支持 API 接入，详情见 https://example.com。", "zh"), true);
  // Japanese with a Kanji-only sentence alongside Kana sentences.
  assert.equal(inLanguage("電話番号：03-1234-5678。こんにちは。", "ja"), true);
  // Stateful /g regex in customScripts must not corrupt subsequent matches.
  assert.equal(inLanguage("你好 123 世界", "zh", { zh: /\p{Script=Han}/gu }), true);

  assert.equal(inLanguage("我们在营业中。", "en"), false);
  assert.equal(inLanguage("您好！We are happy to help you today.", "zh"), false);
  assert.equal(inLanguage("Hello, how can I help?", "zh"), false);
});

test("translateReply streams translation through injected LlmClient and aggregates usage", async () => {
  let receivedSystem = "";
  let receivedUser = "";
  const llm: LlmClient = {
    model: "fake-translator",
    async stream(request) {
      receivedSystem = request.system;
      receivedUser = request.messages[0]?.content ?? "";
      return (async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "text", text: "您好，" };
        yield { type: "text", text: "我们营业时间是 9:00。" };
        yield { type: "usage", prompt: 20, completion: 12 };
      })();
    },
    async json() {
      throw new Error("unexpected json call");
    },
  };

  const result = await translateReply(llm, "Hello, we open at 9:00.", "zh", new AbortController().signal);
  assert.match(receivedSystem, /Simplified Chinese/);
  assert.equal(receivedUser, "Hello, we open at 9:00.");
  assert.equal(result.text, "您好，我们营业时间是 9:00。");
  assert.deepEqual(result.usage, { prompt: 20, completion: 12 });
});

test("createCooldownAlert deduplicates in-memory within cooldown and recovers after errors", async () => {
  let clock = 1_000_000;
  const sent: string[] = [];
  let shouldFail = false;
  const errors: unknown[] = [];

  const alert = createCooldownAlert({
    prefix: "test:alert:",
    cooldownSeconds: 60,
    now: () => clock,
    onError: (err) => errors.push(err),
    send: async (text) => {
      if (shouldFail) throw new Error("network down");
      sent.push(text);
    },
  });

  // First send succeeds; second within cooldown is suppressed.
  assert.equal(await alert("auth", "HTTP 401"), true);
  assert.equal(await alert("auth", "HTTP 401 again"), false);
  assert.deepEqual(sent, ["HTTP 401"]);

  // Distinct key is independent.
  assert.equal(await alert("quota", "HTTP 402"), true);
  assert.equal(sent.length, 2);

  // After cooldown expires, alert can fire again.
  clock += 61_000;
  shouldFail = true;
  assert.equal(await alert("auth", "HTTP 401 failed"), false);
  assert.equal(errors.length, 1);

  // Failed send must not suppress the next attempt.
  shouldFail = false;
  assert.equal(await alert("auth", "HTTP 401 retry"), true);
  assert.equal(sent.at(-1), "HTTP 401 retry");
});

test("createCooldownAlert coordinates via Redis when ready and falls back on Redis error", async () => {
  const store = new Map<string, string>();
  let failRedis = false;
  const redis: ChatRedis = {
    get isReady() {
      return !failRedis;
    },
    withCommandOptions() {
      return {
        async eval(script, { keys, arguments: args }) {
          const key = keys[0];
          if (script.includes("'NX'")) {
            if (store.has(key)) return 0;
            store.set(key, args[0]);
            return 1;
          }
          if (script.includes("'sent'")) {
            store.set(key, `sent:${args[0]}`);
            return 1;
          }
          if (script.includes("DEL")) {
            if (store.get(key) === args[0]) {
              store.delete(key);
              return 1;
            }
            return 0;
          }
          return 0;
        },
      };
    },
  };

  const sent: string[] = [];
  let failSend = true;
  const alert = createCooldownAlert({
    redis,
    prefix: "site:alert:",
    cooldownSeconds: 300,
    onError: () => {},
    send: async (text) => {
      if (failSend) throw new Error("send failed");
      sent.push(text);
    },
  });

  // Failed send releases the Redis NX lock so next attempt can run.
  assert.equal(await alert("llm", "err 1"), false);
  assert.equal(store.has("site:alert:llm"), false);

  failSend = false;
  assert.equal(await alert("llm", "err 2"), true);
  assert.equal(store.get("site:alert:llm"), "sent:300");
  assert.equal(await alert("llm", "err 3"), false);
  assert.deepEqual(sent, ["err 2"]);

  // When Redis goes offline, memory fallback still deduplicates new keys, and stays active if Redis recovers.
  failRedis = true;
  assert.equal(await alert("offline-key", "fallback 1"), true);
  assert.equal(await alert("offline-key", "fallback 2"), false);
  failRedis = false;
  assert.equal(await alert("offline-key", "after redis reconnect"), false);
  assert.deepEqual(sent, ["err 2", "fallback 1"]);

  // Release lock must not delete another owner's token if the original lock expired and was re-acquired.
  let releaseSecond!: () => void;
  const secondHold = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  let callCount = 0;
  const slowAlert = createCooldownAlert({
    redis,
    prefix: "site:race:",
    cooldownSeconds: 300,
    onError: () => {},
    send: async () => {
      callCount++;
      if (callCount === 1) {
        // Simulate lock expiry and re-acquisition by another worker before this send fails.
        store.set("site:race:k", "other-worker-token");
        throw new Error("slow failure");
      }
      await secondHold;
    },
  });
  assert.equal(await slowAlert("k", "slow"), false);
  assert.equal(store.get("site:race:k"), "other-worker-token", "must not delete another worker's lock token");
  releaseSecond();
});

test("createDefaultHandoffPlugin provides en and zh presets with granular overrides", async () => {
  const en = createDefaultHandoffPlugin({
    staff: {
      replyHint: "Custom reply hint",
      presence: { back: "Visitor returned." },
    },
  });
  assert.equal(en.staff.replyHint, "Custom reply hint");
  assert.equal(en.staff.presence.back, "Visitor returned.");
  assert.match(en.staff.presence.left, /left the page/i);
  assert.equal(en.staff.historyLine("user", "Hi"), "Customer: Hi");
  assert.equal(en.staff.deliveryFailed, "The message was saved, but it could not be delivered to the customer.");
  assert.equal(await en.handoffLabel([], undefined, "Billing", { sessionId: "s1", store: {} as ChatStore }), "Billing");

  const zh = createDefaultHandoffPlugin({
    locale: "zh",
    staff: { languageName: { ja: "日文" } },
  });
  assert.equal(zh.staff.languageName.zh, "中文");
  assert.equal(zh.staff.languageName.ja, "日文");
  assert.equal(zh.staff.historyLine("agent", "您好"), "客服：您好");
  assert.equal(zh.staff.deliveryFailed, "消息已保存，但未能送达客户。");
  assert.match(zh.staff.presence.idle(15), /15 分钟/);

  const customDelivery = createDefaultHandoffPlugin({
    locale: "zh",
    staff: { deliveryFailed: "自定义投递失败提示" },
  });
  assert.equal(customDelivery.staff.deliveryFailed, "自定义投递失败提示");
});

test("createBasicTurnPlugin runs a full turn with only a system prompt and supports overrides", async () => {
  const turnPlugin = createBasicTurnPlugin({
    system: "You are Acme's support assistant.",
    locales: ["en", "zh"],
  });

  const notices = turnPlugin.limitNotice("zh", { window: "minute", retryAfter: 30 }, await turnPlugin.settings());
  assert.equal(notices.code, "chat_rate_limit");
  assert.match(notices.message, /频繁/);

  // Run an end-to-end turn through runAiTurn with the test chat's SQLite database & a fake LLM.
  const sessionId = "00000000-0000-4000-8000-000000000001";
  await ctx.store.ensureSession(sessionId, "en", null, "web");

  let capturedSystem = "";
  let capturedTools: string[] = [];
  const llm: LlmClient = {
    model: "fake-model",
    async stream(request) {
      capturedSystem = request.system;
      capturedTools = (request.tools ?? []).map((t) => t.name);
      return (async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "text", text: "Acme is open 9am-5pm." };
        yield { type: "usage", prompt: 15, completion: 8 };
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };

  const channel: AgentChannel = {
    maxTitleLength: 128,
    openThread: async () => "thread-1",
    renameThread: async () => {},
    post: async () => {},
    postLocation: async () => {},
  };

  useFixture({
    llm,
    turn: turnPlugin,
    handoff: createDefaultHandoffPlugin(),
    channel,
  });

  const result = await runAiTurn({
    session: {
      id: sessionId,
      channel: "web",
      locale: "en",
      mode: "ai",
      handoff_thread: null,
      shared_location: null,
      draft_version: null,
    },
    siteLocale: "en",
    language: "en",
    messages: [{ role: "user", content: "What are your hours?" }],
    lastContent: "What are your hours?",
    stored: "What are your hours?",
    settings: await turnPlugin.settings(),
    signal: new AbortController().signal,
    log: { error: () => {}, warn: () => {} },
  });

  assert.deepEqual(result, { kind: "reply", text: "Acme is open 9am-5pm." });
  assert.equal(capturedSystem, "You are Acme's support assistant.");
  assert.deepEqual(capturedTools, ["transfer_to_human"]);
  const savedMessages = ctx.db.all<{ role: string; content: string }>("SELECT role, content FROM chat_messages WHERE session_id = ? ORDER BY id", sessionId);
  assert.equal(savedMessages.length, 2);
  assert.equal(savedMessages[0].role, "user");
  assert.equal(savedMessages[1].content, "Acme is open 9am-5pm.");

  // Review #3: supplying custom tools without finalize must throw at construction time.
  assert.throws(
    () =>
      createBasicTurnPlugin({
        system: "Support",
        tools: [{ name: "lookup_order", description: "Look up an order", parameters: { type: "object", properties: {} } }],
      }),
    /finalize/i,
  );

  // Review #5: handoffTool: false disables announced-handoff detection unless detectAnnouncedHandoff: true is explicit.
  const noHandoff = createBasicTurnPlugin({
    system: () => "Dynamic system",
    handoffTool: false,
    text: { connecting: { en: "Transferring now." } },
  });
  const req = await noHandoff.modelRequest({} as TurnInput, null);
  assert.equal(req.system, "Dynamic system");
  assert.equal(req.tools, undefined);
  assert.equal(req.handoffTool, undefined);

  const finalizedDisabled = await noHandoff.finalize(
    { language: "en" } as TurnInput,
    null,
    { text: "Connecting you to a colleague now.", handoff: false, calls: [] },
    1,
  );
  assert.equal(finalizedDisabled.handoff, false);
  assert.equal(finalizedDisabled.text, "Connecting you to a colleague now.");

  const explicitDetect = createBasicTurnPlugin({
    system: "Dynamic system",
    handoffTool: false,
    detectAnnouncedHandoff: true,
  });
  const finalizedExplicit = await explicitDetect.finalize(
    { language: "en" } as TurnInput,
    null,
    { text: "Connecting you to a colleague now.", handoff: false, calls: [] },
    1,
  );
  assert.equal(finalizedExplicit.handoff, true);

  const withDailyFilter = createBasicTurnPlugin({
    system: "Dynamic system",
    countsTowardDailyLimit: ({ channel, place }) => !(channel === "telegram" && place),
  });
  assert.equal(withDailyFilter.countsTowardDailyLimit?.({ channel: "telegram", content: "loc", place: { latitude: 1, longitude: 2 }, language: "en" }), false);
  assert.equal(withDailyFilter.countsTowardDailyLimit?.({ channel: "web", content: "loc", place: { latitude: 1, longitude: 2 }, language: "en" }), true);
});

test("createBasicTurnPlugin executes multi-round ToolProvider calls with native tool messages, enforces maxToolRounds, and handles tool errors without 502", async () => {
  const baseSession = {
    id: "00000000-0000-4000-8000-000000000002",
    channel: "web",
    locale: "en",
    mode: "ai" as const,
    handoff_thread: null,
    shared_location: null,
    draft_version: null,
  };
  await ctx.store.ensureSession(baseSession.id, "en", null, "web");

  // 1. Multi-round tool calls (2 rounds of tools -> final reply) using native assistant tool_calls + role: "tool".
  const requests: ModelRequest[] = [];
  const calledTools: Array<{ name: string; args: unknown }> = [];
  const provider: ToolProvider = {
    async list() {
      return [
        {
          name: "find_customer",
          description: "Find customer ID by email",
          parameters: { type: "object", properties: { email: { type: "string" } }, required: ["email"] },
        },
        {
          name: "get_order_status",
          description: "Look up order status",
          parameters: { type: "object", properties: { customer_id: { type: "string" } }, required: ["customer_id"] },
        },
      ];
    },
    async call(name, args) {
      calledTools.push({ name, args });
      if (name === "find_customer") return { text: JSON.stringify({ customer_id: "C-7" }) };
      if (name === "get_order_status") return { text: JSON.stringify({ status: "shipped", eta: "tomorrow" }) };
      throw new Error(`unexpected tool ${name}`);
    },
  };

  let llmCallIndex = 0;
  const multiRoundLlm: LlmClient = {
    model: "fake-tool-model",
    async stream(request) {
      requests.push(structuredClone(request));
      const idx = llmCallIndex++;
      return (async function* (): AsyncGenerator<StreamEvent> {
        if (idx === 0) {
          yield { type: "tools", calls: [{ id: "tc_1", name: "find_customer", args: '{"email":"a@b.com"}' }] };
          yield { type: "usage", prompt: 20, completion: 10 };
        } else if (idx === 1) {
          yield { type: "tools", calls: [{ id: "tc_2", name: "get_order_status", args: '{"customer_id":"C-7"}' }] };
          yield { type: "usage", prompt: 40, completion: 12 };
        } else {
          yield { type: "text", text: "Your order has shipped and arrives tomorrow." };
          yield { type: "usage", prompt: 60, completion: 15 };
        }
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };

  const turnPlugin = createBasicTurnPlugin({
    system: "You help check orders.",
    locales: ["en", "zh"],
    handoffTool: false,
    toolProvider: provider,
  });

  useFixture({
    llm: multiRoundLlm,
    turn: turnPlugin,
    handoff: createDefaultHandoffPlugin(),
  });

  const multiResult = await runAiTurn({
    session: baseSession,
    siteLocale: "en",
    language: "en",
    messages: [{ role: "user", content: "Where is my order for a@b.com?" }],
    lastContent: "Where is my order for a@b.com?",
    stored: "Where is my order for a@b.com?",
    settings: await turnPlugin.settings(),
    signal: new AbortController().signal,
    log: { error: () => {}, warn: () => {} },
  });

  assert.deepEqual(multiResult, { kind: "reply", text: "Your order has shipped and arrives tomorrow." });
  assert.deepEqual(calledTools, [
    { name: "find_customer", args: { email: "a@b.com" } },
    { name: "get_order_status", args: { customer_id: "C-7" } },
  ]);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[0].tools?.map((t) => t.name), ["find_customer", "get_order_status"]);
  assert.deepEqual(requests[1].messages.slice(-2), [
    { role: "assistant", content: "", tool_calls: [{ id: "tc_1", name: "find_customer", args: '{"email":"a@b.com"}' }] },
    { role: "tool", tool_call_id: "tc_1", content: '{"customer_id":"C-7"}' },
  ]);
  assert.deepEqual(requests[2].messages.slice(-2), [
    { role: "assistant", content: "", tool_calls: [{ id: "tc_2", name: "get_order_status", args: '{"customer_id":"C-7"}' }] },
    { role: "tool", tool_call_id: "tc_2", content: '{"status":"shipped","eta":"tomorrow"}' },
  ]);

  // 2. Round cap (maxToolRounds: 2) stops infinite tool loops and drops site tools on the final reply round.
  let loopCalls = 0;
  let finalRoundTools: unknown = "unset";
  const infiniteToolLlm: LlmClient = {
    model: "fake-loop-model",
    async stream(request) {
      loopCalls++;
      if (loopCalls === 3) {
        finalRoundTools = request.tools;
        return (async function* (): AsyncGenerator<StreamEvent> {
          yield { type: "text", text: "Summary after reaching the tool limit." };
        })();
      }
      return (async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "tools", calls: [{ id: `loop_${loopCalls}`, name: "find_customer", args: '{"email":"a@b.com"}' }] };
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };

  const cappedPlugin = createBasicTurnPlugin({
    system: "You help check orders.",
    handoffTool: false,
    toolProvider: provider,
    maxToolRounds: 2,
  });
  useFixture({
    llm: infiniteToolLlm,
    turn: cappedPlugin,
    handoff: createDefaultHandoffPlugin(),
  });
  const cappedResult = await runAiTurn({
    session: baseSession,
    siteLocale: "en",
    language: "en",
    messages: [{ role: "user", content: "Keep checking" }],
    lastContent: "Keep checking",
    stored: "Keep checking",
    settings: await cappedPlugin.settings(),
    signal: new AbortController().signal,
    log: { error: () => {}, warn: () => {} },
  });
  assert.deepEqual(cappedResult, { kind: "reply", text: "Summary after reaching the tool limit." });
  assert.equal(loopCalls, 3);
  assert.equal(finalRoundTools, undefined, "site tools must be removed on the final follow-up after maxToolRounds");

  // 3. Tool call error feeds back to the model and never causes a 502; list() error also degrades cleanly.
  const loggedErrors: unknown[] = [];
  const failingProvider: ToolProvider = {
    async list() {
      return [{ name: "get_order_status", description: "Check order", parameters: { type: "object", properties: {} } }];
    },
    async call() {
      throw new Error("Order service offline");
    },
  };
  let errRound = 0;
  let seenToolErrorMsg = "";
  const errorRecoverLlm: LlmClient = {
    model: "fake-recover-model",
    async stream(request) {
      const idx = errRound++;
      if (idx === 1) {
        const toolMsg = request.messages.find((m) => m.role === "tool");
        seenToolErrorMsg = toolMsg?.content ?? "";
      }
      return (async function* (): AsyncGenerator<StreamEvent> {
        if (idx === 0) {
          yield { type: "tools", calls: [{ id: "tc_err", name: "get_order_status", args: "{}" }] };
        } else {
          yield { type: "text", text: "Sorry, the order system is currently unavailable. Please try again later." };
        }
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };
  const errPlugin = createBasicTurnPlugin({
    system: "Support",
    handoffTool: false,
    toolProvider: failingProvider,
  });
  useFixture({
    llm: errorRecoverLlm,
    turn: errPlugin,
    handoff: createDefaultHandoffPlugin(),
  });
  const errResult = await runAiTurn({
    session: baseSession,
    siteLocale: "en",
    language: "en",
    messages: [{ role: "user", content: "Check order 1" }],
    lastContent: "Check order 1",
    stored: "Check order 1",
    settings: await errPlugin.settings(),
    signal: new AbortController().signal,
    log: { error: (e) => loggedErrors.push(e), warn: () => {} },
  });
  assert.equal(errResult.kind, "reply");
  assert.match(seenToolErrorMsg, /Order service offline/);
  assert.equal(loggedErrors.length, 1);

  // If toolProvider.list() fails, the turn still answers without 502.
  const listFailProvider: ToolProvider = {
    async list() {
      throw new Error("MCP endpoint unreachable");
    },
    async call() {
      return { text: "" };
    },
  };
  const listFailLlm: LlmClient = {
    model: "fake-fallback",
    async stream() {
      return (async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "text", text: "我可以先解答一般问题。" };
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };
  const listFailPlugin = createBasicTurnPlugin({
    system: "Support",
    locales: ["zh"],
    handoffTool: false,
    toolProvider: listFailProvider,
  });
  useFixture({
    llm: listFailLlm,
    turn: listFailPlugin,
    handoff: createDefaultHandoffPlugin(),
  });
  const listFailResult = await runAiTurn({
    session: { ...baseSession, locale: "zh" },
    siteLocale: "zh",
    language: "zh",
    messages: [{ role: "user", content: "营业时间？" }],
    lastContent: "营业时间？",
    stored: "营业时间？",
    settings: await listFailPlugin.settings(),
    signal: new AbortController().signal,
    log: { error: (e) => loggedErrors.push(e), warn: () => {} },
  });
  assert.deepEqual(listFailResult, { kind: "reply", text: "我可以先解答一般问题。" });
  assert.equal(loggedErrors.length, 2);

  // Invalid maxToolRounds throws at construction time.
  assert.throws(() => createBasicTurnPlugin({ system: "Support", maxToolRounds: 0 }), /maxToolRounds/i);
});

test("independent review findings 2, 3, 4 in createBasicTurnPlugin", async () => {
  const baseSession = {
    id: "00000000-0000-4000-8000-000000000003",
    channel: "web",
    locale: "en",
    mode: "ai" as const,
    handoff_thread: null,
    shared_location: null,
    draft_version: null,
  };
  await ctx.store.ensureSession(baseSession.id, "en", null, "web");

  // Finding 2: custom `tools` without `finalize` must still throw even when `toolProvider` is set.
  const dummyProvider: ToolProvider = { async list() { return []; }, async call() { return { text: "" }; } };
  assert.throws(
    () =>
      createBasicTurnPlugin({
        system: "Support",
        toolProvider: dummyProvider,
        tools: [{ name: "local_only", description: "Local tool", parameters: { type: "object", properties: {} } }],
      }),
    /finalize/i,
  );

  // Finding 3: invalid toolTimeoutMs (>= 120s lock timeout or <= 0) and invalid maxToolCallsPerRound throw.
  assert.throws(
    () => createBasicTurnPlugin({ system: "Support", toolProvider: dummyProvider, toolTimeoutMs: 120_000 }),
    /toolTimeoutMs/i,
  );
  assert.throws(
    () => createBasicTurnPlugin({ system: "Support", toolProvider: dummyProvider, toolTimeoutMs: 0 }),
    /toolTimeoutMs/i,
  );
  assert.throws(
    () => createBasicTurnPlugin({ system: "Support", toolProvider: dummyProvider, maxToolCallsPerRound: 0 }),
    /maxToolCallsPerRound/i,
  );

  // Finding 2: unlisted tools, list() failures, and JSON-Schema-invalid args never call provider.call().
  let siteCalls = 0;
  const schemaProvider: ToolProvider = {
    async list() {
      return [
        {
          name: "get_order",
          description: "Get order",
          parameters: {
            type: "object",
            properties: { order_id: { type: "string", minLength: 1 } },
            required: ["order_id"],
            additionalProperties: false,
          },
        },
      ];
    },
    async call(name, args) {
      siteCalls++;
      return { text: JSON.stringify({ name, args }) };
    },
  };

  const seenToolResults: string[] = [];
  let schemaRound = 0;
  const schemaLlm: LlmClient = {
    model: "fake-schema-model",
    async stream(req) {
      const idx = schemaRound++;
      if (idx === 1) {
        for (const m of req.messages) {
          if (m.role === "tool") seenToolResults.push(m.content);
        }
      }
      return (async function* (): AsyncGenerator<StreamEvent> {
        if (idx === 0) {
          yield {
            type: "tools",
            calls: [
              { id: "c1", name: "not_in_list", args: "{}" },
              { id: "c2", name: "get_order", args: '{"order_id":123}' },
              { id: "c3", name: "get_order", args: "{}" },
            ],
          };
        } else {
          yield { type: "text", text: "Handled invalid calls." };
        }
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };

  const schemaPlugin = createBasicTurnPlugin({
    system: "Support",
    handoffTool: false,
    toolProvider: schemaProvider,
  });
  useFixture({
    llm: schemaLlm,
    turn: schemaPlugin,
    handoff: createDefaultHandoffPlugin(),
  });
  const schemaRes = await runAiTurn({
    session: baseSession,
    siteLocale: "en",
    language: "en",
    messages: [{ role: "user", content: "Check order" }],
    lastContent: "Check order",
    stored: "Check order",
    settings: await schemaPlugin.settings(),
    signal: new AbortController().signal,
    log: { error: () => {}, warn: () => {} },
  });
  assert.deepEqual(schemaRes, { kind: "reply", text: "Handled invalid calls." });
  assert.equal(siteCalls, 0, "unlisted and schema-invalid tool calls must never hit toolProvider.call");
  assert.equal(seenToolResults.length, 3);
  assert.match(seenToolResults[0], /not available|not listed|unknown/i);
  assert.match(seenToolResults[1], /invalid|schema|string/i);
  assert.match(seenToolResults[2], /invalid|schema|required/i);

  // Finding 2: if list() fails, hallucinated tool calls must never invoke provider.call().
  let listFailedSiteCalls = 0;
  const listFailingProvider: ToolProvider = {
    async list() {
      throw new Error("site down");
    },
    async call() {
      listFailedSiteCalls++;
      return { text: "should not run" };
    },
  };
  let listFailIdx = 0;
  const hallucinatingLlm: LlmClient = {
    model: "fake-hallucinate",
    async stream() {
      const idx = listFailIdx++;
      return (async function* (): AsyncGenerator<StreamEvent> {
        if (idx === 0) {
          yield { type: "tools", calls: [{ id: "h1", name: "get_order", args: '{"order_id":"ORD-1"}' }] };
        } else {
          yield { type: "text", text: "Unable to look up orders right now." };
        }
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };
  const listFailPlugin = createBasicTurnPlugin({
    system: "Support",
    handoffTool: false,
    toolProvider: listFailingProvider,
  });
  useFixture({
    llm: hallucinatingLlm,
    turn: listFailPlugin,
    handoff: createDefaultHandoffPlugin(),
  });
  const listFailRes = await runAiTurn({
    session: baseSession,
    siteLocale: "en",
    language: "en",
    messages: [{ role: "user", content: "Check order" }],
    lastContent: "Check order",
    stored: "Check order",
    settings: await listFailPlugin.settings(),
    signal: new AbortController().signal,
    log: { error: () => {}, warn: () => {} },
  });
  assert.equal(listFailRes.kind, "reply");
  assert.equal(listFailedSiteCalls, 0);

  // Finding 3: per-round call limit (maxToolCallsPerRound) and total tool-phase time limit (toolTimeoutMs).
  let batchExecCount = 0;
  const batchProvider: ToolProvider = {
    async list() {
      return [{ name: "ping", description: "Ping", parameters: { type: "object", properties: {} } }];
    },
    async call() {
      batchExecCount++;
      return { text: "pong" };
    },
  };
  let batchRound = 0;
  let batchToolMsgs: string[] = [];
  const batchLlm: LlmClient = {
    model: "fake-batch",
    async stream(req) {
      const idx = batchRound++;
      if (idx === 1) batchToolMsgs = req.messages.filter((m) => m.role === "tool").map((m) => m.content);
      return (async function* (): AsyncGenerator<StreamEvent> {
        if (idx === 0) {
          yield {
            type: "tools",
            calls: [
              { id: "b1", name: "ping", args: "{}" },
              { id: "b2", name: "ping", args: "{}" },
              { id: "b3", name: "ping", args: "{}" },
              { id: "b4", name: "ping", args: "{}" },
            ],
          };
        } else {
          yield { type: "text", text: "Done batch." };
        }
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };
  const batchPlugin = createBasicTurnPlugin({
    system: "Support",
    handoffTool: false,
    toolProvider: batchProvider,
    maxToolCallsPerRound: 2,
  });
  useFixture({
    llm: batchLlm,
    turn: batchPlugin,
    handoff: createDefaultHandoffPlugin(),
  });
  const batchRes = await runAiTurn({
    session: baseSession,
    siteLocale: "en",
    language: "en",
    messages: [{ role: "user", content: "Ping 4 times" }],
    lastContent: "Ping 4 times",
    stored: "Ping 4 times",
    settings: await batchPlugin.settings(),
    signal: new AbortController().signal,
    log: { error: () => {}, warn: () => {} },
  });
  assert.deepEqual(batchRes, { kind: "reply", text: "Done batch." });
  assert.equal(batchExecCount, 2, "must cap executed tool calls per round to maxToolCallsPerRound");
  assert.equal(batchToolMsgs.length, 4);
  assert.match(batchToolMsgs[2], /maximum|limit/i);
  assert.match(batchToolMsgs[3], /maximum|limit/i);

  // Total tool phase timeout (toolTimeoutMs): stops further tool calls and returns a reply without 502.
  let slowToolExecs = 0;
  const slowProvider: ToolProvider = {
    async list() {
      return [{ name: "slow", description: "Slow", parameters: { type: "object", properties: {} } }];
    },
    async call(_name, _args, _context, signal) {
      slowToolExecs++;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 120);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(signal.reason ?? new Error("aborted"));
        }, { once: true });
      });
      return { text: "late" };
    },
  };
  let timeoutRound = 0;
  let finalTimeoutTools: unknown = "unset";
  const timeoutLlm: LlmClient = {
    model: "fake-timeout",
    async stream(req) {
      const idx = timeoutRound++;
      if (idx === 1) finalTimeoutTools = req.tools;
      return (async function* (): AsyncGenerator<StreamEvent> {
        if (idx === 0) {
          yield {
            type: "tools",
            calls: [
              { id: "t1", name: "slow", args: "{}" },
              { id: "t2", name: "slow", args: "{}" },
            ],
          };
        } else {
          yield { type: "text", text: "Lookup timed out, here is what I can share." };
        }
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };
  const timeoutPlugin = createBasicTurnPlugin({
    system: "Support",
    handoffTool: false,
    toolProvider: slowProvider,
    toolTimeoutMs: 40,
  });
  useFixture({
    llm: timeoutLlm,
    turn: timeoutPlugin,
    handoff: createDefaultHandoffPlugin(),
  });
  const timeoutRes = await runAiTurn({
    session: baseSession,
    siteLocale: "en",
    language: "en",
    messages: [{ role: "user", content: "Run slow" }],
    lastContent: "Run slow",
    stored: "Run slow",
    settings: await timeoutPlugin.settings(),
    signal: new AbortController().signal,
    log: { error: () => {}, warn: () => {} },
  });
  assert.deepEqual(timeoutRes, { kind: "reply", text: "Lookup timed out, here is what I can share." });
  assert.equal(slowToolExecs, 1, "must not start second tool call after total tool timeout expires");
  assert.equal(finalTimeoutTools, undefined, "must drop site tools on post-timeout final reply");

  // Finding 4: huge tool error messages are truncated to <= 300 chars in both logs and model context.
  const hugeErrLogs: unknown[] = [];
  let hugeErrModelMsg = "";
  const hugeErrProvider: ToolProvider = {
    async list() {
      return [{ name: "boom", description: "Boom", parameters: { type: "object", properties: {} } }];
    },
    async call() {
      throw new Error("E".repeat(2000));
    },
  };
  let hugeRound = 0;
  const hugeErrLlm: LlmClient = {
    model: "fake-huge-err",
    async stream(req) {
      const idx = hugeRound++;
      if (idx === 1) {
        hugeErrModelMsg = req.messages.find((m) => m.role === "tool")?.content ?? "";
      }
      return (async function* (): AsyncGenerator<StreamEvent> {
        if (idx === 0) {
          yield { type: "tools", calls: [{ id: "e1", name: "boom", args: "{}" }] };
        } else {
          yield { type: "text", text: "Error handled." };
        }
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };
  const hugeErrPlugin = createBasicTurnPlugin({
    system: "Support",
    handoffTool: false,
    toolProvider: hugeErrProvider,
  });
  useFixture({
    llm: hugeErrLlm,
    turn: hugeErrPlugin,
    handoff: createDefaultHandoffPlugin(),
  });
  await runAiTurn({
    session: baseSession,
    siteLocale: "en",
    language: "en",
    messages: [{ role: "user", content: "Trigger boom" }],
    lastContent: "Trigger boom",
    stored: "Trigger boom",
    settings: await hugeErrPlugin.settings(),
    signal: new AbortController().signal,
    log: { error: (e) => hugeErrLogs.push(e), warn: () => {} },
  });
  assert.ok(hugeErrModelMsg.length <= 300, `model tool error must be <= 300 chars, got ${hugeErrModelMsg.length}`);
  assert.equal(hugeErrLogs.length, 1);
  const loggedStr = hugeErrLogs[0] instanceof Error ? hugeErrLogs[0].message : String(hugeErrLogs[0]);
  assert.ok(loggedStr.length <= 300, `logged tool error must be <= 300 chars, got ${loggedStr.length}`);
});

test("createBasicTurnPlugin forwards ToolCallContext, merges ToolResult hints, auto-translates replies, and matches custom handoffPhrases", async () => {
  // 1. Custom handoffPhrases merge with built-in en/zh in announcesHandoff and stripHandoffAnnouncement.
  const kmPhrases = { km: ["កំពុងភ្ជាប់", "នឹងភ្ជាប់អ្នក"] };
  assert.equal(announcesHandoff("កំពុងភ្ជាប់អ្នកទៅកាន់បុគ្គលិក។", "km", kmPhrases), true);
  assert.equal(announcesHandoff("តើអ្នកចង់ឱ្យខ្ញុំកំពុងភ្ជាប់ទេ?", "km", kmPhrases), false);
  assert.equal(announcesHandoff("Connecting you to a human agent now.", "en", kmPhrases), true);
  assert.equal(
    stripHandoffAnnouncement("យើងបានកត់ត្រាព័ត៌មានហើយ។ កំពុងភ្ជាប់អ្នកទៅកាន់បុគ្គលិក។", "km", [], kmPhrases),
    "យើងបានកត់ត្រាព័ត៌មានហើយ។",
  );

  // 2. Context forwarding + hint merging (last wins for action/staffNote/handoffLabel; any true triggers handoff).
  const receivedContexts: Array<{ sessionId: string; channel: string; locale: string; place?: unknown }> = [];
  const hintProvider: ToolProvider = {
    async list() {
      return [
        { name: "tool_a", description: "Tool A", parameters: { type: "object", properties: {} } },
        { name: "tool_b", description: "Tool B", parameters: { type: "object", properties: {} } },
      ];
    },
    async call(name, _args, context) {
      receivedContexts.push(context);
      if (name === "tool_a") {
        return {
          text: "result A",
          action: "old-action",
          staffNote: "Note A",
          handoffLabel: "Building A",
          handoff: true,
        };
      }
      return {
        text: "result B",
        action: "confirm-installation",
        staffNote: "Note B",
      };
    },
  };

  let followUpTools: unknown = "unset";
  const hintLlm: LlmClient = {
    model: "fake-hint-model",
    async stream(req) {
      followUpTools = req.tools;
      return (async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "text", text: "Please confirm the summary." };
        yield { type: "usage", prompt: 10, completion: 5 };
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };

  const hintPlugin = createBasicTurnPlugin({
    system: "Support",
    locales: ["en", "km", "zh"],
    toolProvider: hintProvider,
    handoffPhrases: kmPhrases,
    text: { connecting: { km: "កំពុងភ្ជាប់អ្នកទៅកាន់បុគ្គលិក។" } },
  });

  const sharedPlace = { latitude: 11.5564, longitude: 104.9282, accuracy: 20 };
  const hintTurn = {
    session: {
      id: "sess-ctx-1",
      channel: "web",
      locale: "en",
      mode: "ai" as const,
      handoff_thread: null,
      shared_location: sharedPlace,
      draft_version: null,
    },
    llm: hintLlm,
    siteLocale: "en",
    language: "en",
    messages: [{ role: "user" as const, content: "Prepare my order" }],
    lastContent: "Prepare my order",
    stored: "Prepare my order",
    previous: null,
    settings: await hintPlugin.settings(),
    signal: new AbortController().signal,
    log: { error: () => {}, warn: () => {} },
  } as unknown as TurnInput;

  await hintPlugin.modelRequest(hintTurn, null);
  const hintFinal = await hintPlugin.finalize(
    hintTurn,
    null,
    {
      text: "",
      handoff: false,
      calls: [
        { id: "c1", name: "tool_a", args: "{}" },
        { id: "c2", name: "tool_b", args: "{}" },
      ],
    },
    1,
  );

  assert.equal(receivedContexts.length, 2);
  assert.deepEqual(receivedContexts[0], {
    sessionId: "sess-ctx-1",
    channel: "web",
    locale: "en",
    place: sharedPlace,
  });
  assert.equal(hintFinal.action, "confirm-installation");
  assert.equal(hintFinal.staffNote, "Note B");
  assert.equal(hintFinal.note, "Note B");
  assert.equal(hintFinal.label, "Building A");
  assert.equal(hintFinal.handoff, true);
  assert.deepEqual(
    (followUpTools as Array<{ name: string }>).map((t) => t.name),
    ["transfer_to_human"],
    "site tools must be dropped once a tool requests handoff",
  );

  // 3. Auto-translation: English draft for a Khmer turn is translated and verified; failed re-check falls back to handoff.
  let translateMode: "ok" | "still-wrong" = "ok";
  const translateLlm: LlmClient = {
    model: "fake-translate",
    async stream() {
      return (async function* (): AsyncGenerator<StreamEvent> {
        if (translateMode === "ok") {
          yield { type: "text", text: "សេវាអ៊ីនធឺណិតមាននៅទីនេះ។" };
        } else {
          yield { type: "text", text: "Still in English unfortunately." };
        }
        yield { type: "usage", prompt: 15, completion: 8 };
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };

  const kmTurn = {
    ...hintTurn,
    llm: translateLlm,
    language: "km",
  } as unknown as TurnInput;

  const translatedOk = await hintPlugin.finalize(
    kmTurn,
    null,
    { text: "Internet service is available here.", handoff: false, calls: [] },
    2,
  );
  assert.equal(translatedOk.text, "សេវាអ៊ីនធឺណិតមាននៅទីនេះ។");
  assert.equal(translatedOk.handoff, false);
  assert.deepEqual(translatedOk.usage, { prompt: 15, completion: 8 });

  translateMode = "still-wrong";
  const translatedFailed = await hintPlugin.finalize(
    kmTurn,
    null,
    { text: "Internet service is available here.", handoff: false, calls: [] },
    3,
  );
  assert.equal(translatedFailed.handoff, true);
  assert.equal(translatedFailed.text, "កំពុងភ្ជាប់អ្នកទៅកាន់បុគ្គលិក។");

  // 4. Khmer announced handoff detected via handoffPhrases and stripped by withoutHandoffAnnouncement.
  const kmAnnounced = await hintPlugin.finalize(
    kmTurn,
    null,
    { text: "យើងបានកត់ត្រាព័ត៌មានហើយ។ កំពុងភ្ជាប់អ្នកទៅកាន់បុគ្គលិក។", handoff: false, calls: [] },
    4,
  );
  assert.equal(kmAnnounced.handoff, true);
  assert.equal(
    hintPlugin.text.withoutHandoffAnnouncement(kmAnnounced.text, "km"),
    "យើងបានកត់ត្រាព័ត៌មានហើយ។",
  );
});

test("review #3: auto-translation checks use the plugin's custom languageOf rules for scripts outside NON_LATIN_SCRIPTS", async () => {
  let translateCalls = 0;
  const tibetanLlm: LlmClient = {
    model: "fake-bo-translate",
    async stream() {
      translateCalls++;
      return (async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "text", text: "བཀྲ་ཤིས་བདེ་ལེགས།" };
        yield { type: "usage", prompt: 12, completion: 6 };
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };

  const tibetanPlugin = createBasicTurnPlugin({
    system: "Support",
    locales: ["bo", "en"],
    languageOf: (text, fallback) =>
      /[\u0F00-\u0FFF]/.test(text) ? "bo" : /[a-z]{2}/i.test(text) ? "en" : fallback,
    text: { connecting: { bo: "ལས་བྱེད་པར་འབྲེལ་མཐུད་བྱེད་བཞིན་ཡོད།" } },
  });

  const boTurn = {
    session: {
      id: "sess-bo-1",
      channel: "web",
      locale: "bo",
      mode: "ai" as const,
      handoff_thread: null,
      shared_location: null,
      draft_version: null,
    },
    llm: tibetanLlm,
    siteLocale: "bo",
    language: "bo",
    messages: [{ role: "user" as const, content: "བཀྲ་ཤིས་བདེ་ལེགས།" }],
    lastContent: "བཀྲ་ཤིས་བདེ་ལེགས།",
    stored: "བཀྲ་ཤིས་བདེ་ལེགས།",
    previous: null,
    settings: await tibetanPlugin.settings(),
    signal: new AbortController().signal,
    log: { error: () => {}, warn: () => {} },
  } as unknown as TurnInput;

  // 1. A valid Tibetan reply must pass without triggering translation or handoff.
  const directOk = await tibetanPlugin.finalize(
    boTurn,
    null,
    { text: "བཀྲ་ཤིས་བདེ་ལེགས། ང་ཚོས་རོགས་རམ་བྱེད་ཐུབ།", handoff: false, calls: [] },
    1,
  );
  assert.equal(translateCalls, 0, "valid custom-script reply must not be misclassified and translated");
  assert.equal(directOk.handoff, false);
  assert.equal(directOk.text, "བཀྲ་ཤིས་བདེ་ལེགས། ང་ཚོས་རོགས་རམ་བྱེད་ཐུབ།");

  // 2. An English reply for a Tibetan turn must translate to Tibetan and pass the re-check without handoff.
  const translatedOk = await tibetanPlugin.finalize(
    boTurn,
    null,
    { text: "Hello, we can help you.", handoff: false, calls: [] },
    2,
  );
  assert.equal(translateCalls, 1);
  assert.equal(translatedOk.handoff, false, "valid Tibetan translation must pass re-check using custom languageOf");
  assert.equal(translatedOk.text, "བཀྲ་ཤིས་བདེ་ལེགས།");
});

test("a turn beforeTurn answers is reported as the server's, and beforeTurn or afterTurn with a custom finalize is refused", async (t) => {
  const turnPlugin = createBasicTurnPlugin({ system: "Support", beforeTurn: async () => ({ reply: "Answered by the site." }) });
  const sessionId = "00000000-0000-4000-8000-0000000000b7";
  await ctx.store.ensureSession(sessionId, "en", null, "web");
  const llm: LlmClient = {
    model: "fake-model",
    async stream() {
      throw new Error("the model is not asked");
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };
  useFixture({ llm, turn: turnPlugin, handoff: createDefaultHandoffPlugin() });
  const events: ChatEvent[] = [];
  t.mock.method(ctx, "emit", (event: ChatEvent) => { events.push(event); });
  const result = await runAiTurn({
    session: { id: sessionId, channel: "web", locale: "en", mode: "ai", handoff_thread: null, shared_location: null, draft_version: null },
    siteLocale: "en",
    language: "en",
    messages: [{ role: "user", content: "Hi" }],
    lastContent: "Hi",
    stored: "Hi",
    settings: await turnPlugin.settings(),
    signal: new AbortController().signal,
    log: { error: () => {}, warn: () => {} },
  });
  assert.deepEqual(result, { kind: "reply", text: "Answered by the site." });
  const completed = events.find((e) => e.type === "turn_completed");
  assert.equal(completed?.type === "turn_completed" ? completed.model : undefined, "server", "the event names the same model as the stored reply");

  const finalize = async () => ({ text: "x", status: "complete" as const, handoff: false });
  assert.throws(() => createBasicTurnPlugin({ system: "Support", finalize, beforeTurn: async () => undefined }), /beforeTurn.*finalize/);
  assert.throws(() => createBasicTurnPlugin({ system: "Support", finalize, afterTurn: async () => undefined }), /afterTurn.*finalize/);
});

test("a reply mostly in the customer's language is kept when a foreign line survives translation", async () => {
  const reply = "请在终端运行以下命令安装：\nnpm install express\n安装完成后重启服务即可。";
  const run = async (text: string, translation: string | Error, languageOf?: (text: string, fallback: string) => string) => {
    const plugin = createBasicTurnPlugin({ system: "s", locales: ["zh", "en"], ...(languageOf ? { languageOf } : {}) });
    const turn = {
      language: "zh", messages: [], signal: new AbortController().signal, log: { error() {} }, session: { id: "s" },
      llm: { model: "m", stream: async () => {
        if (translation instanceof Error) throw translation;
        return (async function* () { yield { type: "text", text: translation }; })();
      } },
    } as any;
    return plugin.finalize(turn, null, { text, handoff: false, calls: [] }, 1);
  };
  const byScript = (text: string, fallback: string) => /\p{Script=Han}/u.test(text) ? "zh" : /[a-z]/i.test(text) ? "en" : fallback;
  for (const languageOf of [undefined, byScript]) {
    assert.deepEqual(await run(reply, reply, languageOf), { text: reply, status: "complete", handoff: false });
    assert.equal((await run(reply, new Error("down"), languageOf)).text, reply);
    for (const long of [
      "请在终端运行以下命令安装：\nnpm install @n2ns/aidesk-service --save\n安装完成后重启服务即可。",
      "请先登录您的账户，然后运行：\nnpm install express\n文档 https://docs.example.com/en/guides/getting-started/install/linux/server/setup/index.html",
    ]) assert.equal((await run(long, long, languageOf)).text, long);
    const english = await run("We are happy to help you today.", "We are happy to help you today.", languageOf);
    assert.equal(english.handoff, true);
  }
});

test("a tool whose parameter schema does not compile is a tool error, not a failed turn", async () => {
  let toolText = "";
  const plugin = createBasicTurnPlugin({
    system: "s",
    toolProvider: {
      list: async () => [{ name: "bad", description: "", parameters: { type: "object", properties: { n: { type: "integer", minimum: 0, exclusiveMinimum: true } } } }],
      call: async () => assert.fail("must not be called"),
    },
  });
  const turn = {
    language: "en", messages: [], signal: new AbortController().signal, log: { error() {} }, session: { id: "s" },
    llm: { model: "m", stream: async (request: any) => {
      toolText = request.messages.at(-1).content;
      return (async function* () { yield { type: "text", text: "Sorry, I cannot look that up." }; })();
    } },
  } as any;
  await plugin.modelRequest(turn, null);
  const final = await plugin.finalize(turn, null, { text: "", handoff: false, calls: [{ id: "1", name: "bad", args: '{"n":1}' }] }, 1);
  assert.equal(final.text, "Sorry, I cannot look that up.");
  assert.match(toolText, /invalid parameter schema/);
});
