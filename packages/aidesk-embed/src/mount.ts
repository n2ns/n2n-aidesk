import { ChatWidget, type ChatWidgetProps } from "@n2ns/aidesk-widget";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { getGlobalState } from "./state.js";
import type { ChatEmbedOptions, MountedChat } from "./types.js";

declare const __CHAT_WIDGET_STYLES__: string;

const DEFAULT_STORAGE_KEY = "chat-widget";
const BASE_SHADOW_CSS =
  ':host{all:initial;font-size:16px;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:var(--chat-ink,#0E2240);--chat-text-body:16px;--chat-text-small:14px}*,*::before,*::after{box-sizing:border-box}';

const SAFE_CSS_VAR_NAME = /^--[A-Za-z0-9_-]+$/;
const UNSAFE_CSS_VALUE = /[{};]|\/\*|\*\/|[\r\n]/;

function buildThemeCss(theme?: Record<string, string>): string {
  if (!theme) return "";
  const entries = Object.entries(theme)
    .filter(([key, value]) => SAFE_CSS_VAR_NAME.test(key) && typeof value === "string" && value.trim() !== "" && !UNSAFE_CSS_VALUE.test(value))
    .map(([key, value]) => `${key}:${value.trim()};`);
  return entries.length ? `:host{${entries.join("")}}` : "";
}

function toWidgetProps(options: ChatEmbedOptions): ChatWidgetProps {
  const { target: _target, theme: _theme, css: _css, nonce: _nonce, ...widgetProps } = options;
  return widgetProps;
}

function normalizeNonce(nonce?: string): string | undefined {
  const trimmed = nonce?.trim();
  return trimmed || undefined;
}

function applyNonce(styleEl: HTMLStyleElement, nonce?: string) {
  const normalized = normalizeNonce(nonce);
  if (normalized) {
    styleEl.nonce = normalized;
    styleEl.setAttribute("nonce", normalized);
  } else {
    styleEl.nonce = "";
    styleEl.removeAttribute("nonce");
  }
}

// A constructed style sheet belongs to the document that made it (a host adopted by another document loses it),
// so it is made with the constructor of the host's current document.
function constructSheet(owner: Document, cssText: string): CSSStyleSheet | null {
  const Sheet = (owner.defaultView as (Window & { CSSStyleSheet?: typeof CSSStyleSheet }) | null)?.CSSStyleSheet;
  if (typeof Sheet !== "function") return null;
  try {
    const sheet = new Sheet();
    if (typeof sheet.replaceSync !== "function") return null;
    sheet.replaceSync(cssText);
    return sheet;
  } catch {
    return null;
  }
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
export function mount(options: ChatEmbedOptions): MountedChat {
  if (!options.apiUrl?.trim()) {
    throw new Error("N2nAidesk.mount requires apiUrl");
  }
  const container = options.target ?? document.body;
  if (!container) {
    throw new Error("N2nAidesk.mount requires document.body or a target element");
  }

  const state = getGlobalState();
  let activeKey = resolveStorageKey(options.storageKey);
  if (state.activeStorageKeys.has(activeKey)) {
    throw new Error(
      `N2nAidesk: storageKey "${activeKey}" is already mounted; pass a distinct storageKey to mount another instance`,
    );
  }

  let currentOptions: ChatEmbedOptions = {
    ...options,
    storageKey: activeKey,
    locale: options.locale !== undefined ? options.locale : (document.documentElement?.lang?.trim() || ""),
  };

  const host = document.createElement("div");
  host.setAttribute("data-n2n-aidesk-host", "");
  const shadowRoot = host.attachShadow({ mode: "open" });

  let adopted: { sheet: CSSStyleSheet; owner: Document } | null = null;
  let styleEl: HTMLStyleElement | null = null;
  const mountNode = document.createElement("div");
  mountNode.className = "n2n-aidesk-root";
  shadowRoot.append(mountNode);
  // Called with the host in its document: a constructed sheet of that document, else a <style> element with the nonce.
  const applyStyles = () => {
    const cssText = composeShadowCss(currentOptions.theme, currentOptions.css);
    const owner = host.ownerDocument;
    if (adopted && adopted.owner === owner) {
      adopted.sheet.replaceSync(cssText);
      return;
    }
    const sheet = "adoptedStyleSheets" in shadowRoot ? constructSheet(owner, cssText) : null;
    adopted = sheet ? { sheet, owner } : null;
    if ("adoptedStyleSheets" in shadowRoot) shadowRoot.adoptedStyleSheets = sheet ? [sheet] : [];
    if (sheet) {
      styleEl?.remove();
      styleEl = null;
      return;
    }
    // the nonce and the text are set before the element is inserted, which is when the policy is checked
    const fresh = styleEl === null;
    styleEl ??= owner.createElement("style");
    applyNonce(styleEl, currentOptions.nonce);
    styleEl.textContent = cssText;
    if (fresh) shadowRoot.prepend(styleEl);
  };
  let root: Root | null = null;
  state.activeStorageKeys.add(activeKey);
  try {
    container.append(host);
    applyStyles();
    root = createRoot(mountNode);
    root.render(createElement(ChatWidget, toWidgetProps(currentOptions)));
  } catch (error) {
    state.activeStorageKeys.delete(activeKey);
    host.remove();
    root?.unmount();
    throw error;
  }

  const handle: MountedChat = {
    host,
    shadowRoot,
    update(next: Partial<ChatEmbedOptions>) {
      if (!root) return;
      const nextKey = next.storageKey === undefined ? activeKey : resolveStorageKey(next.storageKey);
      const updated = { ...currentOptions, ...next, storageKey: nextKey };
      if (!updated.apiUrl?.trim()) throw new Error("N2nAidesk.update requires apiUrl");
      if (nextKey !== activeKey && state.activeStorageKeys.has(nextKey)) {
        throw new Error(
          `N2nAidesk: storageKey "${nextKey}" is already mounted; pass a distinct storageKey`,
        );
      }
      if (next.target && next.target !== host.parentElement) next.target.append(host);
      if (nextKey !== activeKey) {
        state.activeStorageKeys.delete(activeKey);
        state.activeStorageKeys.add(nextKey);
        activeKey = nextKey;
      }
      currentOptions = updated;
      applyStyles();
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
