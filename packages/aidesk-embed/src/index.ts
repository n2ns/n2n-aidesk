import { mount } from "./mount.js";
import { getGlobalState } from "./state.js";
import type { ChatEmbedOptions, N2nAideskGlobal } from "./types.js";

function parseBoolAttr(value: string | null, defaultValue: boolean): boolean {
  if (value === null) return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (normalized === "" || normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return defaultValue;
}

function apiUrlFromScript(script: HTMLScriptElement): string | null {
  const explicit = script.getAttribute("data-api-url")?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");

  const rawSrc = script.getAttribute("src")?.trim() || script.src?.trim();
  if (!rawSrc) return null;
  try {
    const base = typeof window !== "undefined" ? window.location.href : undefined;
    const url = new URL(rawSrc, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!/\/widget\.js$/i.test(url.pathname)) return null;
    const dir = url.pathname.replace(/\/[^/]*$/, "").replace(/\/+$/, "");
    return `${url.origin}${dir}`;
  } catch {
    return null;
  }
}

function nonceFromScript(script: HTMLScriptElement): string | undefined {
  const explicit = script.getAttribute("data-nonce")?.trim();
  if (explicit) return explicit;
  const scriptNonce = (script.nonce || script.getAttribute("nonce"))?.trim();
  return scriptNonce || undefined;
}

function optionsFromScript(script: HTMLScriptElement): ChatEmbedOptions | null {
  const apiUrl = apiUrlFromScript(script);
  if (!apiUrl) return null;
  const locale = script.getAttribute("data-locale")?.trim() || document.documentElement?.lang?.trim() || "";
  const assistantName = script.getAttribute("data-assistant-name")?.trim() || undefined;
  const storageKey = script.getAttribute("data-storage-key")?.trim() || undefined;
  const phone = script.getAttribute("data-phone")?.trim() || undefined;
  const rawEnableLocation = script.getAttribute("data-enable-location");
  const enableLocation = rawEnableLocation === null ? undefined : parseBoolAttr(rawEnableLocation, false);
  const rawEnableHandoff = script.getAttribute("data-enable-handoff");
  const enableHandoff = rawEnableHandoff === null ? undefined : parseBoolAttr(rawEnableHandoff, true);
  const hidden = parseBoolAttr(script.getAttribute("data-hidden"), false);
  const nonce = nonceFromScript(script);
  return {
    apiUrl,
    locale,
    ...(assistantName ? { assistantName } : {}),
    ...(storageKey ? { storageKey } : {}),
    ...(phone ? { contact: { phone } } : {}),
    ...(enableLocation !== undefined ? { enableLocation } : {}),
    ...(enableHandoff !== undefined ? { enableHandoff } : {}),
    ...(nonce ? { nonce } : {}),
    hidden,
  };
}

function findAutoMountScript(): HTMLScriptElement | null {
  if (document.currentScript instanceof HTMLScriptElement) {
    return document.currentScript;
  }
  return document.querySelector<HTMLScriptElement>("script[data-api-url]:not([data-n2n-aidesk-mounted])");
}

function autoMountFromScript(script: HTMLScriptElement | null) {
  const state = getGlobalState();
  if (state.autoMounted || !script || script.hasAttribute("data-n2n-aidesk-mounted")) return;
  const options = optionsFromScript(script);
  if (!options) return;
  state.autoMounted = true;
  script.setAttribute("data-n2n-aidesk-mounted", "true");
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
  if (!window.N2nAidesk) {
    const api: N2nAideskGlobal = {
      mount,
      get auto() {
        return state.auto;
      },
    };
    window.N2nAidesk = api;
  }
  autoMountFromScript(findAutoMountScript());
}
