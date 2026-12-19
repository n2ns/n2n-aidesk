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
import type { AgentChannel, ChatDb, ChatRedis, ChatStore, LlmClient, StreamEvent, TurnInput } from "../dist/types.js";
import { runAiTurn, useFixture } from "./runtime-fixture.ts";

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

  // Run an end-to-end turn through runAiTurn with minimal in-memory DB & fake LLM.
  let nextMsgId = 10;
  const savedMessages: { id: number; role: string; content: string; status: string | null }[] = [];
  const db: ChatDb = {
    async connect() {
      throw new Error("unexpected connect in unit test");
    },
    async query(sql, values = []) {
      if (sql.includes("FROM chat_messages WHERE session_id = $1 ORDER BY id DESC LIMIT 1")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("INSERT INTO chat_messages") && sql.includes("FOR UPDATE")) {
        const id = ++nextMsgId;
        savedMessages.push({
          id,
          role: "assistant",
          content: String(values[1]),
          status: String(values[2]),
        });
        return { rows: [{ id: String(id) } as never], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO chat_messages")) {
        const id = ++nextMsgId;
        savedMessages.push({
          id,
          role: String(values[1]),
          content: String(values[2]),
          status: (values[3] as string | null) ?? null,
        });
        return { rows: [{ id: String(id) } as never], rowCount: 1 };
      }
      if (sql.includes("mode <> 'ai'")) {
        return { rows: [{ mode: "ai", advanced: false } as never], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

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
    db,
    redis: { isReady: false, withCommandOptions: () => ({ eval: async () => [0, 0] }) },
    llm,
    turn: turnPlugin,
    handoff: createDefaultHandoffPlugin(),
    channel,
  });

  const result = await runAiTurn({
    session: {
      id: "00000000-0000-4000-8000-000000000001",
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
