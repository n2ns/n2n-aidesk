import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import vm from "node:vm";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const NativeResponse = globalThis.Response;
GlobalRegistrator.register({ url: "https://host.example/" });

const bundlePath = new URL("../dist/chat-embed.js", import.meta.url);
const bundleCode = readFileSync(bundlePath, "utf8");

async function settle() {
  for (let i = 0; i < 8; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function executeBundle() {
  vm.runInThisContext(bundleCode, { filename: "chat-embed.js" });
}

beforeEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
  delete window.N2nChat;
  globalThis.fetch = async () =>
    new NativeResponse("Hello from embed API", {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
});

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  delete window.N2nChat;
});

test("auto-mounts from script data-api-url and data-locale inside an isolated Shadow DOM", async () => {
  const script = document.createElement("script");
  script.setAttribute("data-api-url", "https://api.example.com");
  script.setAttribute("data-locale", "zh");
  script.setAttribute("data-assistant-name", "嵌入客服");
  script.setAttribute("data-enable-handoff", "false");
  document.body.append(script);

  executeBundle();
  await settle();

  assert.equal(typeof window.N2nChat?.mount, "function");
  assert.equal(script.getAttribute("data-n2n-chat-mounted"), "true");

  const host = document.body.querySelector("[data-n2n-chat-host]");
  assert.ok(host, "expected shadow host element to be appended to document.body");
  assert.ok(host.shadowRoot, "expected open shadowRoot on host element");

  // Verify styles live strictly inside Shadow DOM and never leak into the host page.
  assert.equal(document.head.querySelectorAll("style").length, 0, "no <style> should be added to document.head");
  assert.equal(document.body.querySelectorAll("style").length, 0, "no <style> should be added to document.body");
  const shadowStyle = host.shadowRoot.querySelector("style");
  assert.ok(shadowStyle?.textContent?.includes(".chat-panel"), "widget CSS should live inside Shadow DOM");
  assert.ok(shadowStyle?.textContent?.includes(":host{all:initial"), "shadow host should isolate inherited styles");

  // Verify rendered widget inside Shadow DOM uses data-* attributes.
  assert.equal(host.shadowRoot.querySelector("#chat-title")?.textContent, "嵌入客服");
  assert.equal(host.shadowRoot.querySelector(".chat-human"), null, "data-enable-handoff=false should hide human button");
  assert.equal(document.querySelector("#chat-panel"), null, "panel must not exist in light DOM");
});

test("manual window.N2nChat.mount supports theme, update, interaction, and clean unmount", async () => {
  executeBundle();
  await settle();

  assert.equal(document.body.querySelector("[data-n2n-chat-host]"), null, "should not auto-mount without data-api-url");
  assert.equal(typeof window.N2nChat?.mount, "function");

  const customTarget = document.createElement("div");
  document.body.append(customTarget);

  const handle = window.N2nChat.mount({
    apiUrl: "https://api.example.com",
    locale: "en",
    assistantName: "Manual Bot",
    storageKey: "manual-embed-test",
    target: customTarget,
    theme: { "--chat-accent": "#2563eb" },
  });
  await settle();

  assert.equal(handle.host.parentElement, customTarget);
  assert.equal(document.head.querySelectorAll("style").length, 0);
  const styleText = handle.shadowRoot.querySelector("style")?.textContent ?? "";
  assert.ok(styleText.includes("--chat-accent:#2563eb;"), "theme variables should be scoped to :host inside Shadow DOM");
  assert.equal(handle.shadowRoot.querySelector("#chat-title")?.textContent, "Manual Bot");

  // Open chat inside Shadow DOM and verify panel becomes visible.
  const fab = handle.shadowRoot.querySelector(".chat-fab-floating");
  assert.ok(fab);
  fab.click();
  await settle();
  const panel = handle.shadowRoot.querySelector("#chat-panel");
  assert.equal(panel?.hidden, false);

  // Update props dynamically via handle.update().
  handle.update({ assistantName: "Updated Bot", hidden: true });
  await settle();
  assert.equal(handle.shadowRoot.querySelector("#chat-panel"), null);

  // Unmount removes host cleanly.
  handle.unmount();
  await settle();
  assert.equal(customTarget.querySelector("[data-n2n-chat-host]"), null);
});

test("rejects CSS injection in theme keys/values and ships self-contained declarations", async () => {
  executeBundle();
  await settle();

  const handle = window.N2nChat.mount({
    apiUrl: "https://api.example.com",
    locale: "en",
    theme: {
      "--chat-accent": "#0f766e",
      "--a:0} .chat-panel{display:none!important} :host{--b": "1",
      "--chat-bg": "red /* comment",
      "--chat-border": "blue\n}",
    },
  });
  await settle();

  const styleText = handle.shadowRoot.querySelector("style")?.textContent ?? "";
  assert.ok(styleText.includes("--chat-accent:#0f766e;"));
  assert.ok(!styleText.includes("display:none!important"), "malicious theme key must be dropped");
  assert.ok(!styleText.includes("/* comment"), "theme value with CSS comment must be dropped");
  assert.ok(!styleText.includes("--chat-border:blue"), "theme value with newline/brace must be dropped");
  handle.unmount();

  const dts = readFileSync(new URL("../dist/types.d.ts", import.meta.url), "utf8");
  assert.ok(!dts.includes("@n2ns/chat-widget"), "published .d.ts must not reference devDependency @n2ns/chat-widget");
  assert.ok(!dts.includes("export declare function mount"), "IIFE bundle must not declare non-existent ESM function export");
  assert.ok(dts.includes("interface Window") && dts.includes("N2nChat?: N2nChatGlobal"));
});
