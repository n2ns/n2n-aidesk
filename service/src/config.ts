import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

// The configuration file of one service instance (JSON). Relative file paths are read relative to the file.
export type ServiceConfig = {
  listen: { host: string; port: number };
  // trust X-Forwarded-For from a reverse proxy, so rate limits see the visitor's address (default false)
  trustProxy: boolean;
  databasePath: string;
  // the site origins allowed to call the chat API from a browser
  origins: string[];
  model: { baseUrl: string; apiKey: string; model: string; maxTokens: number };
  maxConcurrentModelRequests: number;
  // the AI's instructions and the files of its knowledge, read at start into the system prompt
  assistant: { instructions: string; knowledge: string[] };
  // the site's languages; the first is the default. handoffPhrases: phrases that announce a handoff in that language
  languages: { locale: string; handoffPhrases: string[] }[];
  // phone-number recognition: country calling code (digits), local trunk prefix, extra digit sets read as 0-9
  phone?: { countryCode: string; trunkPrefix?: string; digitSets: string[] };
  // whether a message that only shares a location counts toward the daily message limit (default true)
  locationCountsTowardDailyLimit: boolean;
  // action buttons: label and the message sent when pressed, per language
  actions: { name: string; label: Record<string, string>; message: Record<string, string> }[];
  // the site: its MCP server or OpenAPI document (one of them), the shared secret, and the URL events are sent to
  site?: { mcpUrl?: string; openApiUrl?: string; secret: string; eventsUrl?: string };
  // the token of the records API (Authorization: Bearer <adminToken>); without it the API is off
  adminToken?: string;
  // the Telegram support group (and optionally private chats with the bot); without it there is no handoff
  // staffLanguage: the language of the texts staff read in the support group (default "en")
  telegram?: { botToken: string; supportChatId: string; webhookSecret: string; privateChats: boolean; staffLanguage: "en" | "zh" };
};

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
    "locationCountsTowardDailyLimit", "actions", "site", "adminToken", "telegram",
  ], "");
  const file = (p: string) => resolve(baseDir, p);

  const listen = object(raw, "listen", "");
  knownKeys(listen, ["host", "port"], "listen.");
  const model = object(raw, "model", "");
  knownKeys(model, ["baseUrl", "apiKey", "model", "maxTokens"], "model.");
  const assistant = object(raw, "assistant", "");
  knownKeys(assistant, ["instructions", "knowledge"], "assistant.");

  const languagesRaw = raw.languages;
  if (!Array.isArray(languagesRaw) || languagesRaw.length === 0) throw new ConfigError("languages must list at least one language");
  const languages = languagesRaw.map((entry, i) => {
    if (!isObject(entry)) throw new ConfigError(`languages[${i}] must be an object`);
    knownKeys(entry, ["locale", "handoffPhrases"], `languages[${i}].`);
    return { locale: str(entry, "locale", `languages[${i}].`), handoffPhrases: strings(entry.handoffPhrases, `languages[${i}].handoffPhrases`) };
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
    return {
      name: str(entry, "name", `actions[${i}].`),
      label: textMap(entry.label, `actions[${i}].label`, locales),
      message: textMap(entry.message, `actions[${i}].message`, locales),
    };
  });
  if (new Set(actions.map((a) => a.name)).size !== actions.length) throw new ConfigError("actions lists a name twice");

  let site: ServiceConfig["site"];
  if (raw.site !== undefined) {
    const s = object(raw, "site", "");
    knownKeys(s, ["mcpUrl", "openApiUrl", "secret", "eventsUrl"], "site.");
    const mcpUrlRaw = str(s, "mcpUrl", "site.", true);
    const openApiUrlRaw = str(s, "openApiUrl", "site.", true);
    const mcpUrl = mcpUrlRaw && siteUrl(mcpUrlRaw, "site.mcpUrl");
    const openApiUrl = openApiUrlRaw && siteUrl(openApiUrlRaw, "site.openApiUrl");
    if (mcpUrl && openApiUrl) throw new ConfigError("site: give mcpUrl or openApiUrl, not both");
    const eventsUrl = str(s, "eventsUrl", "site.", true);
    site = {
      ...(mcpUrl ? { mcpUrl } : {}), ...(openApiUrl ? { openApiUrl } : {}), ...(eventsUrl ? { eventsUrl } : {}),
      secret: str(s, "secret", "site."),
    };
  }

  let telegram: ServiceConfig["telegram"];
  if (raw.telegram !== undefined) {
    const t = object(raw, "telegram", "");
    knownKeys(t, ["botToken", "supportChatId", "webhookSecret", "privateChats", "staffLanguage"], "telegram.");
    const staffLanguage = str(t, "staffLanguage", "telegram.", true) ?? "en";
    if (staffLanguage !== "en" && staffLanguage !== "zh") throw new ConfigError('telegram.staffLanguage must be "en" or "zh"');
    telegram = {
      botToken: str(t, "botToken", "telegram."),
      supportChatId: str(t, "supportChatId", "telegram."),
      webhookSecret: str(t, "webhookSecret", "telegram."),
      privateChats: bool(t, "privateChats", "telegram.", false),
      staffLanguage,
    };
  }

  const adminToken = str(raw, "adminToken", "", true);
  return {
    listen: { host: str(listen, "host", "listen."), port: int(listen, "port", "listen.") },
    trustProxy: bool(raw, "trustProxy", "", false),
    databasePath: file(str(raw, "databasePath", "")),
    origins: origins.map((o) => o.replace(/\/+$/, "")),
    model: {
      baseUrl: str(model, "baseUrl", "model."),
      apiKey: str(model, "apiKey", "model."),
      model: str(model, "model", "model."),
      maxTokens: int(model, "maxTokens", "model.", 800),
    },
    maxConcurrentModelRequests: int(raw, "maxConcurrentModelRequests", "", 4),
    assistant: {
      instructions: file(str(assistant, "instructions", "assistant.")),
      knowledge: strings(assistant.knowledge, "assistant.knowledge").map(file),
    },
    languages,
    ...(phone ? { phone } : {}),
    locationCountsTowardDailyLimit: bool(raw, "locationCountsTowardDailyLimit", "", true),
    actions,
    ...(site ? { site } : {}),
    ...(adminToken ? { adminToken } : {}),
    ...(telegram ? { telegram } : {}),
  };
}
