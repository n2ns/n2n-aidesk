"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from "react";
import { resolveChatStrings } from "./presets.js";

const MAX_HISTORY = 20; // the API accepts at most 20 messages
const MAX_CHARS = 1000;
const LOCATION_TIMEOUT = 15000;
const DEFAULT_STORAGE_KEY = "chat-widget";

export type ChatActionConfig = {
  label: string;
  message?: string;
  className?: string;
  storageFlag?: string;
};

export type ChatServerActionDefinition = {
  name: string;
  label: Record<string, string>;
  message: Record<string, string>;
};

export type ChatServerConfig = {
  enableHandoff?: boolean;
  enableLocation?: boolean;
  locales?: string[];
  actions?: ChatServerActionDefinition[];
};

export type ChatContactInfo = {
  phone?: string;
  telHref?: (phone: string) => string;
};

export type ChatStrings = {
  open: string;
  openUnread: (count: number) => string;
  close: string;
  title: string;
  sub: string;
  subHuman: string;
  greeting: string;
  placeholder: string;
  send: string;
  typing: string;
  error: string;
  note: string;
  human: string;
  humanJoined: string;
  humanEnded: string;
  agent: string;
  humanError: string;
  humanUnavailable?: string;
  sendLocation?: string;
  myLocation?: string;
  locating?: string;
  locationDenied?: string;
  locationTimeout?: string;
  locationUnavailable?: string;
  locationUnsupported?: string;
};

export type ChatEventCallback = (event: string, data?: Record<string, string>) => void;

export type ChatWidgetIcons = {
  chat?: ReactNode;
  pin?: ReactNode;
  send?: ReactNode;
  close?: ReactNode;
};

export type ChatWidgetProps = {
  apiUrl: string;
  locale?: string;
  strings?: Partial<ChatStrings>;
  assistantName?: string;
  storageKey?: string;
  onEvent?: ChatEventCallback;
  contact?: ChatContactInfo;
  enableLocation?: boolean;
  enableHandoff?: boolean;
  hidden?: boolean;
  actions?: Record<string, ChatActionConfig>;
  icons?: ChatWidgetIcons;
  children?: ReactNode | ((headerLauncher: ReactNode) => ReactNode);
};

function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

// Only the ASCII characters of a URL: Chinese or Japanese text and punctuation often follow one without a space. Square
// brackets are left out so that a Markdown link ends where its address does.
const WEB_ADDRESS = /(https?:\/\/[a-z0-9][a-z0-9\-._~:/?#@!$&'()*+,;=%]*)/i;

// The message text with its web addresses as links. Punctuation that ends the sentence stays outside the link, as does a
// closing parenthesis the address did not open.
function withLinks(text: string): ReactNode {
  const parts = text.split(WEB_ADDRESS);
  if (parts.length === 1) return text;
  return parts.flatMap((part, i): ReactNode[] => {
    if (i % 2 === 0) return [part];
    let end = part.length;
    let unopened = part.split(")").length - part.split("(").length;
    for (; end > 0; end--) {
      const last = part[end - 1];
      if (last === ")" && unopened > 0) unopened--;
      else if (!".,;:!?'*_~".includes(last)) break;
    }
    const href = part.slice(0, end);
    return [<a key={i} href={href} target="_blank" rel="noopener">{href}</a>, part.slice(end)];
  });
}

function isJson(response: Response) {
  return response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() === "application/json";
}

async function chatLimitMessage(response: Response) {
  if (response.status !== 429 || !isJson(response)) return null;
  const { code, message } = await response.json();
  return code === "chat_rate_limit" && typeof message === "string" ? message : null;
}

// aidesk-core could not tell whether staff received the message: a resend must not reuse its clientMessageId
async function deliveryUnknown(response: Response) {
  if (!isJson(response)) return false;
  const body = await response.json().catch(() => null);
  return body?.code === "chat_delivery_unknown";
}

async function isHandoffUnavailable(response: Response) {
  if (response.status !== 409 || !isJson(response)) return false;
  const body = await response.json().catch(() => null);
  return body?.code === "chat_handoff_unavailable";
}

const defaultTelHref = (phone: string) => `tel:${phone.replace(/[^+\d]/g, "")}`;
const ALLOWED_CONTACT_SCHEMES = new Set(["tel:", "https:", "http:", "mailto:"]);

function resolveContactHref(phone: string, telHref?: (phone: string) => string): string {
  if (!telHref) return defaultTelHref(phone);
  const raw = telHref(phone);
  if (typeof raw !== "string") return defaultTelHref(phone);
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return defaultTelHref(phone);
  try {
    const parsed = new URL(trimmed);
    if (ALLOWED_CONTACT_SCHEMES.has(parsed.protocol)) return trimmed;
  } catch {
    // Reject malformed or schemeless URLs and fall back to the sanitized tel: link.
  }
  return defaultTelHref(phone);
}

type Mode = "ai" | "human";
type ChatLocation = Pick<GeolocationCoordinates, "latitude" | "longitude" | "accuracy"> & { timestamp: number };
// agent: a reply from a person on the support team; notice: a line about the mode changing
// pending: the AI reply still being written
type Msg = {
  at?: number;
  role: "user" | "assistant" | "agent" | "notice";
  content: string;
  id?: number;
  turnId?: string;
  pending?: boolean;
  isLocation?: boolean;
  action?: string;
};
// seen: the id of the newest reply from the support team that the customer has had on screen
// everHuman: true once the conversation has ever been handed to a human, so page loads can check for late replies
// rev: persisted cross-tab revision incremented on message/mode mutations so stale GET /messages never overwrites another tab's write
// syncedMaxId: highest DB message id seen from GET /chat/:id/messages, used to ignore older truncated agent replies and bound SSE ?after=
type Saved = { apiUrl?: string; sessionId: string; msgs: Msg[]; mode: Mode; started: boolean; seen?: number; everHuman?: boolean; rev?: number; syncedMaxId?: number };

const newestReply = (msgs: Msg[]) => msgs.reduce((max, m) => (m.role === "agent" ? Math.max(max, m.id ?? 0) : max), 0);
const wasEverHuman = (saved: Saved) => Boolean(saved.everHuman || saved.mode === "human" || saved.msgs.some((m) => m.role === "agent" || m.role === "notice"));

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every((v) => typeof v === "string");
}

function pickLocalizedText(
  map: Record<string, string>,
  locale: string,
  fallbackLocales?: readonly string[],
): string | undefined {
  const tryKey = (key: string): string | undefined => {
    const exact = map[key]?.trim();
    if (exact) return exact;
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(map)) {
      if (k.toLowerCase() === lower && v.trim()) return v.trim();
    }
    const base = lower.split(/[-_]/)[0];
    if (base && base !== lower) {
      for (const [k, v] of Object.entries(map)) {
        if (k.toLowerCase().split(/[-_]/)[0] === base && v.trim()) return v.trim();
      }
    }
    return undefined;
  };

  if (locale) {
    const hit = tryKey(locale);
    if (hit) return hit;
  }
  if (fallbackLocales) {
    for (const fallback of fallbackLocales) {
      const hit = tryKey(fallback);
      if (hit) return hit;
    }
  }
  for (const value of Object.values(map)) {
    if (value.trim()) return value.trim();
  }
  return undefined;
}

function parseServerConfig(raw: unknown): ChatServerConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const config: ChatServerConfig = {};
  if (typeof obj.enableHandoff === "boolean") config.enableHandoff = obj.enableHandoff;
  if (typeof obj.enableLocation === "boolean") config.enableLocation = obj.enableLocation;
  if (Array.isArray(obj.locales)) {
    const locales = obj.locales.filter((l): l is string => typeof l === "string" && l.trim().length > 0).map((l) => l.trim());
    if (locales.length > 0) config.locales = locales;
  }
  if (Array.isArray(obj.actions)) {
    const actions: ChatServerActionDefinition[] = [];
    for (const item of obj.actions) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.name !== "string" || !rec.name.trim()) continue;
      if (!isStringRecord(rec.label) || !isStringRecord(rec.message)) continue;
      actions.push({ name: rec.name.trim(), label: rec.label, message: rec.message });
    }
    config.actions = actions;
  }
  return config;
}

function resolveServerActions(
  defs: readonly ChatServerActionDefinition[] | undefined,
  locale: string,
  fallbackLocales?: readonly string[],
): Record<string, ChatActionConfig> {
  const out: Record<string, ChatActionConfig> = {};
  if (!defs) return out;
  for (const def of defs) {
    const label = pickLocalizedText(def.label, locale, fallbackLocales);
    if (!label) continue;
    const message = pickLocalizedText(def.message, locale, fallbackLocales) ?? label;
    out[def.name] = { label, message };
  }
  return out;
}

function resolveMessageAction(msg: Msg | undefined, actions?: Record<string, ChatActionConfig>): string | undefined {
  if (!msg || !actions) return undefined;
  if (msg.action && Object.hasOwn(actions, msg.action)) return msg.action;
  for (const [key, config] of Object.entries(actions)) {
    const flag = config.storageFlag;
    if (flag && Object.hasOwn(msg, flag) && (msg as Record<string, unknown>)[flag] === true) {
      return key;
    }
  }
  return undefined;
}

function attachMessageAction(msg: Msg, actionKey: string, actions?: Record<string, ChatActionConfig>): Msg {
  const flag = actions && Object.hasOwn(actions, actionKey) ? actions[actionKey].storageFlag : undefined;
  return flag ? ({ ...msg, action: actionKey, [flag]: true } as Msg) : { ...msg, action: actionKey };
}

function matchesServerMessage(serverMsg: Msg, localMsg: Msg): boolean {
  if (serverMsg.role !== localMsg.role) return false;
  const sentContent = localMsg.content.slice(0, MAX_CHARS);
  return (
    serverMsg.content === localMsg.content ||
    serverMsg.content === sentContent ||
    Boolean(
      localMsg.isLocation &&
      localMsg.role === "user" &&
      (serverMsg.content.startsWith(localMsg.content) || serverMsg.content.startsWith(sentContent)) &&
      serverMsg.content.includes("https://www.google.com/maps?q="),
    )
  );
}

// Finds the latest server-synced (untagged) user message that could be this in-flight send.
function findPendingSyncedUserIndex(
  msgs: readonly Msg[],
  mine: Msg,
  priorCount: number,
  priorSyncedMaxId: number,
  currentSyncedMaxId: number,
  allowFollowingAssistant: boolean,
): number {
  const truncatedSync = msgs.length >= 200 && currentSyncedMaxId > priorSyncedMaxId;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role !== "user") continue;
    if (i < priorCount && !truncatedSync) return -1;
    if (m.turnId || !matchesServerMessage(m, mine)) return -1;
    if (!allowFollowingAssistant && msgs.slice(i + 1).some((after) => after.role === "assistant")) return -1;
    return i;
  }
  return -1;
}

// Whether this tab is the one in front (always so on the server).
function onVisibility(change: () => void) {
  document.addEventListener("visibilitychange", change);
  return () => document.removeEventListener("visibilitychange", change);
}
const pageVisible = () => document.visibilityState === "visible";

function readSaved(storage: "localStorage" | "sessionStorage", storageKey: string, apiUrl: string) {
  let raw: string | null;
  try {
    raw = window[storage].getItem(storageKey);
  } catch {
    return undefined;
  }
  try {
    const saved = JSON.parse(raw ?? "null") as Saved | null;
    if (!saved?.sessionId || !Array.isArray(saved.msgs)) return null;
    if (saved.apiUrl !== undefined && saved.apiUrl !== apiUrl) return null;
    const now = Date.now();
    const fresh = saved.msgs.filter((m) => (m.at ?? now) >= now - 365 * 86400_000);
    if (saved.msgs.length && !fresh.length) {
      window[storage].removeItem(storageKey);
      return null;
    }
    // Bind legacy conversations to the first API that reads them and date untimed messages.
    if (saved.apiUrl === undefined || fresh.length !== saved.msgs.length || fresh.some((m) => !m.at)) {
      saved.apiUrl = apiUrl;
      saved.msgs = fresh.map((m) => ({ ...m, at: m.at ?? now }));
      try { window[storage].setItem(storageKey, JSON.stringify(saved)); } catch {}
    }
    return saved;
  } catch {
    return null;
  }
}

// Serialize the initial ID and transcript updates across tabs of this origin.
function withChatLock<T>(storageKey: string, action: () => T) {
  return navigator.locks?.request(storageKey, action) ?? Promise.resolve(action());
}

function DefaultChatIcon() {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true" focusable="false">
      <path d="M21 14l-3 -3h-7a1 1 0 0 1 -1 -1v-6a1 1 0 0 1 1 -1h9a1 1 0 0 1 1 1v10" />
      <path d="M14 15v2a1 1 0 0 1 -1 1h-7l-3 3v-10a1 1 0 0 1 1 -1h2" />
    </svg>
  );
}

function DefaultPinIcon() {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true" focusable="false">
      <path d="M9 11a3 3 0 1 0 6 0a3 3 0 0 0 -6 0" />
      <path d="M17.657 16.657l-4.243 4.243a2 2 0 0 1 -2.827 0l-4.244 -4.243a8 8 0 1 1 11.314 0z" />
    </svg>
  );
}

function DefaultSendIcon() {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true" focusable="false">
      <path d="M5 12l14 0" />
      <path d="M13 18l6 -6" />
      <path d="M13 6l6 6" />
    </svg>
  );
}

function DefaultCloseIcon() {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true" focusable="false">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

function supportedLocale(locale?: string, locales?: string[]) {
  const preferred = locale?.trim();
  if (!locales?.length) return preferred || "en";
  if (!preferred) return locales[0];
  const requested = preferred.toLowerCase().replaceAll("_", "-");
  const base = requested.split("-")[0];
  const normalized = locales.map(l => l.toLowerCase().replaceAll("_", "-"));
  return locales[normalized.indexOf(requested)] ?? locales[normalized.indexOf(base)] ??
    locales[normalized.findIndex(l => l.split("-")[0] === base)] ?? locales[0];
}

export function ChatWidget(props: ChatWidgetProps) {
  const key = JSON.stringify([props.apiUrl.replace(/\/+$/, ""), props.storageKey ?? DEFAULT_STORAGE_KEY]);
  return <ChatSession key={key} {...props} />;
}

function ChatSession({
  apiUrl,
  locale,
  strings: stringOverrides,
  assistantName,
  storageKey = DEFAULT_STORAGE_KEY,
  onEvent,
  contact,
  enableLocation,
  enableHandoff,
  hidden = false,
  actions,
  icons,
  children,
}: ChatWidgetProps) {
  const baseApiUrl = apiUrl.replace(/\/+$/, "");
  const [serverConfig, setServerConfig] = useState<ChatServerConfig | null>(null);

  const configRequest = useRef<Promise<ChatServerConfig | null> | null>(null);

  useEffect(() => {
    if (hidden) return;
    const controller = new AbortController();
    // Bound the first send's wait, but still apply settings that arrive later.
    let timeout: ReturnType<typeof setTimeout>;
    const deadline = new Promise<null>((resolve) => {
      timeout = setTimeout(() => resolve(null), 5000);
    });
    let active = true;
    const request = fetch(`${baseApiUrl}/chat/config`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok || !isJson(res)) return null;
        return parseServerConfig(await res.json());
      })
      .then((parsed) => {
        if (active && parsed) {
          // Pending location callbacks can still hold the pre-config render.
          configRequest.current = Promise.resolve(parsed);
          setServerConfig(parsed);
        }
        return parsed;
      })
      .catch(() => {
        // Older backends without GET /chat/config keep working with explicit props and defaults.
        return null;
      })
      .finally(() => clearTimeout(timeout));
    configRequest.current = Promise.race([request, deadline]);
    return () => {
      clearTimeout(timeout);
      active = false;
      controller.abort();
    };
  }, [baseApiUrl, hidden]);

  const effectiveLocale = supportedLocale(locale, serverConfig?.locales);
  const requestLocale = async () => supportedLocale(locale, (await configRequest.current)?.locales ?? serverConfig?.locales);
  const effectiveEnableHandoff = enableHandoff !== undefined ? enableHandoff : (serverConfig?.enableHandoff ?? true);
  const effectiveEnableLocation = enableLocation !== undefined ? enableLocation : (serverConfig?.enableLocation ?? false);
  const serverActions = resolveServerActions(serverConfig?.actions, effectiveLocale, serverConfig?.locales);
  const resolvedActions: Record<string, ChatActionConfig> | undefined =
    actions || Object.keys(serverActions).length > 0 ? { ...serverActions, ...actions } : undefined;

  const strings = resolveChatStrings(effectiveLocale, stringOverrides, assistantName, contact?.phone);
  const stringsRef = useRef(strings);
  useEffect(() => {
    stringsRef.current = strings;
  }, [strings]);
  const actionsRef = useRef(resolvedActions);
  useEffect(() => {
    actionsRef.current = resolvedActions;
  }, [resolvedActions]);

  const [open, setOpen] = useState(false);
  const isOpen = open && !hidden;
  const [conversation, setConversation] = useState<Saved | null>(null);
  const [pending, setPending] = useState<{ sessionId: string; msgs: Msg[]; priorCount: number; priorSyncedMaxId: number } | null>(null);
  const { sessionId, mode = "ai", started } = conversation ?? {};
  const savedMsgs = conversation?.msgs ?? [];
  const unsaved = pending && pending.sessionId === sessionId ? pending.msgs : [];
  const pendingSyncedUserIdx = pending && pending.sessionId === sessionId
    ? (() => {
        const pendingUser = unsaved.find((m) => m.role === "user");
        return pendingUser
          ? findPendingSyncedUserIndex(
              savedMsgs,
              pendingUser,
              pending.priorCount,
              pending.priorSyncedMaxId,
              conversation?.syncedMaxId ?? 0,
              false,
            )
          : -1;
      })()
    : -1;
  const msgs = [...savedMsgs, ...unsaved.filter((message) => {
    if (savedMsgs.some((saved) => saved.turnId === message.turnId && saved.role === message.role)) return false;
    if (message.role === "user" && pendingSyncedUserIdx >= 0) return false;
    return true;
  })];
  const lastReply = savedMsgs.at(-1);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [locating, setLocating] = useState(false);
  const [failed, setFailed] = useState("");
  const [handoffUnavailableFor, setHandoffUnavailableFor] = useState<string | null>(null);
  const handoffUnavailable = Boolean(sessionId && handoffUnavailableFor === sessionId);
  const fallbackPhone = contact?.phone ?? "";
  const phonePosition = fallbackPhone ? failed.indexOf(fallbackPhone) : -1;
  const conversationRef = useRef<Saved | null>(null);
  const locationRequest = useRef<symbol | null>(null);
  const memoryOnly = useRef(false);
  const mutationSeq = useRef(0);
  // the typed message whose last send was not accepted; sending the same text again is a retry and keeps its clientMessageId
  const retry = useRef<{ sessionId: string; text: string; id: string } | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const headerFab = useRef<HTMLButtonElement>(null);
  const floatingFab = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);

  const showConversation = useCallback((saved: Saved | null) => {
    conversationRef.current = saved;
    setConversation(saved);
  }, []);

  const latestConversation = useCallback(() => {
    const stored = readSaved("localStorage", storageKey, baseApiUrl);
    return memoryOnly.current || stored === undefined ? conversationRef.current : stored;
  }, [storageKey, baseApiUrl]);

  const saveConversation = useCallback((saved: Saved) => {
    saved = { ...saved, apiUrl: baseApiUrl, msgs: saved.msgs.map((m) => m.at ? m : { ...m, at: Date.now() }) };
    try {
      localStorage.setItem(storageKey, JSON.stringify(saved));
      memoryOnly.current = false;
    } catch {
      // Keep the active chat usable when browser storage is unavailable or full.
      memoryOnly.current = true;
    }
    showConversation(saved);
  }, [showConversation, storageKey, baseApiUrl]);

  const syncFromServer = useCallback(async (id: string, onlyIfHumanOrUnread = false) => {
    const startedSeq = mutationSeq.current;
    const startedRev = latestConversation()?.rev ?? 0;
    try {
      const res = await fetch(`${baseApiUrl}/chat/${id}/messages`, { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as {
        mode?: unknown;
        hasEverHuman?: unknown;
        messages?: Array<{ id?: unknown; role?: unknown; content?: unknown; at?: unknown }>;
      };
      if ((data.mode !== "ai" && data.mode !== "human") || !Array.isArray(data.messages)) return;
      const serverMode: Mode = data.mode;
      let serverMaxId = 0;
      const serverMsgs: Msg[] = data.messages.flatMap((m) => {
        if ((m.role !== "user" && m.role !== "assistant" && m.role !== "agent") || typeof m.content !== "string") return [];
        const at = typeof m.at === "number" && Number.isFinite(m.at) ? m.at : Date.now();
        if (typeof m.id === "number" && Number.isFinite(m.id) && m.id > serverMaxId) serverMaxId = m.id;
        return [{
          at,
          role: m.role,
          content: m.content,
          ...(m.role === "agent" && typeof m.id === "number" ? { id: m.id } : {}),
        }];
      });
      await withChatLock(storageKey, () => {
        const saved = latestConversation();
        if (!saved || saved.sessionId !== id) return;
        const concurrentMutation = mutationSeq.current !== startedSeq || (saved.rev ?? 0) !== startedRev;
        const baselineSeen = saved.seen ?? newestReply(saved.msgs);
        const serverNewest = newestReply(serverMsgs);
        const localNewest = newestReply(saved.msgs);
        if (onlyIfHumanOrUnread && (concurrentMutation || (serverMode !== "human" && serverNewest <= baselineSeen))) return;
        const lastSaved = saved.msgs.at(-1);
        const lastServer = serverMsgs.at(-1);
        const lastSavedAction = lastSaved?.role === "assistant"
          ? resolveMessageAction(lastSaved, actionsRef.current)
            ?? (typeof lastSaved.action === "string" && lastSaved.action.trim() ? lastSaved.action.trim() : undefined)
          : undefined;
        if (lastSaved && lastSavedAction && lastServer?.role === "assistant" && lastServer.content === lastSaved.content) {
          serverMsgs[serverMsgs.length - 1] = attachMessageAction(
            {
              ...lastServer,
              ...(lastSaved.turnId ? { turnId: lastSaved.turnId } : {}),
            },
            lastSavedAction,
            actionsRef.current,
          );
        }
        // Preserve only live SSE replies newer than the latest server message id (old replies truncated past the 200-row cap stay dropped).
        const newerLocalAgents = saved.msgs.filter((m) => m.role === "agent" && (m.id ?? 0) > serverMaxId);
        const localTurnMsgs: Msg[] = [];
        if (concurrentMutation) {
          // Match each saved message against at most one server slot via a consumed-index set so both
          // duplicate identical questions and saveReply's splice(question+1, 0, assistant) reordering reconcile cleanly.
          const consumed = new Set<number>();
          for (const m of saved.msgs) {
            if (m.role === "notice") continue;
            if (m.role === "agent") {
              if (m.id !== undefined) {
                const idx = serverMsgs.findIndex((s, i) => !consumed.has(i) && s.role === "agent" && s.id === m.id);
                if (idx >= 0) consumed.add(idx);
              }
              continue;
            }
            if (m.turnId) {
              const existingIdx = serverMsgs.findIndex((s, i) => !consumed.has(i) && s.role === m.role && s.turnId === m.turnId);
              if (existingIdx >= 0) {
                consumed.add(existingIdx);
                continue;
              }
            }
            const idx = serverMsgs.findIndex((s, i) => !consumed.has(i) && !s.turnId && matchesServerMessage(s, m));
            if (idx >= 0) {
              if (m.turnId) serverMsgs[idx] = { ...serverMsgs[idx], turnId: m.turnId };
              consumed.add(idx);
            } else if (m.turnId) {
              localTurnMsgs.push(m);
            }
          }
        }
        const mergedMsgs = [...serverMsgs, ...newerLocalAgents, ...localTurnMsgs];
        const targetMode: Mode = concurrentMutation || localNewest > serverMaxId ? saved.mode : serverMode;
        const updatedSyncedMaxId = Math.max(saved.syncedMaxId ?? 0, serverMaxId);
        const merged: Saved = {
          ...saved,
          mode: targetMode,
          started: saved.started || mergedMsgs.length > 0,
          seen: baselineSeen,
          everHuman: Boolean(saved.everHuman || data.hasEverHuman || targetMode === "human" || newestReply(mergedMsgs) > 0),
          ...(updatedSyncedMaxId > 0 ? { syncedMaxId: updatedSyncedMaxId } : {}),
          msgs: mergedMsgs,
        };
        saveConversation(merged);
      });
    } catch {
      // Keep local transcript usable when offline or before a session exists on the server.
    }
  }, [baseApiUrl, latestConversation, saveConversation, storageKey]);

  const openChat = () => {
    setOpen(true);
    onEvent?.("chat_open");
    void withChatLock(storageKey, () => {
      const saved = latestConversation();
      const legacy = readSaved("sessionStorage", storageKey, baseApiUrl);
      let active = saved;
      if (!saved && legacy && (legacy.started || legacy.msgs.some((message) => !message.pending))) {
        active = { ...legacy, msgs: legacy.msgs.filter((message) => !message.pending) };
        saveConversation(active);
      } else showConversation(saved);
      if (!memoryOnly.current) {
        try { sessionStorage.removeItem(storageKey); } catch {}
      }
      if (active?.sessionId) void syncFromServer(active.sessionId, false);
    });
  };

  const startConversation = () => withChatLock(storageKey, () => {
    const saved = latestConversation();
    if (saved) {
      showConversation(saved);
      return saved;
    }

    // Merely opening the chat should not replace a conversation a legacy tab can still restore.
    const created: Saved = { sessionId: newId(), msgs: [], mode: "ai", started: false };
    saveConversation(created);
    return created;
  });

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if ((open || conversationRef.current) && (event.key === storageKey || event.key === null)) {
        showConversation(latestConversation());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [open, latestConversation, showConversation, storageKey]);

  // A conversation that is with a person is followed from the moment a page loads, with the chat window closed:
  // the support team sees the customer online, and a reply shows on the chat button. A session that was handed to
  // a person before (now cached as AI) makes a single one-shot check for late replies without opening an idle SSE
  // stream; a pure-AI session makes no network request until the chat window is opened.
  useEffect(() => {
    void withChatLock(storageKey, () => {
      const saved = latestConversation();
      if (!saved?.started) return;
      if (saved.mode === "human") {
        // saved before replies were counted: the ones it holds have been read
        if (saved.seen === undefined) saveConversation({ ...saved, seen: newestReply(saved.msgs), everHuman: true });
        else showConversation(saved);
        return;
      }
      if (wasEverHuman(saved)) {
        void syncFromServer(saved.sessionId, true);
      }
    });
  }, [latestConversation, saveConversation, showConversation, storageKey, syncFromServer]);

  const remember = useCallback((id: string, update: (saved: Saved) => Saved, countMutation = true) => withChatLock(storageKey, () => {
    if (conversationRef.current?.sessionId !== id) return;
    const saved = latestConversation();
    if (saved?.sessionId !== id) {
      showConversation(saved);
      return;
    }
    const updated = update(saved);
    if (updated === saved) showConversation(saved);
    else if (countMutation) {
      mutationSeq.current++;
      saveConversation({ ...updated, rev: (saved.rev ?? 0) + 1 });
    } else {
      saveConversation(updated);
    }
  }), [latestConversation, saveConversation, showConversation, storageKey]);

  const withMode = useCallback((saved: Saved, targetMode: Mode): Saved => {
    if (targetMode === saved.mode) return saved;
    return {
      ...saved,
      mode: targetMode,
      everHuman: saved.everHuman || targetMode === "human",
      msgs: [...saved.msgs, { role: "notice", content: targetMode === "human" ? stringsRef.current.humanJoined : stringsRef.current.humanEnded }],
    };
  }, []);

  // replies from the support team and mode changes arrive as server-sent events
  useEffect(() => {
    if (hidden || !started || !sessionId) return;
    let events: EventSource;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let delay = 3000;
    let disposed = false;
    const connect = () => {
      retryTimer = undefined;
      const afterId = Math.max(
        conversationRef.current?.msgs.reduce((max, m) => m.role === "agent" ? Math.max(max, m.id ?? 0) : max, 0) ?? 0,
        conversationRef.current?.seen ?? 0,
        conversationRef.current?.syncedMaxId ?? 0,
      );
      events = new EventSource(`${baseApiUrl}/chat/${sessionId}/events?after=${afterId}`);
      events.addEventListener("mode", (e) => {
        const { mode: targetMode } = JSON.parse(e.data);
        void remember(sessionId, (saved) => withMode(saved, targetMode));
      });
      events.addEventListener("message", (e) => {
        const id = Number(e.lastEventId);
        const { content } = JSON.parse(e.data);
        void remember(sessionId, (saved) =>
          id <= (saved.syncedMaxId ?? 0) || saved.msgs.some((message) => message.role === "agent" && message.id === id)
            ? saved
            : { ...saved, msgs: [...saved.msgs, { role: "agent", content, id }] });
      });
      events.addEventListener("open", () => { delay = 3000; });
      events.addEventListener("error", () => {
        // CONNECTING already retries natively. An HTTP rejection can leave the source CLOSED.
        if (disposed || events.readyState !== EventSource.CLOSED || retryTimer !== undefined) return;
        retryTimer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 60_000);
      });
    };
    connect();
    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      events.close();
    };
  }, [baseApiUrl, hidden, started, sessionId, remember, withMode]);

  useEffect(() => {
    if (isOpen) logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [isOpen, conversation?.msgs, pending, failed]);

  useEffect(() => {
    if (isOpen) inputRef.current?.focus();
  }, [isOpen]);

  // Replies from the support team count as unread until the customer has them on screen: the chat window open,
  // in the tab that is in front. A window left open in a tab behind does not mark them read for the other tabs.
  const visible = useSyncExternalStore(onVisibility, pageVisible, () => true);
  const newest = newestReply(savedMsgs);
  const seen = conversation?.seen ?? 0;
  const unread = isOpen ? 0 : savedMsgs.filter((m) => m.role === "agent" && (m.id ?? 0) > seen).length;
  useEffect(() => {
    if (isOpen && visible && sessionId && newest > seen) void remember(sessionId, (saved) => ({ ...saved, seen: newest }), false);
  }, [isOpen, visible, sessionId, newest, seen, remember]);

  // On phones the panel fills the screen. While it is open the page behind does not scroll, and the
  // panel follows the part of the screen that stays visible, so the input is not left under the on-screen keyboard.
  useEffect(() => {
    if (!isOpen) return;
    const panel = panelRef.current;
    if (!panel) return;
    const view = window.visualViewport;
    const fit = () => {
      panel.style.setProperty("--chat-top", `${view!.offsetTop}px`);
      panel.style.setProperty("--chat-height", `${view!.height}px`);
    };
    // filling the screen, the chat is modal (Tab stays inside it, see the panel's onKeyDown)
    const phone = window.matchMedia("(max-width: 1100px)");
    const inShadow = typeof ShadowRoot !== "undefined" && panel.getRootNode() instanceof ShadowRoot;
    let savedBodyOverflow: string | null = null;
    const syncBodyScrollLock = (locked: boolean) => {
      if (!inShadow) return;
      if (locked && savedBodyOverflow === null) {
        savedBodyOverflow = document.body.style.overflow;
        document.body.style.overflow = "hidden";
      } else if (!locked && savedBodyOverflow !== null) {
        document.body.style.overflow = savedBodyOverflow;
        savedBodyOverflow = null;
      }
    };
    const modal = () => {
      if (phone.matches) panel.setAttribute("aria-modal", "true");
      else panel.removeAttribute("aria-modal");
      syncBodyScrollLock(phone.matches);
    };
    modal();
    phone.addEventListener("change", modal);
    document.body.classList.add("chat-open");
    if (view) {
      fit();
      view.addEventListener("resize", fit);
      view.addEventListener("scroll", fit);
    }
    return () => {
      document.body.classList.remove("chat-open");
      syncBodyScrollLock(false);
      phone.removeEventListener("change", modal);
      panel.removeAttribute("aria-modal");
      view?.removeEventListener("resize", fit);
      view?.removeEventListener("scroll", fit);
    };
  }, [isOpen]);

  useEffect(() => {
    if (!hidden) return;
    locationRequest.current = null;
    setLocating(false);
    setOpen(false);
  }, [hidden]);

  useEffect(() => () => { locationRequest.current = null; }, []);

  const stopLocating = () => {
    locationRequest.current = null;
    setLocating(false);
  };

  const close = () => {
    stopLocating();
    setOpen(false);
    const launcher = headerFab.current?.getClientRects().length ? headerFab.current : floatingFab.current;
    launcher?.focus();
  };

  async function send(text: string, location?: ChatLocation, review?: Msg) {
    if (!text || busy) return;
    stopLocating();
    setBusy(true);
    const current = await startConversation();
    const { sessionId: activeSessionId } = current;
    // Never confirm a different summary that another tab just saved.
    const reviewAction = resolveMessageAction(review, actionsRef.current);
    const currentLast = current.msgs.at(-1);
    const currentAction = resolveMessageAction(currentLast, actionsRef.current);
    if (review && (current.mode !== "ai" || currentLast?.turnId !== review.turnId ||
        currentLast?.content !== review.content || !reviewAction || currentAction !== reviewAction)) {
      setBusy(false);
      return;
    }
    const typed = !location && !review;
    const retried = typed && retry.current?.sessionId === activeSessionId && retry.current.text === text ? retry.current.id : null;
    const clientMessageId = retried ?? newId();
    // a location share or action button in between leaves the typed message's retry in place
    if (typed) retry.current = null;
    const keepForRetry = () => {
      if (typed) retry.current = { sessionId: activeSessionId, text, id: clientMessageId };
    };
    const mine: Msg = { role: "user", content: text, turnId: clientMessageId, ...(location && { isLocation: true }) };
    const history = [...current.msgs, mine];
    const priorCount = current.msgs.length;
    const priorSyncedMaxId = current.syncedMaxId ?? 0;
    let assistant: Msg = { role: "assistant", content: "", turnId: mine.turnId };
    setPending({ sessionId: activeSessionId, msgs: current.mode === "human" ? [mine] : [mine, assistant], priorCount, priorSyncedMaxId });
    if (!location && !review) setInput("");
    setFailed("");
    let reply = "";
    let accepted = false;
    let deferredMine = false;
    let unknownDelivery = false;
    const saveReply = () => remember(activeSessionId, (saved) => {
      const updatedMsgs = saved.msgs.slice();
      if (deferredMine) {
        const candidateIdx = findPendingSyncedUserIndex(
          updatedMsgs,
          mine,
          priorCount,
          priorSyncedMaxId,
          saved.syncedMaxId ?? 0,
          true,
        );
        const next = candidateIdx >= 0 ? updatedMsgs[candidateIdx + 1] : undefined;
        if (candidateIdx >= 0 && next && !next.turnId && next.role === "assistant" && next.content === reply) {
          updatedMsgs[candidateIdx] = {
            ...updatedMsgs[candidateIdx],
            turnId: mine.turnId,
            ...(mine.isLocation ? { isLocation: true } : {}),
          };
          updatedMsgs[candidateIdx + 1] = { ...next, ...assistant, content: reply };
        } else {
          const joined = current.mode === "ai" ? updatedMsgs.findIndex((m, i) => i >= priorCount && m.role === "notice") : -1;
          updatedMsgs.splice(joined < 0 ? updatedMsgs.length : joined, 0, mine, { ...assistant, content: reply });
        }
        return { ...saved, started: true, msgs: updatedMsgs };
      }
      const question = updatedMsgs.findIndex((message) => message.turnId === mine.turnId);
      if (question < 0) return saved;
      // Another tab may have sent its question before this answer finished streaming, or a reopen sync
      // may already have loaded this server reply right after the question.
      const next = updatedMsgs[question + 1];
      if (next && !next.turnId && next.role === "assistant" && next.content === reply) {
        updatedMsgs[question + 1] = { ...next, ...assistant, content: reply };
      } else {
        updatedMsgs.splice(question + 1, 0, { ...assistant, content: reply });
      }
      return { ...saved, msgs: updatedMsgs };
    });
    try {
      const res = await fetch(`${baseApiUrl}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: activeSessionId,
          locale: await requestLocale(),
          clientMessageId,
          // the support team's replies count as the service side, so the AI knows what they said;
          // the API caps every message at MAX_CHARS, so long replies are cut and the chat can go on
          messages: history
            .filter((m) => m.role !== "notice")
            .slice(-MAX_HISTORY)
            .map((m) => ({
              role: m.role === "user" ? "user" : "assistant",
              content: m.content.slice(0, MAX_CHARS),
              ...(m === mine && location && { location }),
            })),
        }),
      });
      const limit = await chatLimitMessage(res);
      if (limit) {
        setFailed(limit);
        if (typed) setInput(text);
        keepForRetry();
        return;
      }
      if (!res.ok || !res.body) {
        unknownDelivery = !res.ok && await deliveryUnknown(res);
        throw new Error(`HTTP ${res.status}`);
      }
      const responseIsJson = isJson(res);
      await remember(activeSessionId, (saved) => {
        // A handoff event can arrive before the HTTP response that confirms this question,
        // or a reopen sync while POST /chat was in flight may already have fetched this user message.
        const updatedMsgs = saved.msgs.slice();
        const syncedIdx = findPendingSyncedUserIndex(
          updatedMsgs,
          mine,
          priorCount,
          priorSyncedMaxId,
          saved.syncedMaxId ?? 0,
          false,
        );
        if (syncedIdx >= 0) {
          updatedMsgs[syncedIdx] = {
            ...updatedMsgs[syncedIdx],
            turnId: mine.turnId,
            ...(mine.isLocation ? { isLocation: true } : {}),
          };
          return { ...saved, started: true, msgs: updatedMsgs };
        }
        // If a reopen sync brought back a matching user message that already has an assistant reply,
        // wait until we read this response's reply text to tell whether it is an earlier turn or this turn.
        if (
          !responseIsJson &&
          findPendingSyncedUserIndex(updatedMsgs, mine, priorCount, priorSyncedMaxId, saved.syncedMaxId ?? 0, true) >= 0
        ) {
          deferredMine = true;
          return { ...saved, started: true };
        }
        const joined = current.mode === "ai" ? updatedMsgs.findIndex((m, i) => i >= priorCount && m.role === "notice") : -1;
        updatedMsgs.splice(joined < 0 ? updatedMsgs.length : joined, 0, mine);
        return { ...saved, started: true, msgs: updatedMsgs };
      });
      accepted = true;
      if (responseIsJson) {
        const { mode: targetMode } = await res.json();
        await remember(activeSessionId, (saved) => withMode(saved, targetMode));
        return;
      }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        reply += value;
        setPending({ sessionId: activeSessionId, msgs: [{ ...assistant, content: reply }], priorCount, priorSyncedMaxId });
      }
      if (!reply) throw new Error("empty reply");
      const actionHeader = res.headers.get("X-Chat-Action")?.trim();
      if (actionHeader) {
        assistant = attachMessageAction(assistant, actionHeader, actionsRef.current);
      }
      await saveReply();
    } catch {
      setFailed(stringsRef.current.error);
      if (reply) {
        await saveReply();
      } else if (!accepted && typed) {
        setInput(text);
        if (!unknownDelivery) keepForRetry();
      }
    } finally {
      setPending(null);
      setBusy(false);
    }
  }

  function sendLocation() {
    if (!effectiveEnableLocation || busy || locationRequest.current) return;
    const geolocation = navigator.geolocation;
    if (!geolocation) {
      setFailed(stringsRef.current.locationUnsupported ?? "");
      return;
    }

    const request = Symbol();
    locationRequest.current = request;
    setLocating(true);
    setFailed("");

    const finishLocation = () => {
      if (locationRequest.current !== request) return false;
      stopLocating();
      return true;
    };

    geolocation.getCurrentPosition(({ coords: { latitude, longitude, accuracy }, timestamp }) => {
      if (finishLocation()) void send(stringsRef.current.myLocation ?? "", { latitude, longitude, accuracy, timestamp });
    }, (error) => {
      if (!finishLocation()) return;
      if (error.code === 1) setFailed(stringsRef.current.locationDenied ?? "");
      else if (error.code === 3) setFailed(stringsRef.current.locationTimeout ?? "");
      else setFailed(stringsRef.current.locationUnavailable ?? "");
    }, { enableHighAccuracy: true, timeout: LOCATION_TIMEOUT });
  }

  async function askForPerson() {
    if (busy) return;
    stopLocating();
    setBusy(true);
    setFailed("");
    try {
      const { sessionId: activeSessionId } = await startConversation();
      const res = await fetch(`${baseApiUrl}/chat/handoff`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: activeSessionId, locale: await requestLocale() }),
      });
      const limit = await chatLimitMessage(res);
      if (limit) {
        setFailed(limit);
        return;
      }
      if (await isHandoffUnavailable(res)) {
        setHandoffUnavailableFor(activeSessionId);
        setFailed(stringsRef.current.humanUnavailable ?? stringsRef.current.humanError);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { mode?: Mode; prompt?: string };
      if (data.mode === "ai" && typeof data.prompt === "string") {
        await remember(activeSessionId, (saved) => ({
          ...saved,
          started: true,
          msgs: [...saved.msgs, { role: "assistant", content: data.prompt!, turnId: newId() }],
        }));
        inputRef.current?.focus();
        return;
      }
      await remember(activeSessionId, (saved) => withMode({ ...saved, started: true }, "human"));
    } catch {
      setFailed(stringsRef.current.humanError);
    } finally {
      setBusy(false);
    }
  }

  const chatIcon = icons?.chat ?? <DefaultChatIcon />;
  const pinIcon = icons?.pin ?? <DefaultPinIcon />;
  const sendIcon = icons?.send ?? <DefaultSendIcon />;
  const closeIcon = icons?.close ?? <DefaultCloseIcon />;

  const launcher = (ref: Ref<HTMLButtonElement>, className: string) => (
    <button
      ref={ref}
      type="button"
      className={className}
      aria-expanded={isOpen}
      aria-controls="chat-panel"
      aria-label={isOpen ? strings.close : unread ? strings.openUnread(unread) : strings.open}
      onClick={() => (isOpen ? close() : openChat())}
    >
      {chatIcon}
      {unread > 0 && <span className="chat-unread">{unread}</span>}
    </button>
  );

  const pendingActionKey =
    mode === "ai" &&
    lastReply?.role === "assistant" &&
    !pending
      ? resolveMessageAction(lastReply, resolvedActions)
      : undefined;
  const pendingAction = pendingActionKey && resolvedActions ? resolvedActions[pendingActionKey] : null;

  if (hidden) {
    return <>{typeof children === "function" ? children(null) : children}</>;
  }

  return (
    <>
      {typeof children === "function" ? children(launcher(headerFab, "chat-fab")) : children}
      {launcher(floatingFab, "chat-fab chat-fab-floating")}
      <section
        ref={panelRef}
        id="chat-panel"
        className="chat-panel"
        role="dialog"
        aria-labelledby="chat-title"
        hidden={!isOpen}
        onKeyDown={(e) => {
          if (e.key === "Escape") close();
          if (e.key === "Tab" && e.currentTarget.hasAttribute("aria-modal")) {
            const stops = e.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), textarea, a[href]");
            const first = stops[0], last = stops[stops.length - 1];
            const rootNode = e.currentTarget.getRootNode();
            const activeElement = "activeElement" in rootNode ? (rootNode as Document | ShadowRoot).activeElement : document.activeElement;
            if (activeElement === (e.shiftKey ? first : last)) {
              e.preventDefault();
              (e.shiftKey ? last : first).focus();
            }
          }
        }}
      >
        <header className="chat-head">
          <div>
            <strong id="chat-title">{strings.title}</strong>
            <small>{mode === "human" ? strings.subHuman : strings.sub}</small>
          </div>
          {effectiveEnableHandoff && mode === "ai" && !handoffUnavailable && (
            <button type="button" className="chat-human" onClick={askForPerson} disabled={busy}>{strings.human}</button>
          )}
          <button type="button" className="chat-x" aria-label={strings.close} onClick={close}>
            {closeIcon}
          </button>
        </header>
        <div className="chat-log" ref={logRef} aria-live="polite">
          <p className="chat-msg bot">{withLinks(strings.greeting)}</p>
          {msgs.map((m, i) =>
            m.role === "notice" ? (
              <p key={i} className="chat-msg sys">{withLinks(m.content)}</p>
            ) : m.role === "agent" ? (
              <p key={i} className="chat-msg agent"><small className="who">{strings.agent}</small>{withLinks(m.content)}</p>
            ) : (
              <p key={i} className={`chat-msg ${m.role === "user" ? "me" : "bot"}`}>
                {m.isLocation ? <span className="chat-position">{pinIcon}<span>{withLinks(m.content)}</span></span>
                  : m.content ? withLinks(m.content) : <span className="chat-dots" role="img" aria-label={strings.typing}><i /><i /><i /></span>}
              </p>
            ),
          )}
          {pendingAction && lastReply && (
            <button
              type="button"
              className={[pendingAction.className, "chat-confirm"].filter(Boolean).join(" ")}
              disabled={busy}
              onClick={() => void send(pendingAction.message ?? pendingAction.label, undefined, lastReply)}
            >
              {pendingAction.label}
            </button>
          )}
          {failed && (
            <p className="chat-msg err" role="alert">
              {phonePosition < 0 ? withLinks(failed) : (
                <>
                  {withLinks(failed.slice(0, phonePosition))}
                  <a
                    href={resolveContactHref(fallbackPhone, contact?.telHref)}
                    onClick={() => onEvent?.("call_click", { place: "chat" })}
                    style={{ textDecoration: "underline" }}
                  >
                    {fallbackPhone}
                  </a>
                  {withLinks(failed.slice(phonePosition + fallbackPhone.length))}
                </>
              )}
            </p>
          )}
        </div>
        {effectiveEnableLocation && (
          <button type="button" className="chat-location" onClick={sendLocation} disabled={busy || locating} aria-busy={locating}>
            {pinIcon} {locating ? strings.locating : strings.sendLocation}
          </button>
        )}
        <form
          className="chat-form"
          onSubmit={(e) => {
            e.preventDefault();
            void send(input.trim());
          }}
        >
          <textarea
            ref={inputRef}
            rows={1}
            maxLength={MAX_CHARS}
            value={input}
            placeholder={strings.placeholder}
            aria-label={strings.placeholder}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send(input.trim());
              }
            }}
          />
          <button type="submit" className="chat-send" disabled={busy || !input.trim()} aria-label={strings.send}>
            {sendIcon}
          </button>
        </form>
        <small className="chat-note">{strings.note}</small>
      </section>
    </>
  );
}
