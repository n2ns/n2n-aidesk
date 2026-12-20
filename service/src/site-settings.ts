import type { CoreChatSettings, ToolCallContext, ToolProvider } from "@n2ns/aidesk-core";

// The texts the settings tool may replace, per language: the ones used only within a turn.
export const SITE_TEXT_KEYS = ["minuteLimit", "dayLimit", "toolError", "failureNote"] as const;
export type SiteTextKey = (typeof SITE_TEXT_KEYS)[number];
const LIMIT_KEYS = ["ipDaily", "sessionDaily", "messageMinute", "handoffMinute", "idleMinutes"] as const;

// The settings of one turn: the limits, and the site's instructions and texts for it.
export type TurnSettings = CoreChatSettings & {
  instructions?: string;
  texts?: Record<string, Partial<Record<SiteTextKey, string>>>;
};

// A result of a site tool that cannot be used. Its message names keys only, never values.
export class UnusableResult extends Error {}

// Why a call of a site tool failed, for the log: a failed call's message may hold what the site answered, so only its
// kind and HTTP status are given.
export function failureReason(err: unknown): string {
  if (err instanceof UnusableResult) return `gave a result that cannot be used: ${err.message}`;
  // the status is in the message (OpenAPI), or the error's numeric code (the MCP transport's StreamableHTTPError)
  const code = err instanceof Error ? (err as { code?: unknown }).code : undefined;
  const status = err instanceof Error
    ? /\bHTTP (\d{3})\b/.exec(err.message)?.[1] ?? (Number.isInteger(code) && (code as number) >= 100 && (code as number) <= 599 ? String(code) : undefined)
    : undefined;
  return `failed (${err instanceof Error ? err.name : typeof err}${status ? `, HTTP ${status}` : ""})`;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function knownKeys(obj: Record<string, unknown>, keys: readonly string[], path: string) {
  for (const key of Object.keys(obj)) {
    if (!keys.includes(key)) throw new UnusableResult(`unknown key ${path}${key}`);
  }
}

// Reads the tool's text: a JSON object with instructions, limits and texts, each optional. Any unknown key or invalid
// value makes the whole result unusable.
export function parseSiteSettings(text: string, locales: readonly string[]) {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = undefined;
  }
  if (!isObject(raw)) throw new UnusableResult("the result is not a JSON object");
  knownKeys(raw, ["instructions", "limits", "texts"], "");
  if (raw.instructions !== undefined && typeof raw.instructions !== "string") throw new UnusableResult("instructions must be a string");
  const limits: Partial<CoreChatSettings> = {};
  if (raw.limits !== undefined) {
    if (!isObject(raw.limits)) throw new UnusableResult("limits must be an object");
    knownKeys(raw.limits, LIMIT_KEYS, "limits.");
    for (const key of LIMIT_KEYS) {
      const value = raw.limits[key];
      if (value === undefined) continue;
      if (!Number.isInteger(value) || (value as number) < 1) throw new UnusableResult(`limits.${key} must be a positive integer`);
      limits[key] = value as number;
    }
  }
  const texts: NonNullable<TurnSettings["texts"]> = {};
  if (raw.texts !== undefined) {
    if (!isObject(raw.texts)) throw new UnusableResult("texts must be an object");
    knownKeys(raw.texts, locales, "texts.");
    for (const [locale, entry] of Object.entries(raw.texts)) {
      if (!isObject(entry)) throw new UnusableResult(`texts.${locale} must be an object`);
      knownKeys(entry, SITE_TEXT_KEYS, `texts.${locale}.`);
      for (const key of SITE_TEXT_KEYS) {
        const value = entry[key];
        if (value === undefined) continue;
        if (typeof value !== "string" || !value.trim()) throw new UnusableResult(`texts.${locale}.${key} must be a non-empty string`);
        (texts[locale] ??= {})[key] = value;
      }
    }
  }
  const instructions = typeof raw.instructions === "string" ? raw.instructions.trim() : "";
  return { limits, texts, ...(instructions ? { instructions } : {}) };
}

// The site's text of a turn, if it gave one.
export function siteText(settings: CoreChatSettings | undefined, locale: string, key: SiteTextKey): string | undefined {
  return (settings as TurnSettings | undefined)?.texts?.[locale]?.[key];
}

// The settings function of the turn plugin with a settings tool: each turn calls the tool once with its context; a turn
// whose call fails or whose result cannot be used gets the configured settings, and the reason is logged. Outside a
// turn (the idle handback) the configured limits are the defaults for sessions without overrides.
export function siteSettings(options: {
  tool: string;
  provider: ToolProvider;
  limits: CoreChatSettings;
  locales: readonly string[];
  warn(message: string): void;
}) {
  const { tool, provider, limits, locales, warn } = options;
  return async (context?: ToolCallContext, signal?: AbortSignal): Promise<TurnSettings> => {
    if (!context) return { ...limits };
    try {
      const { text } = await provider.call(tool, {}, context, signal ?? new AbortController().signal);
      const site = parseSiteSettings(text, locales);
      const turn = { ...limits, ...site.limits };
      return {
        ...turn,
        ...(site.limits?.idleMinutes === undefined ? { idleMinutesSource: "configured" as const } : {}),
        ...(site.instructions ? { instructions: site.instructions } : {}),
        ...(Object.keys(site.texts).length ? { texts: site.texts } : {}),
      };
    } catch (err) {
      // a turn the visitor gave up is no failure of the site
      if (!signal?.aborted) {
        warn(`The site's settings tool "${tool}" ${failureReason(err)}. This turn uses the configured settings.`);
      }
      return { ...limits, idleMinutesSource: "fallback" };
    }
  };
}
