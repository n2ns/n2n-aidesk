import { ChatWidget, type ChatWidgetProps } from "@n2ns/chat-widget";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ChatEmbedOptions, MountedChat, N2nChatGlobal } from "./types.js";

declare const __CHAT_WIDGET_STYLES__: string;

const DEFAULT_STORAGE_KEY = "chat-widget";
const BASE_SHADOW_CSS =
  ':host{all:initial;font-size:16px;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:var(--chat-ink,#0E2240);--chat-text-body:16px;--chat-text-small:14px}*,*::before,*::after{box-sizing:border-box}';

const SAFE_CSS_VAR_NAME = /^--[A-Za-z0-9_-]+$/;
const UNSAFE_CSS_VALUE = /[{};]|\/\*|\*\/|[\r\n]/;

type EmbedGlobalState = {
  activeStorageKeys: Set<string>;
  autoMounted: boolean;
  auto?: MountedChat;
};

const STATE_KEY = Symbol.for("@n2ns/chat-embed/state");

function getGlobalState(): EmbedGlobalState {
  const target = globalThis as Record<PropertyKey, unknown>;
  let state = target[STATE_KEY] as EmbedGlobalState | undefined;
  if (!state) {
    state = { activeStorageKeys: new Set<string>(), autoMounted: false, auto: undefined };
    target[STATE_KEY] = state;
  }
  return state;
}

function buildThemeCss(theme?: Record<string, string>): string {
  if (!theme) return "";
  const entries = Object.entries(theme)
    .filter(([key, value]) => SAFE_CSS_VAR_NAME.test(key) && typeof value === "string" && value.trim() !== "" && !UNSAFE_CSS_VALUE.test(value))
    .map(([key, value]) => `${key}:${value.trim()};`);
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

function resolveStorageKey(storageKey?: string): string {
  const trimmed = storageKey?.trim();
  return trimmed || DEFAULT_STORAGE_KEY;
}

// Mounts ChatWidget inside an isolated Shadow DOM container so styles never leak to or from the host page.
function mount(options: ChatEmbedOptions): MountedChat {
  if (!options.apiUrl) {
    throw new Error("N2nChat.mount requires apiUrl");
  }
  const container = options.target ?? document.body;
  if (!container) {
    throw new Error("N2nChat.mount requires document.body or a target element");
  }

  const state = getGlobalState();
  let activeKey = resolveStorageKey(options.storageKey);
  if (state.activeStorageKeys.has(activeKey)) {
    throw new Error(
      `N2nChat: storageKey "${activeKey}" is already mounted; pass a distinct storageKey to mount another instance`,
    );
  }
  state.activeStorageKeys.add(activeKey);

  let currentOptions: ChatEmbedOptions = {
    ...options,
    storageKey: activeKey,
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

  const handle: MountedChat = {
    host,
    shadowRoot,
    update(next: Partial<ChatEmbedOptions>) {
      if (!root) return;
      if (next.storageKey !== undefined) {
        const nextKey = resolveStorageKey(next.storageKey);
        if (nextKey !== activeKey) {
          if (state.activeStorageKeys.has(nextKey)) {
            throw new Error(
              `N2nChat: storageKey "${nextKey}" is already mounted; pass a distinct storageKey`,
            );
          }
          state.activeStorageKeys.delete(activeKey);
          state.activeStorageKeys.add(nextKey);
          activeKey = nextKey;
        }
      }
      currentOptions = { ...currentOptions, ...next, storageKey: activeKey };
      styleEl.textContent = composeShadowCss(currentOptions.theme, currentOptions.css);
      root.render(createElement(ChatWidget, toWidgetProps(currentOptions)));
    },
    unmount() {
      if (!root) return;
      root.unmount();
      root = null;
      host.remove();
      state.activeStorageKeys.delete(activeKey);
      if (state.auto === handle) {
        state.auto = undefined;
        state.autoMounted = false;
      }
    },
  };
  return handle;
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
  const state = getGlobalState();
  if (state.autoMounted || !script || script.hasAttribute("data-n2n-chat-mounted")) return;
  const options = optionsFromScript(script);
  if (!options) return;
  state.autoMounted = true;
  script.setAttribute("data-n2n-chat-mounted", "true");
  const run = () => {
    try {
      state.auto = mount(options);
    } catch (err) {
      state.autoMounted = false;
      throw err;
    }
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", run, { once: true });
  } else {
    run();
  }
}

if (typeof window !== "undefined") {
  const state = getGlobalState();
  if (!window.N2nChat) {
    const api: N2nChatGlobal = {
      mount,
      get auto() {
        return state.auto;
      },
    };
    window.N2nChat = api;
  }
  const current = document.currentScript instanceof HTMLScriptElement
    ? document.currentScript
    : document.querySelector<HTMLScriptElement>("script[data-api-url]:not([data-n2n-chat-mounted])");
  autoMountFromScript(current);
}
