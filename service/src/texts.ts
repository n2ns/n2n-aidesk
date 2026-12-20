import type { HandoffPlugin, Place, Role } from "@n2ns/aidesk-core";
import { accuracyNote, type AccuracyFormats, type DefaultHandoffPluginOptions } from "@n2ns/aidesk-core/helpers";
import type { LanguageTexts, ServiceConfig, StaffTexts } from "./config.js";

// One text of every language that configures it: { locale: text }.
export function perLocale<K extends keyof LanguageTexts>(config: ServiceConfig, key: K): Record<string, NonNullable<LanguageTexts[K]>> | undefined {
  const entries = config.languages.flatMap((l) => (l.texts[key] !== undefined ? [[l.locale, l.texts[key]!] as const] : []));
  return entries.length ? Object.fromEntries(entries) : undefined;
}

// The texts of the Telegram private chats, per text and locale.
export function botTexts(config: ServiceConfig) {
  const out: Record<string, Record<string, string>> = {};
  for (const language of config.languages) {
    for (const [key, value] of Object.entries(language.texts.telegram ?? {})) {
      (out[key] ??= {})[language.locale] = value;
    }
  }
  return out;
}

const fill = (template: string, values: Record<string, string | number>) =>
  template.replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? String(values[name]) : whole));

const BUILT_IN_SPEAKERS = {
  en: { user: "Customer", assistant: "AI", agent: "Agent" },
  zh: { user: "客户", assistant: "AI", agent: "客服" },
};

// The configured staff texts as overrides of createDefaultHandoffPlugin's: templates become functions, and the rest of
// the texts stay the built-in ones of the staff language.
export function staffOverrides(
  texts: StaffTexts,
  language: "en" | "zh",
  base: HandoffPlugin["staff"],
  accuracyFormats?: AccuracyFormats,
): NonNullable<DefaultHandoffPluginOptions["staff"]> {
  const out: NonNullable<DefaultHandoffPluginOptions["staff"]> = {};
  for (const key of ["replyHint", "history", "noHistory", "deliveryFailed"] as const) {
    if (texts[key] !== undefined) out[key] = texts[key];
  }
  if (texts.languageName) out.languageName = texts.languageName;
  if (texts.historyLine !== undefined || texts.speakers) {
    const speakers = { ...BUILT_IN_SPEAKERS[language], ...texts.speakers };
    const line = texts.historyLine ?? (language === "zh" ? "{speaker}：{content}" : "{speaker}: {content}");
    out.historyLine = (role: Role, content: string) => fill(line, { speaker: speakers[role], content });
  }
  if (texts.client) {
    const client = texts.client;
    out.client = (channel) => client[channel ?? "web"] ?? base.client(channel);
  }
  if (texts.heading) {
    const heading = texts.heading;
    out.heading = (channel) => heading[channel ?? "web"] ?? base.heading(channel);
  }
  if (texts.source) out.source = texts.source;
  if (texts.contact !== undefined) {
    const contact = texts.contact;
    out.contact = (value) => fill(contact, { contact: value });
  }
  if (texts.label !== undefined) {
    const label = texts.label;
    out.label = (value) => fill(label, { label: value });
    // the note already names the label when one of its lines is that label line
    out.noteHasLabel = (note, value) => note.split("\n").some((l) => l.trim() === fill(label, { label: value }).trim());
  }
  if (texts.customer !== undefined) {
    const customer = texts.customer;
    out.customer = (value) => fill(customer, { text: value });
  }
  if (texts.customerLocation !== undefined) {
    const customerLocation = texts.customerLocation;
    out.customerLocation = (place: Place) => fill(customerLocation, { accuracy: accuracyNote(place.accuracy, language, accuracyFormats) });
  }
  if (texts.presence) {
    const { idle, ...plain } = texts.presence;
    out.presence = { ...plain, ...(idle !== undefined ? { idle: (minutes: number) => fill(idle, { minutes }) } : {}) };
  }
  return out;
}

// The operations alert of a model API status, in the staff language: its cooldown key and text, or nothing for a
// status that is not about the key or the balance.
export function modelAlert(status: number, language: "en" | "zh"): { key: string; text: string } | undefined {
  if (status !== 401 && status !== 402 && status !== 403) return undefined;
  const balance = status === 402;
  const text = language === "zh"
    ? `n2n-aidesk 调用模型接口：${balance ? "余额不足" : "鉴权失败"}（HTTP ${status}）。`
    : `n2n-aidesk model API: ${balance ? "insufficient balance" : "authentication failed"} (HTTP ${status}).`;
  return { key: balance ? "balance" : "auth", text };
}
