import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ACTION_NAME_RE } from "@n2ns/aidesk-tools";

// The configuration file of one service instance (JSON). Relative file paths are read relative to the file.
export type ServiceConfig = {
  listen: { host: string; port: number };
  // trust X-Forwarded-For from a reverse proxy, so rate limits see the visitor's address (default false)
  trustProxy: boolean | number;
  databasePath: string;
  // the site origins allowed to call the chat API from a browser
  origins: string[];
  // extraBody: merged into every model request as it is (for example { "thinking": { "type": "disabled" } })
  model: { baseUrl: string; apiKey: string; model: string; maxTokens: number; extraBody?: Record<string, unknown> };
  maxConcurrentModelRequests: number;
  // the AI's instructions and the files of its knowledge, read at start into the system prompt;
  // handoffToolDescription: replaces the description of transfer_to_human (needs telegram)
  assistant: { instructions: string; knowledge: string[]; handoffToolDescription?: string };
  // the rate limits and the idle handback; daily counts restart at midnight utcOffsetMinutes from UTC
  limits: { ipDaily: number; sessionDaily: number; messageMinute: number; handoffMinute: number; idleMinutes: number; utcOffsetMinutes: number };
  // the web channel: open chat streams allowed per conversation, and whether the window shows the share-location button (default false)
  web: { maxStreamsPerSession: number; enableLocation: boolean };
  // the site's languages; the first is the default. handoffPhrases: phrases that announce a handoff in that language;
  // texts: the customer-facing texts of the language (a language other than en or zh needs all of them)
  languages: { locale: string; handoffPhrases: string[]; texts: LanguageTexts }[];
  // phone-number recognition: country calling code (digits), local trunk prefix, extra digit sets read as 0-9
  phone?: { countryCode: string; trunkPrefix?: string; digitSets: string[] };
  // whether a message that only shares a location counts toward the daily message limit (default true)
  locationCountsTowardDailyLimit: boolean;
  // action buttons: label and the message sent when pressed, per language
  actions: { name: string; label: Record<string, string>; message: Record<string, string> }[];
  // the site: its MCP server or OpenAPI document (one of them), the shared secret, and the URL events are sent to.
  // settingsTool: the site tool read once per turn for that turn's settings (see site-settings.ts); beforeTurnTool and
  // afterTurnTool: the site tools called before the model and with its final reply (see turn-hooks.ts). None of them is
  // offered to the model.
  site?: { mcpUrl?: string; openApiUrl?: string; secret: string; eventsUrl?: string; settingsTool?: string; beforeTurnTool?: string; afterTurnTool?: string;
    // with mcpUrl: how often the site's resources are read again, and how many found ones a turn gets
    knowledge?: { refreshMinutes: number; results: number } };
  // the token of the records API (Authorization: Bearer <adminToken>); without it the API is off
  adminToken?: string;
  // the Telegram chat that gets operations alerts (the model API refusing the key or the balance), sent by the bot
  alerts?: { telegramChatId: string };
  // the Telegram support group (and optionally private chats with the bot); without it there is no handoff
  // staffLanguage: the language of the texts staff read in the support group (default "en")
  // notices and staffTexts replace the built-in texts of the support group (see StaffTexts)
  telegram?: {
    botToken: string; supportChatId: string; webhookSecret: string; privateChats: boolean; staffLanguage: "en" | "zh";
    notices: Partial<Record<NoticeKey, string>>; staffTexts: StaffTexts;
  };
};

export const TEXT_KEYS = ["connecting", "askContact", "toolError", "failureNote", "minuteLimit", "dayLimit", "locationAccuracy"] as const;
export const BOT_TEXT_KEYS = ["welcome", "unsupported", "unavailable", "humanActive", "myLocation", "noHuman"] as const;
// the bot texts a language other than en or zh needs when private chats are on (noHuman falls back to the first language's)
const REQUIRED_BOT_TEXT_KEYS = ["welcome", "unsupported", "unavailable", "humanActive", "myLocation"] as const;
export const NOTICE_KEYS = [
  "closed", "unknownCommand", "humanNonText", "closedNonText", "reopenedWeb", "reopenedTelegram", "anonymousAdminReminder", "mainAreaReminder",
] as const;
type NoticeKey = (typeof NOTICE_KEYS)[number];

// locationAccuracy: the note after a shared location, where {meters} is the accuracy ("" + spacing and brackets are the
// text's own). telegram: the texts of private chats with the bot.
export type LanguageTexts = Partial<Record<(typeof TEXT_KEYS)[number], string>> & {
  telegram?: Partial<Record<(typeof BOT_TEXT_KEYS)[number], string>>;
};

// The texts staff read in the support group. Templates: historyLine "{speaker}", "{content}"; contact "{contact}";
// label "{label}"; customer "{text}"; customerLocation "{accuracy}" (the accuracy note in staffLanguage, "" without one);
// presenceIdle "{minutes}". client and heading are per channel ("web", "telegram").
export type StaffTexts = {
  languageName?: Record<string, string>;
  speakers?: { user?: string; assistant?: string; agent?: string };
  historyLine?: string;
  client?: Record<string, string>;
  heading?: Record<string, string>;
  source?: { button?: string; system?: string; customerRequest?: string };
  replyHint?: string;
  contact?: string;
  label?: string;
  history?: string;
  noHistory?: string;
  customer?: string;
  customerLocation?: string;
  presence?: { left?: string; back?: string; notThere?: string; idle?: string };
  deliveryFailed?: string;
};

// The languages with built-in texts (a region locale such as en-US or zh-CN uses its language's).
export const hasBuiltInTexts = (locale: string) => /^(en|zh)(?:[-_]|$)/i.test(locale);

class ConfigError extends Error {
  constructor(message: string) {
    super(`Configuration: ${message}`);
    this.name = "ConfigError";
  }
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

function str(obj: Json, key: string, path: string, optional: true): string | undefined;
function str(obj: Json, key: string, path: string, optional?: false): string;
function str(obj: Json, key: string, path: string, optional = false) {
  const value = obj[key];
  if (value === undefined || value === null) {
    if (optional) return undefined;
    throw new ConfigError(`${path}${key} is required`);
  }
  if (typeof value !== "string" || !value.trim()) throw new ConfigError(`${path}${key} must be a non-empty string`);
  return value.trim();
}

function int(obj: Json, key: string, path: string, fallback?: number): number {
  const value = obj[key];
  if (value === undefined && fallback !== undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < 1) throw new ConfigError(`${path}${key} must be a positive integer`);
  return value as number;
}

function bool(obj: Json, key: string, path: string, fallback: boolean): boolean {
  const value = obj[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new ConfigError(`${path}${key} must be true or false`);
  return value;
}

// A text kept exactly as written (its spacing may be part of it).
function text(obj: Json, key: string, path: string): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new ConfigError(`${path}${key} must be a non-empty string`);
  return value;
}

// An object of texts with the given keys only.
function texts<K extends string>(value: unknown, keys: readonly K[], path: string): Partial<Record<K, string>> {
  if (value === undefined) return {};
  if (!isObject(value)) throw new ConfigError(`${path} must be an object`);
  knownKeys(value, keys, `${path}.`);
  const out: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const v = text(value, key, `${path}.`);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

// An object of texts with any keys (per language or per channel).
function textRecord(value: unknown, path: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new ConfigError(`${path} must be an object of texts`);
  return texts(value, Object.keys(value), path) as Record<string, string>;
}

// A template must hold its placeholders.
function template(value: string | undefined, placeholders: string[], path: string) {
  for (const p of placeholders) {
    if (value !== undefined && !value.includes(`{${p}}`)) throw new ConfigError(`${path} must contain {${p}}`);
  }
  return value;
}

function object(obj: Json, key: string, path: string): Json {
  const value = obj[key];
  if (!isObject(value)) throw new ConfigError(`${path}${key} must be an object`);
  return value;
}

function strings(value: unknown, path: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v.trim())) {
    throw new ConfigError(`${path} must be a list of non-empty strings`);
  }
  return value.map((v: string) => v.trim());
}

function textMap(value: unknown, path: string, locales: string[]): Record<string, string> {
  if (!isObject(value)) throw new ConfigError(`${path} must be an object of texts per language`);
  for (const locale of locales) {
    if (typeof value[locale] !== "string" || !(value[locale] as string).trim()) {
      throw new ConfigError(`${path}.${locale} is required for every language`);
    }
  }
  return Object.fromEntries(locales.map((locale) => [locale, (value[locale] as string).trim()]));
}

// A key the configuration does not know (a misspelt one would otherwise be ignored silently).
function knownKeys(obj: Json, keys: readonly string[], path: string) {
  for (const key of Object.keys(obj)) {
    if (!keys.includes(key)) throw new ConfigError(`unknown key ${path}${key}`);
  }
}

// The site's URLs carry the shared secret: https only, except on the loopback interface.
function siteUrl(value: string, path: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${path} is not a URL`);
  }
  if (url.username || url.password) throw new ConfigError(`${path} must not contain credentials`);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const loopback = host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new ConfigError(`${path} must use https (http only for localhost)`);
  }
  return value;
}

// Reads and checks the configuration file; throws a ConfigError naming the first problem.
export function loadConfig(path: string): ServiceConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new ConfigError(`cannot read ${path}: ${(err as NodeJS.ErrnoException).code ?? "error"}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    // the parser's message may quote the text around the error, which may hold a key: only say where it is
    const at = /\(line (\d+) column (\d+)\)/.exec((err as Error).message);
    throw new ConfigError(`${path} is not valid JSON${at ? ` (line ${at[1]}, column ${at[2]})` : ""}`);
  }
  return parseConfig(raw, dirname(resolve(path)));
}

export function parseConfig(raw: unknown, baseDir: string): ServiceConfig {
  if (!isObject(raw)) throw new ConfigError("the file must hold a JSON object");
  knownKeys(raw, [
    "listen", "trustProxy", "databasePath", "origins", "model", "maxConcurrentModelRequests", "assistant", "languages", "phone",
    "locationCountsTowardDailyLimit", "actions", "site", "adminToken", "telegram", "limits", "web", "alerts",
  ], "");
  const file = (p: string) => resolve(baseDir, p);

  const listen = object(raw, "listen", "");
  knownKeys(listen, ["host", "port"], "listen.");
  const model = object(raw, "model", "");
  knownKeys(model, ["baseUrl", "apiKey", "model", "maxTokens", "extraBody"], "model.");
  if (model.extraBody !== undefined && !isObject(model.extraBody)) throw new ConfigError("model.extraBody must be an object");
  const assistant = object(raw, "assistant", "");
  knownKeys(assistant, ["instructions", "knowledge", "handoffToolDescription"], "assistant.");
  const handoffToolDescription = str(assistant, "handoffToolDescription", "assistant.", true);
  if (handoffToolDescription && raw.telegram === undefined) {
    throw new ConfigError("assistant.handoffToolDescription needs telegram (without it the model has no handoff tool)");
  }

  const languagesRaw = raw.languages;
  if (!Array.isArray(languagesRaw) || languagesRaw.length === 0) throw new ConfigError("languages must list at least one language");
  const languages = languagesRaw.map((entry, i) => {
    if (!isObject(entry)) throw new ConfigError(`languages[${i}] must be an object`);
    knownKeys(entry, ["locale", "handoffPhrases", "texts"], `languages[${i}].`);
    let languageTexts: LanguageTexts = {};
    if (entry.texts !== undefined) {
      if (!isObject(entry.texts)) throw new ConfigError(`languages[${i}].texts must be an object`);
      knownKeys(entry.texts, [...TEXT_KEYS, "telegram"], `languages[${i}].texts.`);
      const { telegram: botTexts, ...plain } = entry.texts;
      languageTexts = {
        ...texts(plain, TEXT_KEYS, `languages[${i}].texts`),
        ...(botTexts !== undefined ? { telegram: texts(botTexts, BOT_TEXT_KEYS, `languages[${i}].texts.telegram`) } : {}),
      };
      template(languageTexts.locationAccuracy, ["meters"], `languages[${i}].texts.locationAccuracy`);
    }
    return {
      locale: str(entry, "locale", `languages[${i}].`),
      handoffPhrases: strings(entry.handoffPhrases, `languages[${i}].handoffPhrases`),
      texts: languageTexts,
    };
  });
  const locales = languages.map((l) => l.locale);
  if (new Set(locales).size !== locales.length) throw new ConfigError("languages lists a locale twice");

  const origins = strings(raw.origins, "origins");
  if (origins.length === 0) throw new ConfigError("origins must list at least one site origin");
  for (const origin of origins) {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new ConfigError(`origins: ${origin} is not a URL`);
    }
    if (url.origin !== origin.replace(/\/+$/, "")) throw new ConfigError(`origins: ${origin} must be an origin (scheme, host and port only)`);
  }

  let phone: ServiceConfig["phone"];
  if (raw.phone !== undefined) {
    const p = object(raw, "phone", "");
    knownKeys(p, ["countryCode", "trunkPrefix", "digitSets"], "phone.");
    const countryCode = str(p, "countryCode", "phone.");
    if (!/^[1-9]\d{0,3}$/.test(countryCode)) throw new ConfigError("phone.countryCode must be the calling code digits, for example 855");
    const trunkPrefix = str(p, "trunkPrefix", "phone.", true);
    if (trunkPrefix !== undefined && !/^\d{1,2}$/.test(trunkPrefix)) throw new ConfigError("phone.trunkPrefix must be one or two digits");
    const digitSets = strings(p.digitSets, "phone.digitSets");
    for (const set of digitSets) {
      if ([...set].length !== 10) throw new ConfigError(`phone.digitSets: "${set}" must have exactly 10 digits, 0 to 9`);
    }
    phone = { countryCode, ...(trunkPrefix !== undefined ? { trunkPrefix } : {}), digitSets };
  }

  const actionsRaw = raw.actions ?? [];
  if (!Array.isArray(actionsRaw)) throw new ConfigError("actions must be a list");
  const actions = actionsRaw.map((entry, i) => {
    if (!isObject(entry)) throw new ConfigError(`actions[${i}] must be an object`);
    knownKeys(entry, ["name", "label", "message"], `actions[${i}].`);
    const name = str(entry, "name", `actions[${i}].`);
    if (!ACTION_NAME_RE.test(name)) {
      throw new ConfigError(`actions[${i}].name must be 1 to 64 letters (a-z), digits, "-" or "_", starting with a letter or digit`);
    }
    return {
      name,
      label: textMap(entry.label, `actions[${i}].label`, locales),
      message: textMap(entry.message, `actions[${i}].message`, locales),
    };
  });
  if (new Set(actions.map((a) => a.name)).size !== actions.length) throw new ConfigError("actions lists a name twice");

  let site: ServiceConfig["site"];
  if (raw.site !== undefined) {
    const s = object(raw, "site", "");
    knownKeys(s, ["mcpUrl", "openApiUrl", "secret", "eventsUrl", "settingsTool", "beforeTurnTool", "afterTurnTool", "knowledge"], "site.");
    const mcpUrlRaw = str(s, "mcpUrl", "site.", true);
    const openApiUrlRaw = str(s, "openApiUrl", "site.", true);
    const mcpUrl = mcpUrlRaw && siteUrl(mcpUrlRaw, "site.mcpUrl");
    const openApiUrl = openApiUrlRaw && siteUrl(openApiUrlRaw, "site.openApiUrl");
    if (mcpUrl && openApiUrl) throw new ConfigError("site: give mcpUrl or openApiUrl, not both");
    const eventsRaw = str(s, "eventsUrl", "site.", true);
    const eventsUrl = eventsRaw && siteUrl(eventsRaw, "site.eventsUrl");
    const tools = Object.fromEntries((["settingsTool", "beforeTurnTool", "afterTurnTool"] as const).flatMap((key) => {
      const name = str(s, key, "site.", true);
      if (name && !mcpUrl && !openApiUrl) throw new ConfigError(`site.${key} needs site.mcpUrl or site.openApiUrl`);
      return name ? [[key, name]] : [];
    }));
    if (s.knowledge !== undefined && !mcpUrl) throw new ConfigError("site.knowledge needs site.mcpUrl");
    const knowledgeRaw = s.knowledge === undefined ? {} : object(s, "knowledge", "site.");
    knownKeys(knowledgeRaw, ["refreshMinutes", "results"], "site.knowledge.");
    const knowledge = mcpUrl
      ? { refreshMinutes: int(knowledgeRaw, "refreshMinutes", "site.knowledge.", 5), results: int(knowledgeRaw, "results", "site.knowledge.", 5) }
      : undefined;
    site = {
      ...(mcpUrl ? { mcpUrl } : {}), ...(knowledge ? { knowledge } : {}), ...(openApiUrl ? { openApiUrl } : {}), ...(eventsUrl ? { eventsUrl } : {}),
      ...tools,
      secret: str(s, "secret", "site."),
    };
  }

  let telegram: ServiceConfig["telegram"];
  if (raw.telegram !== undefined) {
    const t = object(raw, "telegram", "");
    knownKeys(t, ["botToken", "supportChatId", "webhookSecret", "privateChats", "staffLanguage", "notices", "staffTexts"], "telegram.");
    const staffLanguage = str(t, "staffLanguage", "telegram.", true) ?? "en";
    if (staffLanguage !== "en" && staffLanguage !== "zh") throw new ConfigError('telegram.staffLanguage must be "en" or "zh"');
    telegram = {
      botToken: str(t, "botToken", "telegram."),
      supportChatId: str(t, "supportChatId", "telegram."),
      webhookSecret: str(t, "webhookSecret", "telegram."),
      privateChats: bool(t, "privateChats", "telegram.", false),
      staffLanguage,
      notices: texts(t.notices, NOTICE_KEYS, "telegram.notices"),
      staffTexts: staffTexts(t.staffTexts),
    };
  }

  // a language other than en or zh has no built-in texts: every one is needed (the bot's too with private chats)
  for (const [i, language] of languages.entries()) {
    if (hasBuiltInTexts(language.locale)) continue;
    for (const key of TEXT_KEYS) {
      if (language.texts[key] === undefined) {
        throw new ConfigError(`languages[${i}].texts.${key} is required for "${language.locale}" (built-in texts exist for en and zh only)`);
      }
    }
    if (telegram?.privateChats) {
      for (const key of REQUIRED_BOT_TEXT_KEYS) {
        if (language.texts.telegram?.[key] === undefined) {
          throw new ConfigError(`languages[${i}].texts.telegram.${key} is required for "${language.locale}" with private chats`);
        }
      }
    }
  }

  const limitsRaw = raw.limits === undefined ? {} : object(raw, "limits", "");
  knownKeys(limitsRaw, ["ipDaily", "sessionDaily", "messageMinute", "handoffMinute", "idleMinutes", "utcOffsetMinutes"], "limits.");
  const utcOffsetMinutes = limitsRaw.utcOffsetMinutes ?? 0;
  if (!Number.isInteger(utcOffsetMinutes) || (utcOffsetMinutes as number) < -720 || (utcOffsetMinutes as number) > 840) {
    throw new ConfigError("limits.utcOffsetMinutes must be whole minutes from -720 to 840 (for example 420 for UTC+7)");
  }
  const webRaw = raw.web === undefined ? {} : object(raw, "web", "");
  knownKeys(webRaw, ["maxStreamsPerSession", "enableLocation"], "web.");

  let alerts: ServiceConfig["alerts"];
  if (raw.alerts !== undefined) {
    const a = object(raw, "alerts", "");
    knownKeys(a, ["telegramChatId"], "alerts.");
    if (!telegram) throw new ConfigError("alerts needs telegram: the alerts are sent by its bot");
    alerts = { telegramChatId: str(a, "telegramChatId", "alerts.") };
  }

  const adminToken = str(raw, "adminToken", "", true);
  const port = int(listen, "port", "listen.");
  if (port > 65535) throw new ConfigError("listen.port must be at most 65535");
  const baseUrl = str(model, "baseUrl", "model.");
  const endpoint = URL.parse(baseUrl);
  if (!endpoint || endpoint.username || endpoint.password || !["https:", "http:"].includes(endpoint.protocol)) {
    throw new ConfigError("model.baseUrl must be an HTTP or HTTPS URL without credentials");
  }
  return {
    listen: { host: str(listen, "host", "listen."), port },
    trustProxy: typeof raw.trustProxy === "number" ? int(raw, "trustProxy", "") : bool(raw, "trustProxy", "", false),
    databasePath: file(str(raw, "databasePath", "")),
    origins: origins.map((o) => o.replace(/\/+$/, "")),
    model: {
      baseUrl,
      apiKey: str(model, "apiKey", "model."),
      model: str(model, "model", "model."),
      maxTokens: int(model, "maxTokens", "model.", 800),
      ...(model.extraBody !== undefined ? { extraBody: model.extraBody as Record<string, unknown> } : {}),
    },
    limits: {
      ipDaily: int(limitsRaw, "ipDaily", "limits.", 100),
      sessionDaily: int(limitsRaw, "sessionDaily", "limits.", 100),
      messageMinute: int(limitsRaw, "messageMinute", "limits.", 10),
      handoffMinute: int(limitsRaw, "handoffMinute", "limits.", 5),
      idleMinutes: int(limitsRaw, "idleMinutes", "limits.", 30),
      utcOffsetMinutes: utcOffsetMinutes as number,
    },
    web: {
      maxStreamsPerSession: int(webRaw, "maxStreamsPerSession", "web.", 3),
      enableLocation: bool(webRaw, "enableLocation", "web.", false),
    },
    maxConcurrentModelRequests: int(raw, "maxConcurrentModelRequests", "", 4),
    assistant: {
      instructions: file(str(assistant, "instructions", "assistant.")),
      knowledge: strings(assistant.knowledge, "assistant.knowledge").map(file),
      ...(handoffToolDescription ? { handoffToolDescription } : {}),
    },
    languages,
    ...(phone ? { phone } : {}),
    locationCountsTowardDailyLimit: bool(raw, "locationCountsTowardDailyLimit", "", true),
    actions,
    ...(site ? { site } : {}),
    ...(adminToken ? { adminToken } : {}),
    ...(alerts ? { alerts } : {}),
    ...(telegram ? { telegram } : {}),
  };
}

function staffTexts(value: unknown): StaffTexts {
  if (value === undefined) return {};
  const path = "telegram.staffTexts";
  if (!isObject(value)) throw new ConfigError(`${path} must be an object`);
  const plainKeys = ["historyLine", "replyHint", "contact", "label", "history", "noHistory", "customer", "customerLocation", "deliveryFailed"] as const;
  knownKeys(value, [...plainKeys, "languageName", "speakers", "client", "heading", "source", "presence"], `${path}.`);
  const out: StaffTexts = { ...texts(Object.fromEntries(plainKeys.filter((k) => k in value).map((k) => [k, value[k]])), plainKeys, path) };
  template(out.historyLine, ["speaker", "content"], `${path}.historyLine`);
  template(out.contact, ["contact"], `${path}.contact`);
  template(out.label, ["label"], `${path}.label`);
  template(out.customer, ["text"], `${path}.customer`);
  template(out.customerLocation, ["accuracy"], `${path}.customerLocation`);
  const languageName = textRecord(value.languageName, `${path}.languageName`);
  const client = textRecord(value.client, `${path}.client`);
  const heading = textRecord(value.heading, `${path}.heading`);
  if (languageName) out.languageName = languageName;
  if (client) out.client = client;
  if (heading) out.heading = heading;
  if (value.speakers !== undefined) out.speakers = texts(value.speakers, ["user", "assistant", "agent"], `${path}.speakers`);
  if (value.source !== undefined) out.source = texts(value.source, ["button", "system", "customerRequest"], `${path}.source`);
  if (value.presence !== undefined) {
    out.presence = texts(value.presence, ["left", "back", "notThere", "idle"], `${path}.presence`);
    template(out.presence.idle, ["minutes"], `${path}.presence.idle`);
  }
  return out;
}
