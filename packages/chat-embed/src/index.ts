import { ChatWidget, type ChatWidgetProps } from "@n2ns/chat-widget";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

declare const __CHAT_WIDGET_STYLES__: string;

export type ChatEmbedOptions = Omit<ChatWidgetProps, "children"> & {
  target?: HTMLElement;
  theme?: Record<string, string>;
  css?: string;
};

export type MountedChat = {
  host: HTMLElement;
  shadowRoot: ShadowRoot;
  update(next: Partial<ChatEmbedOptions>): void;
  unmount(): void;
};

export type N2nChatGlobal = {
  mount(options: ChatEmbedOptions): MountedChat;
};

declare global {
  interface Window {
    N2nChat?: N2nChatGlobal;
  }
}

const BASE_SHADOW_CSS =
  ':host{all:initial;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:var(--chat-ink,#0E2240)}*,*::before,*::after{box-sizing:border-box}';

function buildThemeCss(theme?: Record<string, string>): string {
  if (!theme) return "";
  const entries = Object.entries(theme)
    .filter(([key, value]) => key.startsWith("--") && typeof value === "string" && !/[{};]/.test(value))
    .map(([key, value]) => `${key}:${value};`);
  return entries.length ? `:host{${entries.join("")}}` : "";
}

function toWidgetProps(options: ChatEmbedOptions): ChatWidgetProps {
  const { target: _target, theme: _theme, css: _css, ...widgetProps } = options;
  return widgetProps;
}

function composeShadowCss(theme?: Record<string, string>, extraCss?: string): string {
  const widgetCss = typeof __CHAT_WIDGET_STYLES__ === "string" ? __CHAT_WIDGET_STYLES__ : "";
  return [BASE_SHADOW_CSS, widgetCss, buildThemeCss(theme), extraCss ?? ""].filter(Boolean).join("\n");
}

// Mounts ChatWidget inside an isolated Shadow DOM container so styles never leak to or from the host page.
export function mount(options: ChatEmbedOptions): MountedChat {
  if (!options.apiUrl) {
    throw new Error("N2nChat.mount requires apiUrl");
  }
  const container = options.target ?? document.body;
  if (!container) {
    throw new Error("N2nChat.mount requires document.body or a target element");
  }

  let currentOptions: ChatEmbedOptions = {
    ...options,
    locale: options.locale || document.documentElement?.lang || "en",
  };

  const host = document.createElement("div");
  host.setAttribute("data-n2n-chat-host", "");
  const shadowRoot = host.attachShadow({ mode: "open" });

  const styleEl = document.createElement("style");
  styleEl.textContent = composeShadowCss(currentOptions.theme, currentOptions.css);
  const mountNode = document.createElement("div");
  mountNode.className = "n2n-chat-root";
  shadowRoot.append(styleEl, mountNode);
  container.append(host);

  let root: Root | null = createRoot(mountNode);
  root.render(createElement(ChatWidget, toWidgetProps(currentOptions)));

  return {
    host,
    shadowRoot,
    update(next: Partial<ChatEmbedOptions>) {
      if (!root) return;
      currentOptions = { ...currentOptions, ...next };
      styleEl.textContent = composeShadowCss(currentOptions.theme, currentOptions.css);
      root.render(createElement(ChatWidget, toWidgetProps(currentOptions)));
    },
    unmount() {
      if (!root) return;
      root.unmount();
      root = null;
      host.remove();
    },
  };
}

function parseBoolAttr(value: string | null, defaultValue: boolean): boolean {
  if (value === null) return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (normalized === "" || normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return defaultValue;
}

function optionsFromScript(script: HTMLScriptElement): ChatEmbedOptions | null {
  const apiUrl = script.getAttribute("data-api-url")?.trim();
  if (!apiUrl) return null;
  const locale = script.getAttribute("data-locale")?.trim() || document.documentElement?.lang?.trim() || "en";
  const assistantName = script.getAttribute("data-assistant-name")?.trim() || undefined;
  const storageKey = script.getAttribute("data-storage-key")?.trim() || undefined;
  const phone = script.getAttribute("data-phone")?.trim() || undefined;
  const enableLocation = parseBoolAttr(script.getAttribute("data-enable-location"), false);
  const enableHandoff = parseBoolAttr(script.getAttribute("data-enable-handoff"), true);
  const hidden = parseBoolAttr(script.getAttribute("data-hidden"), false);
  return {
    apiUrl,
    locale,
    ...(assistantName ? { assistantName } : {}),
    ...(storageKey ? { storageKey } : {}),
    ...(phone ? { contact: { phone } } : {}),
    enableLocation,
    enableHandoff,
    hidden,
  };
}

function autoMountFromScript(script: HTMLScriptElement | null) {
  if (!script || script.hasAttribute("data-n2n-chat-mounted")) return;
  const options = optionsFromScript(script);
  if (!options) return;
  script.setAttribute("data-n2n-chat-mounted", "true");
  const run = () => {
    mount(options);
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", run, { once: true });
  } else {
    run();
  }
}

if (typeof window !== "undefined") {
  window.N2nChat = { mount };
  const current = document.currentScript instanceof HTMLScriptElement
    ? document.currentScript
    : document.querySelector<HTMLScriptElement>("script[data-api-url]:not([data-n2n-chat-mounted])");
  autoMountFromScript(current);
}
