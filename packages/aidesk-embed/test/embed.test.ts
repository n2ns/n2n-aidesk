import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import vm from "node:vm";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ChatEmbedOptions, MountedChat } from "../dist/esm.js";

const NativeResponse = globalThis.Response;
GlobalRegistrator.register({ url: "https://host.example/" });

const bundlePath = new URL("../dist/aidesk-embed.js", import.meta.url);
const bundleCode = readFileSync(bundlePath, "utf8");
const stateSym = Symbol.for("@n2ns/aidesk-embed/state");

async function settle() {
  for (let i = 0; i < 8; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// The shadow root's CSS, however it was attached: an adopted style sheet (the default) or the fallback <style>.
// Whitespace is removed, so the text reads the same from either source.
function shadowCss(root: ShadowRoot): string {
  const inline = root.querySelector("style")?.textContent;
  const text = inline ?? root.adoptedStyleSheets.flatMap((sheet) => [...sheet.cssRules].map((rule) => rule.cssText)).join("\n");
  return text.replace(/\s+/g, "");
}

function executeBundle() {
  vm.runInThisContext(bundleCode, { filename: "aidesk-embed.js" });
}

beforeEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
  delete window.N2nAidesk;
  delete (globalThis as Record<PropertyKey, unknown>)[stateSym];
  globalThis.fetch = async () =>
    new NativeResponse("Hello from embed API", {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
});

afterEach(() => {
  window.N2nAidesk?.auto?.unmount();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  delete window.N2nAidesk;
  delete (globalThis as Record<PropertyKey, unknown>)[stateSym];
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

  assert.equal(typeof window.N2nAidesk?.mount, "function");
  assert.equal(script.getAttribute("data-n2n-aidesk-mounted"), "true");

  const host = document.body.querySelector("[data-n2n-aidesk-host]");
  assert.ok(host, "expected shadow host element to be appended to document.body");
  assert.ok(host.shadowRoot, "expected open shadowRoot on host element");

  // Verify styles live strictly inside Shadow DOM and never leak into the host page.
  assert.equal(document.head.querySelectorAll("style").length, 0, "no <style> should be added to document.head");
  assert.equal(document.body.querySelectorAll("style").length, 0, "no <style> should be added to document.body");
  const shadowStyle = shadowCss(host.shadowRoot);
  assert.ok(shadowStyle.includes(".chat-panel"), "widget CSS should live inside Shadow DOM");
  assert.ok(shadowStyle.includes(":host{all:initial"), "shadow host should isolate inherited styles");

  // Verify rendered widget inside Shadow DOM uses data-* attributes.
  assert.equal(host.shadowRoot.querySelector("#chat-title")?.textContent, "嵌入客服");
  assert.equal(host.shadowRoot.querySelector(".chat-human"), null, "data-enable-handoff=false should hide human button");
  assert.equal(document.querySelector("#chat-panel"), null, "panel must not exist in light DOM");
});

test("manual window.N2nAidesk.mount supports theme, update, interaction, and clean unmount", async () => {
  executeBundle();
  await settle();

  assert.equal(document.body.querySelector("[data-n2n-aidesk-host]"), null, "should not auto-mount without data-api-url");
  assert.equal(typeof window.N2nAidesk?.mount, "function");

  const customTarget = document.createElement("div");
  document.body.append(customTarget);

  const handle = window.N2nAidesk!.mount({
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
  const styleText = shadowCss(handle.shadowRoot);
  assert.ok(styleText.includes("--chat-accent:#2563eb;"), "theme variables should be scoped to :host inside Shadow DOM");
  assert.equal(handle.shadowRoot.querySelector("#chat-title")?.textContent, "Manual Bot");

  // Open chat inside Shadow DOM and verify panel becomes visible.
  const fab = handle.shadowRoot.querySelector<HTMLButtonElement>(".chat-fab-floating");
  assert.ok(fab);
  fab.click();
  await settle();
  const panel = handle.shadowRoot.querySelector<HTMLElement>("#chat-panel");
  assert.equal(panel?.hidden, false);

  // Update props dynamically via handle.update().
  handle.update({ assistantName: "Updated Bot", hidden: true });
  await settle();
  assert.equal(handle.shadowRoot.querySelector("#chat-panel"), null);

  // Unmount removes host cleanly.
  handle.unmount();
  await settle();
  assert.equal(customTarget.querySelector("[data-n2n-aidesk-host]"), null);
});

test("rejects CSS injection in theme keys/values and ships self-contained declarations", async () => {
  executeBundle();
  await settle();

  const handle = window.N2nAidesk!.mount({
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

  const styleText = shadowCss(handle.shadowRoot);
  assert.ok(styleText.includes("--chat-accent:#0f766e;"));
  assert.ok(!styleText.includes("display:none!important"), "malicious theme key must be dropped");
  assert.ok(!styleText.includes("/* comment"), "theme value with CSS comment must be dropped");
  assert.ok(!styleText.includes("--chat-border:blue"), "theme value with newline/brace must be dropped");
  handle.unmount();

  const typesDts = readFileSync(new URL("../dist/types.d.ts", import.meta.url), "utf8");
  const esmDts = readFileSync(new URL("../dist/esm.d.ts", import.meta.url), "utf8");
  const mountDts = readFileSync(new URL("../dist/mount.d.ts", import.meta.url), "utf8");
  for (const [name, content] of [["types.d.ts", typesDts], ["esm.d.ts", esmDts], ["mount.d.ts", mountDts]]) {
    assert.ok(!content.includes("@n2ns/aidesk-widget"), `published ${name} must not reference devDependency @n2ns/aidesk-widget`);
  }
  assert.ok(esmDts.includes("export { mount }"), "ESM declaration entry must re-export mount");
  assert.ok(mountDts.includes("export declare function mount("), "mount declaration must declare mount()");
  assert.ok(!mountDts.includes("getGlobalState") && !mountDts.includes("EmbedGlobalState"), "internal state helpers must not appear in mount.d.ts");
  assert.ok(typesDts.includes("interface Window") && typesDts.includes("N2nAidesk?: N2nAideskGlobal"));
});

test("prevents duplicate auto-mount, rejects duplicate active storageKey, and exposes window.N2nAidesk.auto", async () => {
  const script1 = document.createElement("script");
  script1.setAttribute("data-api-url", "https://api.example.com");
  script1.setAttribute("data-locale", "en");
  script1.setAttribute("data-hidden", "true");
  document.body.append(script1);

  executeBundle();
  await settle();

  assert.equal(document.body.querySelectorAll("[data-n2n-aidesk-host]").length, 1);
  assert.ok(window.N2nAidesk?.auto, "auto-mounted instance should be exposed on window.N2nAidesk.auto");
  assert.equal(window.N2nAidesk.auto.shadowRoot.querySelector("#chat-panel"), null);

  // Host can update the auto-mounted instance via window.N2nAidesk.auto.
  window.N2nAidesk.auto.update({ hidden: false });
  await settle();
  assert.ok(window.N2nAidesk.auto.shadowRoot.querySelector("#chat-panel"));

  // Executing the script a second time (even with a second script tag) must not create another auto-mounted instance.
  const script2 = document.createElement("script");
  script2.setAttribute("data-api-url", "https://api.example.com");
  script2.setAttribute("data-locale", "zh");
  document.body.append(script2);
  executeBundle();
  await settle();
  assert.equal(document.body.querySelectorAll("[data-n2n-aidesk-host]").length, 1);

  // Manual mount reusing the same storageKey ("chat-widget") must throw.
  assert.throws(
    () => window.N2nAidesk!.mount({ apiUrl: "https://api.example.com", locale: "en" }),
    /storageKey/i,
  );

  // Manual mount with a distinct storageKey succeeds.
  const second = window.N2nAidesk!.mount({
    apiUrl: "https://api.example.com",
    locale: "en",
    storageKey: "second-widget",
  });
  await settle();
  assert.equal(document.body.querySelectorAll("[data-n2n-aidesk-host]").length, 2);

  // Unmounting frees both storage keys and clears window.N2nAidesk.auto.
  window.N2nAidesk.auto.unmount();
  second.unmount();
  await settle();
  assert.equal(window.N2nAidesk.auto, undefined);
  const reMounted = window.N2nAidesk!.mount({ apiUrl: "https://api.example.com", locale: "en" });
  reMounted.unmount();
});

test("waits for DOMContentLoaded when document.readyState is loading and bundles a single React copy", async () => {
  const originalReadyState = Object.getOwnPropertyDescriptor(document, "readyState");
  Object.defineProperty(document, "readyState", { configurable: true, get: () => "loading" });
  try {
    const script = document.createElement("script");
    script.setAttribute("data-api-url", "https://api.example.com");
    script.setAttribute("data-locale", "en");
    document.body.append(script);

    executeBundle();
    await settle();
    assert.equal(document.body.querySelectorAll("[data-n2n-aidesk-host]").length, 0, "must not mount before DOMContentLoaded");

    document.dispatchEvent(new Event("DOMContentLoaded"));
    await settle();
    assert.equal(document.body.querySelectorAll("[data-n2n-aidesk-host]").length, 1, "must mount after DOMContentLoaded");
    assert.ok(window.N2nAidesk?.auto);
    window.N2nAidesk.auto.unmount();
  } finally {
    if (originalReadyState) Object.defineProperty(document, "readyState", originalReadyState);
    else delete (document as unknown as Record<string, unknown>).readyState;
  }

  // Verify the built IIFE bundles only one copy of React and ReactDOM.
  assert.equal(
    (bundleCode.match(/rendererPackageName:"react-dom"/g) ?? []).length,
    1,
    "expected exactly one react-dom renderer in dist/aidesk-embed.js",
  );
  assert.equal(
    (bundleCode.match(/reconcilerVersion:"[^"]+"/g) ?? []).length,
    1,
    "expected exactly one React reconciler version marker in dist/aidesk-embed.js",
  );
  const esbuild = await import("esbuild");
  const metaResult = await esbuild.build({
    entryPoints: [new URL("../src/index.ts", import.meta.url).pathname],
    bundle: true,
    format: "iife",
    platform: "browser",
    write: false,
    metafile: true,
    define: { "process.env.NODE_ENV": '"production"', __CHAT_WIDGET_STYLES__: '""' },
  });
  const inputs = Object.keys(metaResult.metafile.inputs);
  assert.equal(inputs.filter((p) => p.endsWith("/react/index.js")).length, 1, "expected exactly one react/index.js input");
  assert.equal(inputs.filter((p) => p.endsWith("/react-dom/index.js")).length, 1, "expected exactly one react-dom/index.js input");
});

test("isolates typography from host html root font-size by avoiding rem units inside Shadow DOM", async () => {
  document.documentElement.style.fontSize = "10px";
  executeBundle();
  await settle();

  const handle = window.N2nAidesk!.mount({
    apiUrl: "https://api.example.com",
    locale: "en",
    storageKey: "rem-isolation-test",
  });
  await settle();

  const styleText = shadowCss(handle.shadowRoot);
  assert.ok(styleText.includes("font-size:16px"), "shadow :host should declare a fixed 16px base font-size");
  assert.doesNotMatch(styleText, /(?:^|[^\w-])\d*\.?\d+rem\b/i, "shadow stylesheet must not rely on host root rem units");
  handle.unmount();
  document.documentElement.style.fontSize = "";
});

test("package main export supports ESM import of mount() without requiring Node 24 engines", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    engines?: { node?: string };
    exports: { ".": { import?: string; default?: string } };
  };
  assert.equal(pkg.engines?.node, undefined, "browser-only @n2ns/aidesk-embed should not pin engines.node");

  const entryPath = pkg.exports["."].import ?? pkg.exports["."].default;
  assert.ok(entryPath);
  const mod = (await import(new URL(`../${entryPath}`, import.meta.url).href)) as {
    mount: (options: ChatEmbedOptions) => MountedChat;
  };
  assert.equal(typeof mod.mount, "function", "ESM main entry must export mount()");

  const handle = mod.mount({
    apiUrl: "https://api.example.com",
    locale: "en",
    assistantName: "ESM Bot",
    storageKey: "esm-import-test",
  });
  await settle();
  assert.equal(handle.shadowRoot.querySelector("#chat-title")?.textContent, "ESM Bot");
  handle.unmount();
});

test("single <script src='https://chat.example.com/widget.js'> derives apiUrl, loads /chat/config, and renders action button", async () => {
  const prevEventSource = (globalThis as Record<string, unknown>).EventSource;
  (globalThis as Record<string, unknown>).EventSource = class {
    addEventListener() {}
    close() {}
  };
  const seenUrls: string[] = [];
  const postedMessages: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    seenUrls.push(url);
    if (url === "https://chat.example.com/chat/config") {
      return new NativeResponse(
        JSON.stringify({
          enableHandoff: false,
          locales: ["zh", "en"],
          actions: [
            {
              name: "confirm-installation",
              label: { zh: "确认提交", en: "Confirm" },
              message: { zh: "确认", en: "Confirm" },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://chat.example.com/chat" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { messages: Array<{ content: string }> };
      const latest = body.messages.at(-1)?.content ?? "";
      postedMessages.push(latest);
      if (postedMessages.length === 1) {
        return new NativeResponse("请确认您的预约信息。", {
          status: 200,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "X-Chat-Action": "confirm-installation",
          },
        });
      }
      return new NativeResponse("已确认提交。", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new NativeResponse("Not Found", { status: 404 });
  };

  try {
    document.documentElement.lang = "";
    const script = document.createElement("script");
    script.setAttribute("src", "https://chat.example.com/widget.js");
    document.body.append(script);

    const prevDesc = Object.getOwnPropertyDescriptor(document, "currentScript");
    Object.defineProperty(document, "currentScript", { value: script, configurable: true });
    try {
      executeBundle();
    } finally {
      if (prevDesc) Object.defineProperty(document, "currentScript", prevDesc);
      else delete (document as unknown as Record<string, unknown>).currentScript;
    }
    await settle();

    assert.ok(seenUrls.includes("https://chat.example.com/chat/config"));
    const host = document.body.querySelector("[data-n2n-aidesk-host]");
    assert.ok(host?.shadowRoot);
    assert.equal(host.shadowRoot.querySelector(".chat-human"), null, "config enableHandoff=false should hide human button");

    // Open widget and send a message to trigger X-Chat-Action.
    const fab = host.shadowRoot.querySelector<HTMLButtonElement>(".chat-fab-floating");
    assert.ok(fab);
    fab.click();
    await settle();

    const textarea = host.shadowRoot.querySelector<HTMLTextAreaElement>("textarea");
    const form = host.shadowRoot.querySelector<HTMLFormElement>(".chat-form");
    assert.ok(textarea && form);
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    assert.ok(setValue);
    setValue.call(textarea, "我要安装");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle();

    const actionBtn = host.shadowRoot.querySelector<HTMLButtonElement>(".chat-confirm");
    assert.ok(actionBtn, "action button from /chat/config should appear inside Shadow DOM");
    assert.equal(actionBtn.textContent, "确认提交");

    actionBtn.click();
    await settle();
    assert.deepEqual(postedMessages, ["我要安装", "确认"]);
  } finally {
    if (prevEventSource === undefined) delete (globalThis as Record<string, unknown>).EventSource;
    else (globalThis as Record<string, unknown>).EventSource = prevEventSource;
  }
});

test("review #1: aidesk-embed.js from CDN without data-api-url does not auto-mount and allows manual mount()", async () => {
  const seenUrls: string[] = [];
  globalThis.fetch = async (input) => {
    seenUrls.push(String(input));
    return new NativeResponse("Not Found", { status: 404 });
  };

  const script = document.createElement("script");
  script.setAttribute("src", "https://cdn.jsdelivr.net/npm/@n2ns/aidesk-embed@0.1.0/dist/aidesk-embed.js");
  document.body.append(script);

  const prevDesc = Object.getOwnPropertyDescriptor(document, "currentScript");
  Object.defineProperty(document, "currentScript", { value: script, configurable: true });
  try {
    executeBundle();
    await settle();

    assert.equal(Boolean(document.body.querySelector("[data-n2n-aidesk-host]")), false, "CDN aidesk-embed.js without data-api-url must not auto-mount");
    assert.equal(window.N2nAidesk?.auto, undefined);
    assert.deepEqual(seenUrls, [], "must not fetch /chat/config from CDN");

    // Manual mount with default storageKey must succeed without colliding with an unwanted auto-mount.
    const handle = window.N2nAidesk!.mount({
      apiUrl: "https://api.example.com",
      locale: "en",
      assistantName: "Manual After CDN",
    });
    await settle();
    assert.equal(handle.shadowRoot.querySelector("#chat-title")?.textContent, "Manual After CDN");
    handle.unmount();
  } finally {
    if (prevDesc) Object.defineProperty(document, "currentScript", prevDesc);
    else delete (document as unknown as Record<string, unknown>).currentScript;
  }
});

test("review #2: when document.currentScript is null, unrelated third-party widget.js without data-api-url is ignored", async () => {
  const seenUrls: string[] = [];
  globalThis.fetch = async (input) => {
    seenUrls.push(String(input));
    return new NativeResponse("Not Found", { status: 404 });
  };

  const thirdParty = document.createElement("script");
  thirdParty.setAttribute("src", "https://other-vendor.example/widget.js");
  document.body.append(thirdParty);

  const prevDesc = Object.getOwnPropertyDescriptor(document, "currentScript");
  Object.defineProperty(document, "currentScript", { value: null, configurable: true });
  try {
    executeBundle();
    await settle();

    assert.equal(Boolean(document.body.querySelector("[data-n2n-aidesk-host]")), false, "must not hijack another vendor's widget.js when currentScript is null");
    assert.deepEqual(seenUrls, [], "must not send requests to another vendor's origin");
  } finally {
    if (prevDesc) Object.defineProperty(document, "currentScript", prevDesc);
    else delete (document as unknown as Record<string, unknown>).currentScript;
  }
});

test("a failed mount releases the storage key", () => {
  executeBundle();
  const target = document.createElement("div");
  target.append = () => { throw new Error("append failed"); };
  const options = { apiUrl: "https://chat.example" };
  assert.throws(() => window.N2nAidesk!.mount({ ...options, target }), /append failed/);
  window.N2nAidesk!.mount(options).unmount();
});

test("update rejects an empty API before releasing the current key", () => {
  executeBundle();
  const options = { apiUrl: "https://chat.example" };
  const handle = window.N2nAidesk!.mount(options);
  try {
    assert.throws(() => handle.update({ apiUrl: "", storageKey: "other" }), /apiUrl/);
    assert.throws(() => window.N2nAidesk!.mount(options), /already mounted/);
  } finally {
    handle.unmount();
  }
});

test("update moves the existing host to the new target", () => {
  executeBundle();
  const target = document.createElement("section");
  document.body.append(target);
  const handle = window.N2nAidesk!.mount({ apiUrl: "https://chat.example" });
  try {
    handle.update({ target });
    assert.ok(handle.host.parentElement === target);
  } finally {
    handle.unmount();
  }
});

test("data-enable-location follows /chat/config when omitted and overrides it when set to true or false", async () => {
  const runAuto = async (attrs: Record<string, string>, serverEnableLocation: boolean) => {
    document.body.innerHTML = "";
    Reflect.deleteProperty(window, "N2nAidesk");
    delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for("@n2ns/aidesk-embed/state")];
    globalThis.fetch = async (input) => {
      if (String(input).endsWith("/chat/config")) {
        return new NativeResponse(JSON.stringify({ enableHandoff: false, enableLocation: serverEnableLocation, locales: ["en"], actions: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new NativeResponse("Not Found", { status: 404 });
    };
    const script = document.createElement("script");
    script.setAttribute("src", "https://chat.example.com/widget.js");
    for (const [k, v] of Object.entries(attrs)) script.setAttribute(k, v);
    document.body.append(script);

    const prevDesc = Object.getOwnPropertyDescriptor(document, "currentScript");
    Object.defineProperty(document, "currentScript", { value: script, configurable: true });
    try {
      executeBundle();
    } finally {
      if (prevDesc) Object.defineProperty(document, "currentScript", prevDesc);
      else delete (document as unknown as Record<string, unknown>).currentScript;
    }
    await settle();
    const host = document.body.querySelector("[data-n2n-aidesk-host]");
    assert.ok(host?.shadowRoot);
    const fab = host.shadowRoot.querySelector<HTMLButtonElement>(".chat-fab-floating");
    assert.ok(fab);
    fab.click();
    await settle();
    const hasButton = Boolean(host.shadowRoot.querySelector(".chat-location"));
    window.N2nAidesk?.auto?.unmount();
    return hasButton;
  };

  assert.equal(await runAuto({}, true), true, "omitted data-enable-location follows server true");
  assert.equal(await runAuto({}, false), false, "omitted data-enable-location follows server false");
  assert.equal(await runAuto({ "data-enable-location": "false" }, true), false, "explicit false overrides server true");
  assert.equal(await runAuto({ "data-enable-location": "true" }, false), true, "explicit true overrides server false");
});

test("mounts styles through adoptedStyleSheets without injecting an inline <style> when supported", async () => {
  executeBundle();
  await settle();

  const handle = window.N2nAidesk!.mount({
    apiUrl: "https://api.example.com",
    locale: "en",
    theme: { "--chat-accent": "#2563eb" },
  });
  await settle();

  try {
    assert.equal(handle.shadowRoot.querySelectorAll("style").length, 0, "must not inject inline <style> when adoptedStyleSheets is supported");
    assert.equal(handle.shadowRoot.adoptedStyleSheets.length, 1);
    const initialRules = [...handle.shadowRoot.adoptedStyleSheets[0].cssRules].map((r) => r.cssText).join("\n");
    assert.ok(initialRules.includes(".chat-panel"));
    assert.ok(initialRules.includes("#2563eb"));

    handle.update({ theme: { "--chat-accent": "#dc2626" } });
    await settle();
    assert.equal(handle.shadowRoot.querySelectorAll("style").length, 0);
    assert.equal(handle.shadowRoot.adoptedStyleSheets.length, 1);
    const updatedRules = [...handle.shadowRoot.adoptedStyleSheets[0].cssRules].map((r) => r.cssText).join("\n");
    assert.ok(updatedRules.includes("#dc2626"));
  } finally {
    handle.unmount();
  }
});

test("falls back to a <style> element carrying the script or explicit nonce when adoptedStyleSheets is unavailable", async () => {
  const originalCSSStyleSheet = globalThis.CSSStyleSheet;
  (globalThis as Record<string, unknown>).CSSStyleSheet = undefined;
  try {
    // 1. Auto-mount inherits the <script nonce="..."> value.
    const script1 = document.createElement("script");
    script1.setAttribute("data-api-url", "https://api.example.com");
    script1.setAttribute("nonce", "script-nonce-1");
    document.body.append(script1);
    executeBundle();
    await settle();

    const host1 = document.body.querySelector("[data-n2n-aidesk-host]");
    const style1 = host1?.shadowRoot?.querySelector("style");
    assert.ok(style1, "must fall back to <style> when CSSStyleSheet is unavailable");
    assert.equal(style1.getAttribute("nonce"), "script-nonce-1");
    window.N2nAidesk?.auto?.unmount();

    // 2. Explicit data-nonce overrides script nonce.
    document.body.innerHTML = "";
    Reflect.deleteProperty(window, "N2nAidesk");
    delete (globalThis as Record<PropertyKey, unknown>)[stateSym];
    const script2 = document.createElement("script");
    script2.setAttribute("data-api-url", "https://api.example.com");
    script2.setAttribute("nonce", "script-nonce-1");
    script2.setAttribute("data-nonce", "explicit-data-nonce");
    document.body.append(script2);
    executeBundle();
    await settle();

    const host2 = document.body.querySelector("[data-n2n-aidesk-host]");
    const style2 = host2?.shadowRoot?.querySelector("style");
    assert.ok(style2);
    assert.equal(style2.getAttribute("nonce"), "explicit-data-nonce");
    window.N2nAidesk?.auto?.unmount();

    // 3. Manual mount({ nonce }) sets and updates the fallback <style> nonce.
    const handle = window.N2nAidesk!.mount({
      apiUrl: "https://api.example.com",
      nonce: "mount-nonce-2",
    } as ChatEmbedOptions);
    await settle();
    const style3 = handle.shadowRoot.querySelector("style");
    assert.ok(style3);
    assert.equal(style3.getAttribute("nonce"), "mount-nonce-2");
    handle.update({ theme: { "--chat-accent": "#16a34a" }, nonce: "mount-nonce-3" } as Partial<ChatEmbedOptions>);
    await settle();
    assert.equal(style3.getAttribute("nonce"), "mount-nonce-3");
    assert.ok(style3.textContent?.includes("#16a34a"));
    handle.unmount();
  } finally {
    (globalThis as Record<string, unknown>).CSSStyleSheet = originalCSSStyleSheet;
  }
});

test("a host placed in another document gets styles that work there, at mount and when moved", async () => {
  executeBundle();
  await settle();
  // A constructed style sheet belongs to the document that made it: a shadow host adopted by another document loses it.
  const other = document.implementation.createHTMLDocument("other");

  const mounted = window.N2nAidesk!.mount({ apiUrl: "https://api.example.com", locale: "en", target: other.body, storageKey: "other-doc" });
  await settle();
  try {
    assert.equal(mounted.host.ownerDocument, other);
    assert.equal(mounted.shadowRoot.adoptedStyleSheets.length, 0, "no sheet of the first document stays adopted");
    assert.ok(shadowCss(mounted.shadowRoot).includes(".chat-panel"), "the styles are present in the other document");
  } finally {
    mounted.unmount();
  }

  const moved = window.N2nAidesk!.mount({ apiUrl: "https://api.example.com", locale: "en", theme: { "--chat-accent": "#2563eb" } });
  await settle();
  try {
    assert.equal(moved.shadowRoot.adoptedStyleSheets.length, 1);
    moved.update({ target: other.body });
    await settle();
    assert.equal(moved.shadowRoot.adoptedStyleSheets.length, 0, "the first document's sheet is dropped after the move");
    assert.equal(moved.shadowRoot.querySelectorAll("style").length, 1);
    assert.ok(shadowCss(moved.shadowRoot).includes("--chat-accent:#2563eb"));
    moved.update({ target: document.body, theme: { "--chat-accent": "#dc2626" } });
    await settle();
    assert.equal(moved.shadowRoot.querySelectorAll("style").length, 0, "back in the first document the constructed sheet is used again");
    assert.equal(moved.shadowRoot.adoptedStyleSheets.length, 1);
    assert.ok(shadowCss(moved.shadowRoot).includes("#dc2626"));
  } finally {
    moved.unmount();
  }
});
