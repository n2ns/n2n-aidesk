import { mount } from "./mount.js";
import { getGlobalState } from "./state.js";
import type { ChatEmbedOptions, N2nChatGlobal } from "./types.js";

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
