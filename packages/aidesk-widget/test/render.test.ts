import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatWidget, type ChatStrings, type ChatWidgetProps } from "../dist/index.js";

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
  sendLocation: "Share location",
  myLocation: "My pin",
  locating: "Finding pin",
  locationDenied: "Denied",
  locationTimeout: "Timed out",
  locationUnavailable: "Unavailable",
  locationUnsupported: "Unsupported",
};

test("ChatWidget renders strings from props, expected class names, header slot, and optional location", () => {
  const withLocation = renderToStaticMarkup(
    createElement(ChatWidget, {
      apiUrl: "https://example.invalid/api",
      locale: "en",
      strings,
      storageKey: "acme-chat",
      enableLocation: true,
      actions: { "confirm-order": { label: "Confirm order" } },
      children: (headerLauncher) => createElement("header", { className: "site-header" }, headerLauncher),
    }),
  );

  for (const text of [
    "Open support",
    "Close support",
    "Acme Assistant",
    "Always ready",
    "Hello from Acme.",
    "Ask a question",
    "Send message",
    "Sample disclaimer",
    "Human agent",
    "Share location",
  ]) {
    assert.ok(withLocation.includes(text), `missing prop string: ${text}`);
  }
  for (const cls of [
    'class="site-header"',
    'class="chat-fab"',
    'class="chat-fab chat-fab-floating"',
    'class="chat-panel"',
    'class="chat-head"',
    'class="chat-log"',
    'class="chat-msg bot"',
    'class="chat-human"',
    'class="chat-x"',
    'class="chat-location"',
    'class="chat-form"',
    'class="chat-send"',
    'class="chat-note"',
  ]) {
    assert.ok(withLocation.includes(cls), `missing class: ${cls}`);
  }

  const withoutLocation = renderToStaticMarkup(
    createElement(ChatWidget, {
      apiUrl: "https://example.invalid/api",
      locale: "en",
      strings,
      enableLocation: false,
    }),
  );
  assert.ok(!withoutLocation.includes('class="chat-location"'), "location button should be omitted when enableLocation is false");

  const css = readFileSync(new URL("../dist/styles.css", import.meta.url), "utf8");
  assert.ok(css.includes(".chat-panel") && css.includes("var(--chat-"), "dist/styles.css should ship widget rules using --chat-* variables");
});

test("ChatWidget uses built-in en/zh presets with assistantName, supports Partial strings, enableHandoff, and hidden", () => {
  const enDefault = renderToStaticMarkup(
    createElement(ChatWidget, {
      apiUrl: "https://example.invalid/api",
      locale: "en",
      assistantName: "Nova Desk",
    }),
  );
  assert.ok(enDefault.includes("Nova Desk"));
  assert.ok(enDefault.includes("Hello! I&#x27;m Nova Desk.") || enDefault.includes("Nova Desk"));
  assert.ok(enDefault.includes('class="chat-human"'));

  const zhDefault = renderToStaticMarkup(
    createElement(ChatWidget, {
      apiUrl: "https://example.invalid/api",
      locale: "zh-CN",
      assistantName: "小助手",
      strings: { sub: "自定义副标题" },
      enableHandoff: false,
    }),
  );
  assert.ok(zhDefault.includes("小助手"));
  assert.ok(zhDefault.includes("自定义副标题"));
  assert.ok(zhDefault.includes("输入您的问题…"));
  assert.ok(!zhDefault.includes('class="chat-human"'), "human button should be hidden when enableHandoff is false");

  const hiddenMarkup = renderToStaticMarkup(
    createElement(ChatWidget, {
      apiUrl: "https://example.invalid/api",
      locale: "en",
      hidden: true,
      children: (headerLauncher) => createElement("main", { className: "site-main" }, headerLauncher, "Page body"),
    }),
  );
  assert.ok(hiddenMarkup.includes("Page body"), "children must stay mounted when hidden is true");
  assert.ok(!hiddenMarkup.includes('class="chat-fab'), "launchers must be hidden when hidden is true");
  assert.ok(!hiddenMarkup.includes('class="chat-panel"'), "panel must be hidden when hidden is true");
});

type AnyElement = ReactElement<{ className?: string; onClick?: () => Promise<void> | void; children?: unknown }>;

function findElement(node: unknown, predicate: (el: AnyElement) => boolean): AnyElement | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as AnyElement;
  if (predicate(el)) return el;
  return el.props?.children ? findElement(el.props.children, predicate) : null;
}

test("ChatWidget accepts only tel/https/http/mailto telHref schemes and falls back to default tel link", async () => {
  const states: unknown[] = [];
  const refs: { current: unknown }[] = [];
  let stateIndex = 0;
  let refIndex = 0;
  const resetHooks = () => {
    states.length = 0;
    refs.length = 0;
  };
  const reactHarness = {
    useState(initial: unknown) {
      const idx = stateIndex++;
      if (!(idx in states)) states[idx] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [
        states[idx],
        (next: unknown) => {
          states[idx] = typeof next === "function" ? (next as (prev: unknown) => unknown)(states[idx]) : next;
        },
      ];
    },
    useRef(initial: unknown) {
      const idx = refIndex++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useCallback<T>(fn: T): T {
      return fn;
    },
    useEffect() {},
    useSyncExternalStore<T>(_sub: unknown, _get: unknown, getServer: () => T): T {
      return getServer();
    },
  };
  const testGlobals = globalThis as Record<string, unknown>;
  testGlobals.__chatWidgetTestReact = reactHarness;

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react" && context.parentURL?.includes("?test-hooks")) {
        return { url: "chat-widget-test:react", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "chat-widget-test:react") {
        return {
          format: "module",
          source: `
            const h = globalThis.__chatWidgetTestReact;
            export const useState = (...a) => h.useState(...a);
            export const useRef = (...a) => h.useRef(...a);
            export const useCallback = (...a) => h.useCallback(...a);
            export const useEffect = (...a) => h.useEffect(...a);
            export const useSyncExternalStore = (...a) => h.useSyncExternalStore(...a);
          `,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("network down");
  };

  try {
    const modPath = "../dist/ChatWidget.js?test-hooks";
    const { ChatWidget: Widget } = (await import(modPath)) as {
      ChatWidget: (props: ChatWidgetProps) => ReactElement;
    };
    const InteractiveChatWidget = Widget({ apiUrl: "https://example.invalid/api" }).type as (props: ChatWidgetProps) => ReactElement;
    const phone = "+1 (555) 010-9999";
    const expectedFallback = "tel:+15550109999";
    const errorStrings = { ...strings, humanError: `Please call ${phone} for help.` };

    const renderErrorMarkup = async (telHref?: (p: string) => string) => {
      resetHooks();
      const props: ChatWidgetProps = {
        apiUrl: "https://example.invalid/api",
        locale: "en",
        strings: errorStrings,
        contact: { phone, ...(telHref ? { telHref } : {}) },
      };
      stateIndex = 0;
      refIndex = 0;
      const initialTree = InteractiveChatWidget(props);
      const humanBtn = findElement(initialTree, (el) => el.type === "button" && el.props?.className === "chat-human");
      assert.ok(humanBtn?.props?.onClick, "expected chat-human button with onClick handler");
      await humanBtn.props.onClick();

      stateIndex = 0;
      refIndex = 0;
      const errorTree = InteractiveChatWidget(props);
      return renderToStaticMarkup(errorTree);
    };

    const blockedCases = [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "  javascript:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "//evil.example/call",
      "/relative/path",
      "https:",
      "",
    ];
    for (const badHref of blockedCases) {
      const html = await renderErrorMarkup(() => badHref);
      assert.ok(!/href="[^"]*javascript:/i.test(html), `must not render javascript href for ${JSON.stringify(badHref)}: ${html}`);
      assert.ok(
        html.includes(`href="${expectedFallback}"`),
        `expected fallback href ${expectedFallback} for ${JSON.stringify(badHref)}, got: ${html}`,
      );
    }

    const allowedCases: [string, string][] = [
      ["tel:+15550109999", "tel:+15550109999"],
      ["TEL:+1-555-010-9999", "TEL:+1-555-010-9999"],
      ["https://example.invalid/call", "https://example.invalid/call"],
      ["HTTPS://example.invalid/call?src=chat", "HTTPS://example.invalid/call?src=chat"],
      ["http://example.invalid/call", "http://example.invalid/call"],
      ["HTTP://example.invalid/call", "HTTP://example.invalid/call"],
      ["mailto:help@example.invalid", "mailto:help@example.invalid"],
      ["MAILTO:help@example.invalid", "MAILTO:help@example.invalid"],
      ["  https://example.invalid/trimmed  ", "https://example.invalid/trimmed"],
    ];
    for (const [input, expected] of allowedCases) {
      const html = await renderErrorMarkup(() => input);
      assert.ok(
        html.includes(`href="${expected}"`),
        `expected allowed href ${expected} for ${JSON.stringify(input)}, got: ${html}`,
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
    delete testGlobals.__chatWidgetTestReact;
    hooks.deregister();
  }
});
