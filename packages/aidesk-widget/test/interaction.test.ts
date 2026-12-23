import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ChatStrings, ChatWidgetProps } from "../dist/index.js";

// Keep Node's own fetch primitives: the widget reads Response bodies through TextDecoderStream.
const NativeResponse = globalThis.Response;
GlobalRegistrator.register({ url: "https://shop.example/" });
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ChatWidget } = await import("../dist/index.js");

const API = "https://api.example";
const KEY = "test-chat";
const strings: ChatStrings = {
  open: "Open support",
  openUnread: (count) => `Open support (${count})`,
  close: "Close support",
  title: "Acme Assistant",
  sub: "Always ready",
  subHuman: "Connected to staff",
  greeting: "Hello from Acme.",
  placeholder: "Ask a question",
  send: "Send message",
  typing: "Typing reply",
  error: "Temporary error",
  note: "Sample disclaimer",
  human: "Human agent",
  humanJoined: "Agent joined",
  humanEnded: "Agent left",
  agent: "Staff",
  humanError: "Cannot reach staff",
};

type EventListenerFn = (event: { data: string; lastEventId: string }) => void;

class FakeEventSource {
  static CLOSED = 2;
  readyState = 1;
  static instances: FakeEventSource[] = [];
  url: string;
  listeners: Record<string, EventListenerFn[]> = {};
  closed = false;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, listener: EventListenerFn) {
    (this.listeners[type] ??= []).push(listener);
  }
  close() {
    this.closed = true;
  }
  emit(type: string, data: unknown, lastEventId = "") {
    for (const listener of this.listeners[type] ?? []) listener({ data: JSON.stringify(data), lastEventId });
  }
}

type RecordedRequest = { method: string; path: string; body: Record<string, any> | undefined };
type ReplyHandler = (body: Record<string, any> | undefined) => Response;
type StoredMsg = { role: string; content: string; id?: number; at?: number; turnId?: string };
type StoredChat = { sessionId: string; mode: string; started: boolean; rev?: number; msgs: StoredMsg[] };

let requests: RecordedRequest[];
let replies: Record<string, ReplyHandler[]>;
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

// Answers each request with the next queued reply for its method and path (a function may throw to simulate a network error).
function reply(method: string, path: string, respond: ReplyHandler) {
  (replies[`${method} ${path}`] ??= []).push(respond);
}

const text = (body: string) => new NativeResponse(body, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
const json = (body: unknown, status = 200) => new NativeResponse(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  requests = [];
  replies = {};
  FakeEventSource.instances = [];
  localStorage.clear();
  sessionStorage.clear();
  (globalThis as Record<string, unknown>).EventSource = FakeEventSource;
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const path = new URL(String(url), API).pathname;
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, any>) : undefined;
    requests.push({ method, path, body });
    const key = `${method} ${path.replace(/^\/chat\/[^/]+\//, "/chat/:id/")}`;
    const respond = replies[key]?.shift();
    if (!respond) return json({ error: "Unknown chat session" }, 404);
    return respond(body);
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function settle() {
  for (let i = 0; i < 10; i++) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
}

async function mount(props: Partial<ChatWidgetProps> = {}) {
  await act(async () => {
    root.render(createElement(ChatWidget, { apiUrl: API, locale: "en", strings, storageKey: KEY, ...props }));
  });
  await settle();
}

async function openChat() {
  const fab = container.querySelector<HTMLButtonElement>(".chat-fab-floating");
  assert.ok(fab);
  await act(async () => fab.click());
  await settle();
}

async function type(value: string) {
  const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
  assert.ok(textarea);
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  assert.ok(setValue);
  await act(async () => {
    setValue.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit(value: string) {
  await type(value);
  const form = container.querySelector<HTMLFormElement>(".chat-form");
  assert.ok(form);
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
}

const shown = () => [...container.querySelectorAll(".chat-log .chat-msg")].map((p) => p.textContent ?? "");
const chatPosts = () => requests.filter((r) => r.method === "POST" && r.path === "/chat");
const saved = () => JSON.parse(localStorage.getItem(KEY) ?? "null") as StoredChat;

test("sending a message posts the newest user message with a clientMessageId and shows the AI reply", async () => {
  reply("POST", "/chat", () => text("We cover your street."));
  await mount();
  await openChat();
  await submit("Do you cover my street?");

  const [post] = chatPosts();
  assert.equal(post.body?.locale, "en");
  assert.match(post.body?.sessionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(post.body?.messages.at(-1), { role: "user", content: "Do you cover my street?" });
  assert.equal(typeof post.body?.clientMessageId, "string");
  assert.ok(post.body?.clientMessageId.length >= 1 && post.body?.clientMessageId.length <= 128);
  assert.deepEqual(shown().slice(-2), ["Do you cover my street?", "We cover your street."]);
  assert.equal(container.querySelector<HTMLTextAreaElement>("textarea")?.value, "");

  const stored = saved();
  assert.equal(stored.sessionId, post.body?.sessionId);
  assert.equal(stored.started, true);
  assert.deepEqual(stored.msgs.map((m) => [m.role, m.content]), [
    ["user", "Do you cover my street?"],
    ["assistant", "We cover your street."],
  ]);
});

test("resending a failed message reuses its clientMessageId, and a new message gets a new one", async () => {
  reply("POST", "/chat", () => { throw new TypeError("network down"); });
  reply("POST", "/chat", () => json({ error: "The message could not be passed on" }, 502));
  reply("POST", "/chat", () => json({ mode: "human" }));
  reply("POST", "/chat", () => json({ mode: "human" }));
  await mount();
  await openChat();

  await submit("Please call me back");
  assert.ok(shown().includes("Temporary error"));
  assert.equal(container.querySelector<HTMLTextAreaElement>("textarea")?.value, "Please call me back");

  await submit("Please call me back");
  assert.equal(container.querySelector<HTMLTextAreaElement>("textarea")?.value, "Please call me back");
  await submit("Please call me back");
  assert.ok(shown().includes("Agent joined"));

  await submit("Any news?");
  const ids = chatPosts().map((r) => r.body?.clientMessageId);
  assert.equal(ids.length, 4);
  assert.equal(ids[1], ids[0]);
  assert.equal(ids[2], ids[0]);
  assert.notEqual(ids[3], ids[0]);
  assert.deepEqual(saved().msgs.filter((m) => m.role === "user").map((m) => m.content), ["Please call me back", "Any news?"]);
});

test("after a chat_delivery_unknown answer the resend gets a new clientMessageId", async () => {
  reply("POST", "/chat", () => json({ error: "The message could not be passed on", code: "chat_delivery_unknown" }, 502));
  reply("POST", "/chat", () => json({ mode: "human" }));
  await mount();
  await openChat();

  await submit("Please call me back");
  assert.ok(shown().includes("Temporary error"));
  assert.equal(container.querySelector<HTMLTextAreaElement>("textarea")?.value, "Please call me back");
  await submit("Please call me back");
  const [first, resend] = chatPosts().map((r) => r.body?.clientMessageId);
  assert.equal(typeof resend, "string");
  assert.notEqual(resend, first);
});

test("a location share between a failed message and its resend keeps the resend's clientMessageId", async () => {
  Object.defineProperty(navigator, "geolocation", {
    configurable: true,
    value: {
      getCurrentPosition: (success: (pos: { coords: { latitude: number; longitude: number; accuracy: number }; timestamp: number }) => void) =>
        success({ coords: { latitude: 11.55, longitude: 104.92, accuracy: 20 }, timestamp: Date.now() }),
    },
  });
  reply("POST", "/chat", () => { throw new TypeError("network down"); });
  reply("POST", "/chat", () => text("Thanks for the location."));
  reply("POST", "/chat", () => text("Noted."));
  await mount({ enableLocation: true, strings: { ...strings, sendLocation: "Share location", myLocation: "My pin" } });
  await openChat();

  await submit("Please call me back");
  const locBtn = container.querySelector<HTMLButtonElement>(".chat-location");
  assert.ok(locBtn);
  await act(async () => locBtn.click());
  await settle();
  await submit("Please call me back");
  const [first, location, resend] = chatPosts().map((r) => r.body?.clientMessageId);
  assert.ok(chatPosts()[1].body?.messages.at(-1).location);
  assert.notEqual(location, first);
  assert.equal(resend, first);
  delete (navigator as unknown as Record<string, unknown>).geolocation;
});

test("an edited message after a failure is sent as a new message", async () => {
  reply("POST", "/chat", () => { throw new TypeError("network down"); });
  reply("POST", "/chat", () => text("Noted."));
  await mount();
  await openChat();

  await submit("Call me at 555 0100");
  await submit("Call me at 555 0199");
  const [first, second] = chatPosts().map((r) => r.body?.clientMessageId);
  assert.notEqual(second, first);
});

test("server-sent events switch the mode and add each agent reply once", async () => {
  reply("POST", "/chat", () => text("Let me check."));
  await mount();
  await openChat();
  await submit("Hello");

  const events = FakeEventSource.instances.at(-1);
  assert.ok(events);
  assert.equal(events.url, `${API}/chat/${saved().sessionId}/events?after=0`);

  await act(async () => events.emit("mode", { mode: "human" }));
  await settle();
  assert.ok(shown().includes("Agent joined"));
  assert.equal(container.querySelector(".chat-head small")?.textContent, "Connected to staff");
  assert.equal(container.querySelector(".chat-human"), null);

  await act(async () => {
    events.emit("message", { content: "Hi, this is Dana." }, "7");
    events.emit("message", { content: "Hi, this is Dana." }, "7");
  });
  await settle();
  assert.equal(shown().filter((line) => line === "StaffHi, this is Dana.").length, 1);
  assert.deepEqual(saved().msgs.filter((m) => m.role === "agent"), [
    { role: "agent", content: "Hi, this is Dana.", id: 7, at: saved().msgs.find((m) => m.role === "agent")?.at },
  ]);

  await act(async () => events.emit("mode", { mode: "ai" }));
  await settle();
  assert.ok(shown().includes("Agent left"));
  assert.equal(container.querySelector(".chat-head small")?.textContent, "Always ready");
});

test("web addresses in messages are links that open in a new tab, without the text around them", async () => {
  const answer = [
    "Apply at https://shop.example/zh/inquiry。",
    "请打开https://shop.example/zh/visa?type=a&x=1#top提交",
    "[Prices](https://shop.example/prices), **https://shop.example/bold**.",
    "See https://en.example/wiki/Visa_(document) (or HTTP://shop.example/faq).",
    "javascript:alert(1) http:// www.shop.example <a href=\"https://shop.example/tag\">",
  ].join("\n");
  reply("POST", "/chat", () => text(answer));
  await mount();
  await openChat();
  await submit("Is it https://shop.example/mine?");
  const events = FakeEventSource.instances.at(-1);
  assert.ok(events);
  await act(async () => events.emit("message", { content: "Try https://shop.example/staff" }, "7"));
  await settle();

  const links = (role: string) => [...container.querySelectorAll<HTMLAnchorElement>(`.chat-msg.${role} a`)];
  assert.deepEqual(links("bot").map((a) => a.getAttribute("href")), [
    "https://shop.example/zh/inquiry",
    "https://shop.example/zh/visa?type=a&x=1#top",
    "https://shop.example/prices",
    "https://shop.example/bold",
    "https://en.example/wiki/Visa_(document)",
    "HTTP://shop.example/faq",
    "https://shop.example/tag",
  ]);
  assert.deepEqual(links("me").map((a) => a.getAttribute("href")), ["https://shop.example/mine"]);
  assert.deepEqual(links("agent").map((a) => a.getAttribute("href")), ["https://shop.example/staff"]);
  for (const a of container.querySelectorAll<HTMLAnchorElement>(".chat-msg a")) {
    assert.equal(a.textContent, a.getAttribute("href"));
    assert.equal(a.target, "_blank");
    assert.equal(a.rel, "noopener");
  }
  assert.ok(shown().includes(answer), "the message text itself is unchanged");
});

test("the human button shows the contact prompt, then switches to a person", async () => {
  reply("POST", "/chat/handoff", () => json({ mode: "ai", prompt: "Could you share a phone number?" }));
  reply("POST", "/chat/handoff", () => json({ mode: "human" }));
  await mount();
  await openChat();

  const humanBtn1 = container.querySelector<HTMLButtonElement>(".chat-human");
  assert.ok(humanBtn1);
  await act(async () => humanBtn1.click());
  await settle();
  const handoffs = requests.filter((r) => r.path === "/chat/handoff");
  assert.equal(handoffs.length, 1);
  assert.deepEqual(Object.keys(handoffs[0].body ?? {}).sort(), ["locale", "sessionId"]);
  assert.ok(shown().includes("Could you share a phone number?"));

  const humanBtn2 = container.querySelector<HTMLButtonElement>(".chat-human");
  assert.ok(humanBtn2);
  await act(async () => humanBtn2.click());
  await settle();
  assert.ok(shown().includes("Agent joined"));
  assert.equal(saved().mode, "human");
  assert.equal(container.querySelector(".chat-human"), null);
});

test("a conversation saved by another tab shows up through the storage event", async () => {
  reply("POST", "/chat", () => text("Hi!"));
  await mount();
  await openChat();
  await submit("Hello");

  const other = saved();
  other.msgs.push({ role: "user", content: "Sent from the other tab", turnId: "other", at: Date.now() });
  other.rev = (other.rev ?? 0) + 1;
  localStorage.setItem(KEY, JSON.stringify(other));
  await act(async () => window.dispatchEvent(new StorageEvent("storage", { key: KEY })));
  await settle();
  assert.equal(shown().at(-1), "Sent from the other tab");
});

test("preset strings work without passing strings prop, enableHandoff hides button, and hidden clears open state", async () => {
  reply("POST", "/chat", () => text("你好！"));
  await act(async () => {
    root.render(createElement(ChatWidget, {
      apiUrl: API,
      locale: "zh",
      assistantName: "演示客服",
      storageKey: KEY,
      enableHandoff: false,
    }));
  });
  await settle();
  await openChat();
  assert.equal(container.querySelector(".chat-human"), null);
  assert.equal(container.querySelector("#chat-title")?.textContent, "演示客服");
  assert.ok(document.body.classList.contains("chat-open"));

  await submit("在吗");
  assert.ok(shown().includes("你好！"));

  // Switching to hidden removes launcher/panel, cleans up body.chat-open, closes SSE, and resets open state.
  await act(async () => {
    root.render(createElement(ChatWidget, {
      apiUrl: API,
      locale: "zh",
      assistantName: "演示客服",
      storageKey: KEY,
      hidden: true,
    }));
  });
  await settle();
  assert.equal(container.querySelector(".chat-panel"), null);
  assert.equal(container.querySelector(".chat-fab"), null);
  assert.equal(document.body.classList.contains("chat-open"), false);
  assert.equal(FakeEventSource.instances.every((es) => es.closed), true);

  // Unhiding stays closed instead of automatically popping open.
  await act(async () => {
    root.render(createElement(ChatWidget, {
      apiUrl: API,
      locale: "zh",
      assistantName: "演示客服",
      storageKey: KEY,
      hidden: false,
    }));
  });
  await settle();
  assert.equal(container.querySelector<HTMLElement>("#chat-panel")?.hidden, true);
});

test("409 chat_handoff_unavailable displays configurable humanUnavailable notice and hides handoff button for the session", async () => {
  reply("POST", "/chat/handoff", () => json({ error: "Human support is not configured", code: "chat_handoff_unavailable" }, 409));
  await act(async () => {
    root.render(createElement(ChatWidget, {
      apiUrl: API,
      locale: "zh",
      storageKey: KEY,
    }));
  });
  await settle();
  await openChat();
  const zhHuman = container.querySelector<HTMLButtonElement>(".chat-human");
  assert.ok(zhHuman, "handoff button should be visible before 409");

  await act(async () => zhHuman.click());
  await settle();
  assert.ok(shown().some((line) => line.includes("暂不支持在线转人工")), `expected zh humanUnavailable notice, got: ${JSON.stringify(shown())}`);
  assert.equal(container.querySelector(".chat-human"), null, "handoff button must be hidden after chat_handoff_unavailable");

  // Built-in English preset in a fresh mounted instance.
  await act(async () => root.unmount());
  localStorage.clear();
  root = createRoot(container);
  reply("POST", "/chat/handoff", () => json({ error: "Human support is not configured", code: "chat_handoff_unavailable" }, 409));
  await act(async () => {
    root.render(createElement(ChatWidget, {
      apiUrl: API,
      locale: "en",
      storageKey: `${KEY}-en`,
    }));
  });
  await settle();
  await openChat();
  const enHuman = container.querySelector<HTMLButtonElement>(".chat-human");
  assert.ok(enHuman);
  await act(async () => enHuman.click());
  await settle();
  assert.ok(shown().includes("Human support is not available in chat."));
  assert.equal(container.querySelector(".chat-human"), null);

  // Custom humanUnavailable override in a fresh mounted instance.
  await act(async () => root.unmount());
  localStorage.clear();
  root = createRoot(container);
  reply("POST", "/chat/handoff", () => json({ error: "Human support is not configured", code: "chat_handoff_unavailable" }, 409));
  await act(async () => {
    root.render(createElement(ChatWidget, {
      apiUrl: API,
      locale: "en",
      storageKey: `${KEY}-custom`,
      strings: { humanUnavailable: "AI-only chat; email help@example.com." },
    }));
  });
  await settle();
  await openChat();
  const customHuman = container.querySelector<HTMLButtonElement>(".chat-human");
  assert.ok(customHuman);
  await act(async () => customHuman.click());
  await settle();
  assert.ok(shown().includes("AI-only chat; email help@example.com."));
  assert.equal(container.querySelector(".chat-human"), null);
});

test("ChatWidget loads GET /chat/config for actions and enableHandoff while keeping explicit React actions compatible", async () => {
  reply("GET", "/chat/config", () =>
    json({
      enableHandoff: false,
      locales: ["zh", "en"],
      actions: [
        {
          name: "confirm-installation",
          label: { zh: "确认安装", en: "Confirm installation" },
          message: { zh: "确认提交安装单", en: "Confirm installation order" },
        },
      ],
    }),
  );
  reply(
    "POST",
    "/chat",
    () =>
      new NativeResponse("请核对安装信息后确认。", {
        status: 200,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "X-Chat-Action": "confirm-installation",
        },
      }),
  );
  reply("POST", "/chat", () => text("已收到您的安装申请。"));

  await mount({ locale: "zh", storageKey: `${KEY}-cfg` });
  await openChat();

  // Server config enableHandoff: false hides the human button when prop is omitted.
  assert.equal(container.querySelector(".chat-human"), null);

  await submit("我要安装宽带");
  const actionBtn = container.querySelector<HTMLButtonElement>(".chat-confirm");
  assert.ok(actionBtn, "server-defined action button should render under reply with X-Chat-Action");
  assert.equal(actionBtn.textContent, "确认安装");

  await act(async () => actionBtn.click());
  await settle();
  assert.equal(chatPosts().at(-1)?.body?.messages.at(-1)?.content, "确认提交安装单");
  assert.ok(shown().includes("已收到您的安装申请。"));
  assert.equal(container.querySelector(".chat-confirm"), null);

  // Explicit React actions prop overrides server definition and preserves custom className/storageFlag.
  await act(async () => root.unmount());
  localStorage.clear();
  root = createRoot(container);
  reply("GET", "/chat/config", () =>
    json({
      enableHandoff: true,
      locales: ["en"],
      actions: [
        {
          name: "confirm-installation",
          label: { en: "Server Label" },
          message: { en: "Server Message" },
        },
      ],
    }),
  );
  reply(
    "POST",
    "/chat",
    () =>
      new NativeResponse("Review your order.", {
        status: 200,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "X-Chat-Action": "confirm-installation",
        },
      }),
  );
  reply("POST", "/chat", () => text("Submitted."));

  await mount({
    locale: "en",
    storageKey: `${KEY}-react-override`,
    actions: {
      "confirm-installation": {
        label: "Confirm Now",
        message: "Confirm Order",
        className: "btn btn-primary btn-sm",
        storageFlag: "confirmInstallation",
      },
    },
  });
  await openChat();
  await submit("Install at Tower A");

  const reactBtn = container.querySelector<HTMLButtonElement>(".chat-confirm");
  assert.ok(reactBtn);
  assert.equal(reactBtn.textContent, "Confirm Now");
  assert.ok(reactBtn.classList.contains("btn-primary"));
  const storedOverride = JSON.parse(localStorage.getItem(`${KEY}-react-override`) ?? "null") as {
    msgs: Array<Record<string, unknown>>;
  };
  assert.equal(storedOverride.msgs.at(-1)?.confirmInstallation, true);

  await act(async () => reactBtn.click());
  await settle();
  assert.equal(chatPosts().at(-1)?.body?.messages.at(-1)?.content, "Confirm Order");
});

test("changing the storage key or API keeps the previous conversation out of the new widget", async () => {
  reply("POST", "/chat", () => text("Private reply"));
  await mount();
  await openChat();
  await submit("Private question");
  const old = saved();
  const stream = FakeEventSource.instances.at(-1)!;
  await mount({ apiUrl: "https://other.example", storageKey: "other" });
  assert.equal(stream.closed, true);
  assert.equal(FakeEventSource.instances.length, 1);
  assert.ok(!container.textContent?.includes("Private reply"));
  await mount({ apiUrl: "https://other.example" });
  await openChat();
  assert.ok(!container.textContent?.includes("Private reply"));
  assert.equal(FakeEventSource.instances.length, 1);
  assert.equal(saved().sessionId, old.sessionId);
});

test("chat and handoff match a regional language to a supported locale", async () => {
  reply("GET", "/chat/config", () => json({ locales: ["zh", "en"] }));
  reply("POST", "/chat", () => text("OK"));
  reply("POST", "/chat/handoff", () => json({ mode: "human" }));
  await mount({ apiUrl: "/", locale: "en-US" });
  await openChat();
  await submit("Help");
  await act(async () => container.querySelector<HTMLButtonElement>(".chat-human")!.click());
  await settle();
  assert.deepEqual(requests.filter(r => r.method === "POST").map(r => r.body?.locale), ["en", "en"]);
});

test("reopens a terminally closed stream at the last staff reply and cancels retries on hide", async (t) => {
  reply("POST", "/chat", () => json({ mode: "human" }));
  await mount();
  await openChat();
  await submit("Help");
  const first = FakeEventSource.instances.at(-1)!;
  await act(async () => first.emit("message", { content: "Hello" }, "17"));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  first.readyState = 0;
  first.emit("error", null);
  t.mock.timers.tick(60_000);
  assert.equal(FakeEventSource.instances.length, 1);
  first.readyState = FakeEventSource.CLOSED;
  first.emit("error", null);
  t.mock.timers.tick(60_000);
  assert.equal(FakeEventSource.instances.length, 2);
  const second = FakeEventSource.instances.at(-1)!;
  assert.match(second.url, /events\?after=17$/);
  second.readyState = FakeEventSource.CLOSED;
  second.emit("error", null);
  await act(async () => root.render(createElement(ChatWidget, { apiUrl: API, storageKey: KEY, hidden: true })));
  t.mock.timers.tick(60_000);
  assert.equal(FakeEventSource.instances.length, 2);
});

test("recognizes JSON responses regardless of media type casing", async () => {
  reply("POST", "/chat", () => new NativeResponse('{"mode":"human"}', { headers: { "Content-Type": "Application/JSON; charset=utf-8" } }));
  await mount();
  await openChat();
  await submit("Help");
  assert.equal(saved().mode, "human");
});

test("creates secure UUIDv4 identifiers without crypto.randomUUID", async () => {
  const original = Object.getOwnPropertyDescriptor(crypto, "randomUUID");
  Object.defineProperty(crypto, "randomUUID", { configurable: true, value: undefined });
  try {
    reply("POST", "/chat", () => text("Hello"));
    await mount();
    await openChat();
    await submit("Help");
    const body = chatPosts()[0]?.body;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    assert.match(body?.sessionId, uuid);
    assert.match(body?.clientMessageId, uuid);
    assert.notEqual(body?.sessionId, body?.clientMessageId);
  } finally {
    if (original) Object.defineProperty(crypto, "randomUUID", original);
    else Reflect.deleteProperty(crypto, "randomUUID");
  }
});

test("a slow config stops delaying the first message but still updates later requests and controls", async (t) => {
  let respond!: (response: Response) => void;
  const send = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    if (!String(url).endsWith("/chat/config")) return send(url, init);
    return new Promise<Response>((resolve, reject) => {
      respond = resolve;
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  };
  reply("POST", "/chat", () => text("First"));
  reply("POST", "/chat", () => text("Second"));
  let locate!: () => void;
  Object.defineProperty(navigator, "geolocation", {
    configurable: true,
    value: {
      getCurrentPosition(success: PositionCallback) {
        locate = () => success({ coords: { latitude: 11.55, longitude: 104.92, accuracy: 20 }, timestamp: Date.now() } as GeolocationPosition);
      },
    },
  });
  t.after(() => { Reflect.deleteProperty(navigator, "geolocation"); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await act(async () => root.render(createElement(ChatWidget, { apiUrl: API, locale: "en-US", enableLocation: true, storageKey: KEY })));
  await act(async () => container.querySelector<HTMLButtonElement>(".chat-fab-floating")!.click());
  await type("One");
  await act(async () => {
    container.querySelector(".chat-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  assert.equal(chatPosts().length, 0);
  await act(async () => t.mock.timers.tick(5000));
  t.mock.timers.reset();
  await settle();
  assert.equal(chatPosts()[0]?.body?.locale, "en-US");
  assert.ok(container.querySelector(".chat-human"));
  await act(async () => container.querySelector<HTMLButtonElement>(".chat-location")!.click());
  await act(async () => respond(json({ locales: ["en"], enableHandoff: false })));
  await settle();
  assert.ok(!container.querySelector(".chat-human"));
  await act(async () => locate());
  await settle();
  assert.equal(chatPosts()[1]?.body?.locale, "en");
});

test("reopening the window while a send is in flight does not duplicate the question or reply", async () => {
  let resolvePost!: (response: Response) => void;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = (url, init = {}) => {
    const method = init.method ?? "GET";
    const path = new URL(String(url), API).pathname;
    if (method === "POST" && path === "/chat") {
      requests.push({ method, path, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
      return new Promise<Response>((resolve) => { resolvePost = resolve; });
    }
    return baseFetch(url, init);
  };

  localStorage.setItem(KEY, JSON.stringify({
    apiUrl: API,
    sessionId: "00000000-0000-4000-8000-000000000055",
    mode: "ai",
    started: true,
    msgs: [
      { role: "user", content: "Hello", at: Date.now() - 1000, turnId: "t0" },
      { role: "assistant", content: "Hi there!", at: Date.now() - 500, turnId: "t0" },
    ],
  }));

  reply("GET", "/chat/:id/messages", () =>
    json({
      mode: "ai",
      hasEverHuman: false,
      messages: [
        { id: 1, role: "user", content: "Hello", at: Date.now() - 1000 },
        { id: 2, role: "assistant", content: "Hi there!", at: Date.now() - 500 },
      ],
    }),
  );
  reply("GET", "/chat/:id/messages", () =>
    json({
      mode: "ai",
      hasEverHuman: false,
      messages: [
        { id: 1, role: "user", content: "Hello", at: Date.now() - 1000 },
        { id: 2, role: "assistant", content: "Hi there!", at: Date.now() - 500 },
        { id: 3, role: "user", content: "Is my order shipped?", at: Date.now() },
        { id: 4, role: "assistant", content: "Yes, it shipped today.", at: Date.now() },
      ],
    }),
  );

  await mount();
  await openChat();
  await type("Is my order shipped?");
  const form = container.querySelector<HTMLFormElement>(".chat-form");
  assert.ok(form);
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();

  // Close and reopen while POST /chat is still in flight; GET /messages returns the stored turn.
  const closeBtn = container.querySelector<HTMLButtonElement>(".chat-x");
  assert.ok(closeBtn);
  await act(async () => closeBtn.click());
  await openChat();

  await act(async () => resolvePost(text("Yes, it shipped today.")));
  await settle();

  assert.deepEqual(
    saved().msgs.map((m) => [m.role, m.content]),
    [
      ["user", "Hello"],
      ["assistant", "Hi there!"],
      ["user", "Is my order shipped?"],
      ["assistant", "Yes, it shipped today."],
    ],
  );
  assert.equal(shown().filter((line) => line === "Is my order shipped?").length, 1);
  assert.equal(shown().filter((line) => line === "Yes, it shipped today.").length, 1);
});

test("reopening after a lost first response loads the server history", async () => {
  reply("POST", "/chat", () => { throw new TypeError("network down"); });
  reply("GET", "/chat/:id/messages", () =>
    json({
      mode: "ai",
      hasEverHuman: false,
      messages: [
        { id: 1, role: "user", content: "First question", at: Date.now() },
        { id: 2, role: "assistant", content: "First answer", at: Date.now() },
      ],
    }),
  );

  await mount();
  await openChat();
  await submit("First question");
  assert.equal(saved().started, false);

  // Remount as if the page was reopened, then open the chat window.
  await act(async () => root.unmount());
  root = createRoot(container);
  await mount();
  await openChat();

  assert.ok(requests.some((r) => r.method === "GET" && r.path.endsWith("/messages")));
  assert.equal(saved().started, true);
  assert.deepEqual(
    saved().msgs.map((m) => [m.role, m.content]),
    [
      ["user", "First question"],
      ["assistant", "First answer"],
    ],
  );
  assert.ok(shown().includes("First question"));
  assert.ok(shown().includes("First answer"));
});

test("a late /chat/config still shows the action button after reopening syncs history", async () => {
  let resolveConfig!: (response: Response) => void;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = (url, init = {}) => {
    if (String(url).endsWith("/chat/config")) {
      return new Promise<Response>((resolve, reject) => {
        resolveConfig = resolve;
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    return baseFetch(url, init);
  };

  localStorage.setItem(KEY, JSON.stringify({
    apiUrl: API,
    sessionId: "00000000-0000-4000-8000-000000000099",
    mode: "ai",
    started: true,
    msgs: [
      { role: "user", content: "Check ORD-1001", at: Date.now(), turnId: "t1" },
      { role: "assistant", content: "Order ORD-1001 shipped.", at: Date.now(), turnId: "t1", action: "confirm-delivery" },
    ],
  }));

  reply("GET", "/chat/:id/messages", () =>
    json({
      mode: "ai",
      hasEverHuman: false,
      messages: [
        { id: 1, role: "user", content: "Check ORD-1001", at: Date.now() },
        { id: 2, role: "assistant", content: "Order ORD-1001 shipped.", at: Date.now() },
      ],
    }),
  );

  await mount();
  await openChat();

  // /chat/config arrives after /messages has synced.
  await act(async () =>
    resolveConfig(json({
      enableHandoff: false,
      locales: ["en"],
      actions: [
        { name: "confirm-delivery", label: { en: "Confirm delivery" }, message: { en: "Confirmed" } },
      ],
    })),
  );
  await settle();

  const btn = container.querySelector<HTMLButtonElement>(".chat-confirm");
  assert.ok(btn, "action button must still render when /chat/config arrives after sync");
  assert.equal(btn.textContent, "Confirm delivery");
});

test("enableLocation follows /chat/config when omitted, lets explicit true or false win, and shows the button when config arrives late", async () => {
  // 1. Omitted prop follows server enableLocation: true, including when /chat/config arrives late.
  let resolveConfig!: (response: Response) => void;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = (url, init = {}) => {
    if (String(url).endsWith("/chat/config")) {
      return new Promise<Response>((resolve, reject) => {
        resolveConfig = resolve;
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    return baseFetch(url, init);
  };

  await mount({ storageKey: `${KEY}-loc-late` });
  await openChat();
  assert.equal(container.querySelector(".chat-location"), null, "location button stays hidden before server config enables it");

  await act(async () => resolveConfig(json({ enableLocation: true, locales: ["en"] })));
  await settle();
  assert.ok(container.querySelector(".chat-location"), "location button appears once late /chat/config enables it");

  // 2. Explicit enableLocation={false} overrides server enableLocation: true.
  globalThis.fetch = baseFetch;
  await act(async () => root.unmount());
  root = createRoot(container);
  reply("GET", "/chat/config", () => json({ enableLocation: true, locales: ["en"] }));
  await mount({ enableLocation: false, storageKey: `${KEY}-loc-off` });
  await openChat();
  assert.equal(container.querySelector(".chat-location"), null, "explicit enableLocation=false overrides server true");

  // 3. Explicit enableLocation={true} overrides server enableLocation: false.
  await act(async () => root.unmount());
  root = createRoot(container);
  reply("GET", "/chat/config", () => json({ enableLocation: false, locales: ["en"] }));
  await mount({ enableLocation: true, storageKey: `${KEY}-loc-on` });
  await openChat();
  assert.ok(container.querySelector(".chat-location"), "explicit enableLocation=true overrides server false");
});

test("in-flight send does not show duplicate user messages after reopening the window", async () => {
  const baseFetch = globalThis.fetch;
  let resolvePost!: (response: Response) => void;
  const installPendingPost = () => {
    globalThis.fetch = (url, init = {}) => {
      const method = init.method ?? "GET";
      const path = new URL(String(url), API).pathname;
      if (method === "POST" && path === "/chat") {
        requests.push({ method, path, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
        return new Promise<Response>((resolve) => { resolvePost = resolve; });
      }
      return baseFetch(url, init);
    };
  };

  // 1. Existing conversation: reopen while POST /chat is pending and server returns up to the question.
  installPendingPost();
  localStorage.setItem(KEY, JSON.stringify({
    apiUrl: API,
    sessionId: "00000000-0000-4000-8000-000000000061",
    mode: "ai",
    started: true,
    msgs: [
      { role: "user", content: "Hello", at: Date.now() - 1000, turnId: "t0" },
      { role: "assistant", content: "Hi!", at: Date.now() - 500, turnId: "t0" },
    ],
  }));
  reply("GET", "/chat/:id/messages", () =>
    json({
      mode: "ai",
      hasEverHuman: false,
      messages: [
        { id: 1, role: "user", content: "Hello", at: Date.now() - 1000 },
        { id: 2, role: "assistant", content: "Hi!", at: Date.now() - 500 },
      ],
    }),
  );
  reply("GET", "/chat/:id/messages", () =>
    json({
      mode: "ai",
      hasEverHuman: false,
      messages: [
        { id: 1, role: "user", content: "Hello", at: Date.now() - 1000 },
        { id: 2, role: "assistant", content: "Hi!", at: Date.now() - 500 },
        { id: 3, role: "user", content: "Is my order shipped?", at: Date.now() },
      ],
    }),
  );

  await mount();
  await openChat();
  await type("Is my order shipped?");
  await act(async () => {
    container.querySelector<HTMLFormElement>(".chat-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();

  await act(async () => container.querySelector<HTMLButtonElement>(".chat-x")!.click());
  await openChat();

  // While POST /chat is still pending, the question must appear only once (plus typing dots).
  assert.equal(shown().filter((line) => line === "Is my order shipped?").length, 1);

  await act(async () => resolvePost(text("Yes, shipped.")));
  await settle();
  assert.deepEqual(
    saved().msgs.map((m) => [m.role, m.content]),
    [
      ["user", "Hello"],
      ["assistant", "Hi!"],
      ["user", "Is my order shipped?"],
      ["assistant", "Yes, shipped."],
    ],
  );

  // 2. First message of a brand-new conversation: reopen while POST /chat is pending.
  await act(async () => root.unmount());
  localStorage.clear();
  root = createRoot(container);
  installPendingPost();
  reply("GET", "/chat/:id/messages", () =>
    json({
      mode: "ai",
      hasEverHuman: false,
      messages: [{ id: 1, role: "user", content: "First question", at: Date.now() }],
    }),
  );

  await mount();
  await openChat();
  await type("First question");
  await act(async () => {
    container.querySelector<HTMLFormElement>(".chat-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();

  await act(async () => container.querySelector<HTMLButtonElement>(".chat-x")!.click());
  await openChat();

  assert.equal(shown().filter((line) => line === "First question").length, 1);

  await act(async () => resolvePost(text("First answer")));
  await settle();
  assert.deepEqual(
    saved().msgs.map((m) => [m.role, m.content]),
    [
      ["user", "First question"],
      ["assistant", "First answer"],
    ],
  );
});

test("reopening while resending the same text keeps server order after a prior 502 or lost first response", async () => {
  const baseFetch = globalThis.fetch;
  let resolvePost!: (response: Response) => void;
  const installPendingPost = () => {
    globalThis.fetch = (url, init = {}) => {
      const method = init.method ?? "GET";
      const path = new URL(String(url), API).pathname;
      if (method === "POST" && path === "/chat") {
        requests.push({ method, path, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
        return new Promise<Response>((resolve) => { resolvePost = resolve; });
      }
      return baseFetch(url, init);
    };
  };

  // Case A: prior 502 stored the user message on the server; customer resends same text and reopens mid-flight.
  installPendingPost();
  reply("GET", "/chat/:id/messages", () =>
    json({
      mode: "ai",
      hasEverHuman: false,
      messages: [
        { id: 1, role: "user", content: "Same question", at: Date.now() - 1000 },
        { id: 2, role: "user", content: "Same question", at: Date.now() },
      ],
    }),
  );

  await mount();
  await openChat();
  await type("Same question");
  await act(async () => {
    container.querySelector<HTMLFormElement>(".chat-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
  await act(async () => container.querySelector<HTMLButtonElement>(".chat-x")!.click());
  await openChat();
  assert.equal(shown().filter((line) => line === "Same question").length, 2);

  await act(async () => resolvePost(text("New answer")));
  await settle();
  assert.deepEqual(
    saved().msgs.map((m) => [m.role, m.content]),
    [
      ["user", "Same question"],
      ["user", "Same question"],
      ["assistant", "New answer"],
    ],
  );

  // Case B: lost first response stored [Q, Old answer]; customer resends same text and reopens mid-flight (server has [Q, Old answer, Q]).
  await act(async () => root.unmount());
  localStorage.clear();
  root = createRoot(container);
  installPendingPost();
  reply("GET", "/chat/:id/messages", () =>
    json({
      mode: "ai",
      hasEverHuman: false,
      messages: [
        { id: 1, role: "user", content: "Same question", at: Date.now() - 2000 },
        { id: 2, role: "assistant", content: "Old answer", at: Date.now() - 1500 },
        { id: 3, role: "user", content: "Same question", at: Date.now() },
      ],
    }),
  );

  await mount();
  await openChat();
  await type("Same question");
  await act(async () => {
    container.querySelector<HTMLFormElement>(".chat-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
  await act(async () => container.querySelector<HTMLButtonElement>(".chat-x")!.click());
  await openChat();
  assert.equal(shown().filter((line) => line === "Same question").length, 2);

  await act(async () => resolvePost(text("New answer")));
  await settle();
  assert.deepEqual(
    saved().msgs.map((m) => [m.role, m.content]),
    [
      ["user", "Same question"],
      ["assistant", "Old answer"],
      ["user", "Same question"],
      ["assistant", "New answer"],
    ],
  );

  // Case C: lost first response stored [Q, Old answer]; reopen happens before the resent Q lands on the server.
  await act(async () => root.unmount());
  localStorage.clear();
  root = createRoot(container);
  installPendingPost();
  reply("GET", "/chat/:id/messages", () =>
    json({
      mode: "ai",
      hasEverHuman: false,
      messages: [
        { id: 1, role: "user", content: "Same question", at: Date.now() - 2000 },
        { id: 2, role: "assistant", content: "Old answer", at: Date.now() - 1500 },
      ],
    }),
  );

  await mount();
  await openChat();
  await type("Same question");
  await act(async () => {
    container.querySelector<HTMLFormElement>(".chat-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
  await act(async () => container.querySelector<HTMLButtonElement>(".chat-x")!.click());
  await openChat();

  await act(async () => resolvePost(text("New answer")));
  await settle();
  assert.deepEqual(
    saved().msgs.map((m) => [m.role, m.content]),
    [
      ["user", "Same question"],
      ["assistant", "Old answer"],
      ["user", "Same question"],
      ["assistant", "New answer"],
    ],
  );
});
