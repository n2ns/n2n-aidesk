import AjvModule, { type ValidateFunction } from "ajv";
import Ajv2020Module from "ajv/dist/2020.js";
import type {
  ChatMessage,
  ContactRules,
  CoreChatSettings,
  FinalReply,
  HandoffPlugin,
  LimitNotice,
  ModelDraft,
  ModelRequest,
  Place,
  RateLimitOptions,
  RateLimitRejection,
  Role,
  ToolCall,
  ToolCallContext,
  ToolProvider,
  ToolResult,
  ToolSpec,
  TurnInput,
  TurnPlugin,
  TurnResult,
} from "../types.js";
import { announcesHandoff, stripHandoffAnnouncement, type HandoffPhrases } from "./handoff.js";
import { createScriptLanguageDetector, inLanguage, mostlyInLanguage, proseWords, translateReply, URLS_AND_EMAILS } from "./language.js";
import { formatStoredLocation, stripStoredLocation, type AccuracyFormats } from "./location.js";

export const TRANSFER_TO_HUMAN_TOOL: ToolSpec = {
  name: "transfer_to_human",
  description:
    "Transfer the conversation to a human support agent when the customer asks for a person, reports an issue requiring staff, or cannot be resolved from the provided information.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};

export const DEFAULT_CHAT_SETTINGS: Readonly<CoreChatSettings> = {
  ipDaily: 100,
  sessionDaily: 100,
  messageMinute: 10,
  handoffMinute: 5,
  idleMinutes: 30,
};

type BuiltinLocale = "en" | "zh";

type BasicTurnLocaleTexts = {
  connecting: string;
  askContact: string;
  minuteLimit: string;
  dayLimit: string;
  failureNote: string;
  toolError: string;
};

export const BASIC_TURN_TEXTS: Record<BuiltinLocale, BasicTurnLocaleTexts> = {
  en: {
    connecting: "Connecting you to a human agent now.",
    askContact: "Could you share a phone number or contact handle? Our support team will reach out shortly.",
    minuteLimit: "You are sending messages too quickly. Please wait a minute and try again.",
    dayLimit: "You have reached today's chat limit. Please try again tomorrow.",
    failureNote: "AI reply generation failed",
    toolError: "I couldn't complete that lookup right now. Please try again shortly.",
  },
  zh: {
    connecting: "正在为您转接人工客服。",
    askContact: "方便留个电话或其他联系方式吗？客服会尽快联系您。",
    minuteLimit: "发送过于频繁，请过一分钟后再试。",
    dayLimit: "今天的对话次数已达上限，请明天再试。",
    failureNote: "AI 回复生成失败",
    toolError: "暂时无法完成查询，请稍后再试。",
  },
};

const DEFAULT_MAX_TOOL_ROUNDS = 5;
const DEFAULT_MAX_TOOL_CALLS_PER_ROUND = 5;
const DEFAULT_TOOL_TIMEOUT_MS = 60_000;
// Must stay strictly below aidesk-core's default 120s session lock timeout.
const MAX_TOOL_TIMEOUT_MS = 120_000;
const MAX_TOOL_ERROR_CHARS = 300;

type AjvCtor = new (opts?: Record<string, unknown>) => {
  compile(schema: Record<string, unknown>): ValidateFunction;
  errorsText(errors?: ValidateFunction["errors"]): string;
};

const Ajv7Ctor = ((AjvModule as unknown as { default?: AjvCtor }).default ?? AjvModule) as unknown as AjvCtor;
const Ajv2020Ctor = ((Ajv2020Module as unknown as { default?: AjvCtor }).default ?? Ajv2020Module) as unknown as AjvCtor;

const ajvDraft7 = new Ajv7Ctor({ allErrors: true, strict: false, validateFormats: false });
const ajvDraft2020 = new Ajv2020Ctor({ allErrors: true, strict: false, validateFormats: false });
const toolArgValidators = new WeakMap<Record<string, unknown>, { ajv: typeof ajvDraft7; validate: ValidateFunction }>();

function truncateToolError(text: string, maxChars = MAX_TOOL_ERROR_CHARS): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(0, maxChars - 1))}…`;
}

function logTruncatedError(log: TurnInput["log"], err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const truncated = truncateToolError(raw);
  log.error(new Error(truncated));
  return truncated;
}

function validateArgsAgainstSchema(schema: Record<string, unknown>, args: unknown): string | null {
  let entry = toolArgValidators.get(schema);
  if (!entry) {
    const rawSchemaUri = typeof schema.$schema === "string" ? schema.$schema : "";
    const use2020 = rawSchemaUri.includes("2020-12");
    const ajv = use2020 ? ajvDraft2020 : ajvDraft7;

    const cleaned: Record<string, unknown> = { ...schema };
    delete cleaned.$id;
    if (rawSchemaUri && !use2020 && !rawSchemaUri.includes("draft-07")) {
      delete cleaned.$schema;
    }

    let validate: ValidateFunction;
    try {
      validate = ajv.compile(cleaned);
    } catch {
      const fallback = { ...cleaned };
      delete fallback.$schema;
      validate = ajvDraft7.compile(fallback);
    }
    entry = { ajv, validate };
    toolArgValidators.set(schema, entry);
  }
  if (entry.validate(args)) return null;
  return entry.ajv.errorsText(entry.validate.errors);
}

// A tool call's arguments as parsed, or the raw text when it is not JSON (no text: an empty object, as the call gets).
function parsedArguments(args: string): unknown {
  if (args.trim() === "") return {};
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

function builtinLocale(locale: string): BuiltinLocale {
  return locale.toLowerCase().startsWith("zh") ? "zh" : "en";
}

function buildLocaleMap(
  locales: readonly string[],
  field: "connecting" | "askContact",
  overrides?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const locale of locales) {
    out[locale] = overrides?.[locale] ?? BASIC_TURN_TEXTS[builtinLocale(locale)][field];
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      out[k] = v;
    }
  }
  return out;
}

export type BasicTurnPluginOptions = {
  // System prompt string or dynamic builder per turn.
  system: string | ((turn: TurnInput, state: unknown) => string | Promise<string>);
  locales?: readonly string[];
  // fixed settings, or the settings of each turn (see TurnPlugin.settings; called without a context outside a turn)
  settings?: Partial<CoreChatSettings> | ((context?: ToolCallContext, signal?: AbortSignal) => Promise<CoreChatSettings> | CoreChatSettings);
  rateLimit?: Partial<RateLimitOptions>;
  contact?: ContactRules;
  // Additional tools offered alongside transfer_to_human.
  tools?: ToolSpec[];
  // Dynamic tool provider (for example MCP or OpenAPI) executed automatically across tool-call rounds.
  toolProvider?: ToolProvider;
  // Maximum number of tool execution rounds per turn when toolProvider is set (default 5).
  maxToolRounds?: number;
  // Maximum number of tool calls executed in a single round when toolProvider is set (default 5).
  maxToolCallsPerRound?: number;
  // Total wall-clock time budget in ms for the multi-round tool phase (default 60000; must be < 120000).
  toolTimeoutMs?: number;
  // Custom handoff tool, or false to disable model-initiated handoff (for AI-only sites without an agent channel).
  handoffTool?: ToolSpec | false;
  // Treat replies announcing a transfer without calling transfer_to_human as handoffs (defaults to true, or false when handoffTool is false).
  detectAnnouncedHandoff?: boolean;
  // Additional per-locale phrases that announce a handoff, merged with built-in en/zh matchers.
  handoffPhrases?: HandoffPhrases;
  // Customer-facing texts per locale; a locale without one uses the built-in English or Chinese text.
  text?: {
    connecting?: Record<string, string>;
    askContact?: Record<string, string>;
    withoutHandoffAnnouncement?: (text: string, locale: string, extra?: readonly string[]) => string;
    // the reply when a tool round failed and the model gave no text
    toolError?: Record<string, string>;
    // the rate-limit notices (used by the default limitNotice)
    minuteLimit?: Record<string, string>;
    dayLimit?: Record<string, string>;
    // the staff note of a failed turn (used by the default failureNote)
    failureNote?: Record<string, string>;
    // the accuracy note after a shared location (used by the default formatStored and historyContent)
    locationAccuracy?: AccuracyFormats;
  };
  limitNotice?: (locale: string, rejection: RateLimitRejection, settings: CoreChatSettings) => LimitNotice;
  languageOf?: (text: string, siteLocale: string) => string;
  askedForPlace?: (reply: string | null) => boolean;
  formatStored?: (content: string, place: Place | undefined, locale: string) => string;
  historyContent?: (content: string, role: "user" | "assistant") => string;
  countsTowardDailyLimit?: TurnPlugin["countsTowardDailyLimit"];
  beforeModel?: (turn: TurnInput) => Promise<{ result: TurnResult; userMessageId?: number } | { state: unknown; withoutModel?: boolean }>;
  keepsPendingAction?: (turn: TurnInput, state: unknown) => boolean;
  modelRequest?: (turn: TurnInput, state: unknown) => Promise<Omit<ModelRequest, "messages">>;
  selectCalls?: (state: unknown, calls: ToolCall[]) => ToolCall[];
  finalize?: (turn: TurnInput, state: unknown, draft: ModelDraft, userMessageId: number) => Promise<FinalReply>;
  failureNote?: (turn: TurnInput) => string;
  // the reply of this turn when a tool round failed and the model gave no text; undefined: text.toolError
  toolError?: (turn: TurnInput) => string | undefined;
  // Asked for each customer message before the model (in beforeModel, before options.beforeModel): a reply answers the
  // turn without the model, its hints applied as a tool's; no reply lets the model answer. A language (one of locales)
  // becomes the turn's language (turn.language) from then on, and the conversation's stored language (chat_sessions.locale).
  // When it throws, the turn answers with the toolError text
  // and the error is logged (so its message must hold nothing secret).
  beforeTurn?: (turn: TurnInput) => Promise<({ reply?: string; language?: string } & TurnHints) | undefined>;
  // Asked by the default finalize with the turn's final reply before it is sent (not for turns beforeTurn answered).
  // With a reply, the site decides the turn: its reply replaces the text, only its own hints count and it hands over
  // only with handoff true. Without one, its hints are merged with the tools' (the last one wins; handoff true hands over).
  // clearPlace (here, from beforeTurn or from a tool) forgets the conversation's shared location.
  // When it throws, the turn fails (failureNote, a handoff) and the error is logged.
  afterTurn?: (turn: TurnInput, final: { reply: string; handoff: boolean; toolCalls: TurnToolCall[] }) => Promise<({ reply?: string } & TurnHints) | undefined>;
};

// The hints a tool result may carry, which beforeTurn and afterTurn may give too.
export type TurnHints = Omit<ToolResult, "text">;
// A call of a site tool in this turn, in the order the model made them: arguments as parsed (the raw text when it is
// not JSON), result the text the model got (an error text for a call that was not made).
export type TurnToolCall = { name: string; arguments: unknown; result: string };

// Creates a ready-to-use TurnPlugin with built-in en/zh texts so a site can start with just a system prompt.
export function createBasicTurnPlugin(options: BasicTurnPluginOptions): TurnPlugin {
  if (options.tools?.length && !options.finalize) {
    throw new Error(
      "createBasicTurnPlugin: custom `tools` require a `finalize` handler to process tool calls (the default finalize ignores custom tools)",
    );
  }
  for (const hook of ["beforeTurn", "afterTurn"] as const) {
    if (options[hook] && options.finalize) {
      throw new Error(`createBasicTurnPlugin: \`${hook}\` works with the default finalize only; it cannot be combined with a custom \`finalize\``);
    }
  }
  const maxToolRounds = options.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
  if (!Number.isInteger(maxToolRounds) || maxToolRounds < 1) {
    throw new Error("createBasicTurnPlugin: `maxToolRounds` must be a positive integer");
  }
  const maxToolCallsPerRound = options.maxToolCallsPerRound ?? DEFAULT_MAX_TOOL_CALLS_PER_ROUND;
  if (!Number.isInteger(maxToolCallsPerRound) || maxToolCallsPerRound < 1) {
    throw new Error("createBasicTurnPlugin: `maxToolCallsPerRound` must be a positive integer");
  }
  const toolTimeoutMs = options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  if (!Number.isFinite(toolTimeoutMs) || toolTimeoutMs < 1 || toolTimeoutMs >= MAX_TOOL_TIMEOUT_MS) {
    throw new Error(
      `createBasicTurnPlugin: \`toolTimeoutMs\` must be a positive number smaller than ${MAX_TOOL_TIMEOUT_MS}ms`,
    );
  }
  const locales = options.locales?.length ? [...options.locales] : ["en"];
  const detectLocale = options.languageOf ?? createScriptLanguageDetector(locales);
  const LANGUAGE_UNKNOWN_SENTINEL = "__n2n_unknown_locale__";

  const isReplyInLanguage = (text: string, targetLocale: string): boolean => {
    if (!options.languageOf) {
      return inLanguage(text, targetLocale);
    }
    const prose = text
      .replace(URLS_AND_EMAILS, " ")
      .replace(/\([^()]*\)|（[^（）]*）|“[^”]*”|"[^"]*"|«[^»]*»|「[^」]*」|‘[^’]*’/g, " ");
    const body = /\p{L}/u.test(prose) ? prose : text;
    let matchedTarget = false;
    for (const sentence of body.split(/[.!?。！？។\n]+/)) {
      const trimmedSentence = sentence.trim();
      if (!trimmedSentence || !/\p{L}/u.test(trimmedSentence)) continue;
      const detected = options.languageOf(trimmedSentence, LANGUAGE_UNKNOWN_SENTINEL);
      if (detected === targetLocale) {
        matchedTarget = true;
      } else if (detected !== LANGUAGE_UNKNOWN_SENTINEL) {
        return false;
      }
    }
    return matchedTarget || options.languageOf(body, LANGUAGE_UNKNOWN_SENTINEL) === targetLocale;
  };
  // The looser check that decides whether a reply may be sent at all, once translating it did not help.
  const isReplyMostlyInLanguage = (text: string, targetLocale: string): boolean => {
    if (!options.languageOf) return mostlyInLanguage(text, targetLocale);
    let target = 0;
    let foreign = 0;
    for (const sentence of text.replace(URLS_AND_EMAILS, " ").split(/[.!?。！？។\n]+/)) {
      const words = proseWords(sentence).length;
      if (!words) continue;
      const detected = options.languageOf(sentence.trim(), LANGUAGE_UNKNOWN_SENTINEL);
      if (detected === targetLocale) target += words;
      else if (detected !== LANGUAGE_UNKNOWN_SENTINEL) foreign += words;
    }
    return target > foreign;
  };
  const connecting = buildLocaleMap(locales, "connecting", options.text?.connecting);
  const askContact = buildLocaleMap(locales, "askContact", options.text?.askContact);
  const handoffTool = options.handoffTool === false ? undefined : (options.handoffTool ?? TRANSFER_TO_HUMAN_TOOL);
  const detectAnnounced = options.detectAnnouncedHandoff ?? handoffTool !== undefined;
  const selectCalls = options.selectCalls ?? ((_state: unknown, calls: ToolCall[]) => calls);
  // the replies beforeTurn gave, given by finalize instead of the model's
  const siteReplies = new WeakMap<TurnInput, { reply: string } & TurnHints>();
  const clearPlace = async (turn: TurnInput) => {
    turn.lockSignal?.throwIfAborted();
    turn.placeCleared = true;
    await turn.store.clearSharedLocation(turn.session.id).catch((err) => turn.log.error(err));
  };
  const turnMeta = new WeakMap<
    TurnInput,
    { baseReq: Omit<ModelRequest, "messages">; providerTools: Map<string, ToolSpec> }
  >();

  const resolveSettings = async (context?: ToolCallContext, signal?: AbortSignal): Promise<CoreChatSettings> => {
    if (typeof options.settings === "function") return await options.settings(context, signal);
    return { ...DEFAULT_CHAT_SETTINGS, ...options.settings };
  };

  // a configured text of the locale, or the built-in one of its language
  const localeText = (field: "toolError" | "minuteLimit" | "dayLimit" | "failureNote", locale: string) =>
    options.text?.[field]?.[locale] ?? BASIC_TURN_TEXTS[builtinLocale(locale)][field];

  const defaultLimitNotice = (locale: string, rejection: RateLimitRejection): LimitNotice => ({
    code: "chat_rate_limit",
    message: localeText(rejection.window === "day" ? "dayLimit" : "minuteLimit", locale),
  });

  const buildBaseModelRequest = async (
    turn: TurnInput,
    state: unknown,
  ): Promise<{ baseReq: Omit<ModelRequest, "messages">; providerTools: Map<string, ToolSpec> }> => {
    const system = typeof options.system === "function" ? await options.system(turn, state) : options.system;
    let listedTools: ToolSpec[] = [];
    if (options.toolProvider) {
      try {
        listedTools = await options.toolProvider.list(turn.signal);
      } catch (err) {
        if (turn.signal.aborted) throw err;
        logTruncatedError(turn.log, err);
      }
    }
    const reserved = new Set<string>(handoffTool ? [handoffTool.name] : []);
    const mergedTools: ToolSpec[] = [...(handoffTool ? [handoffTool] : [])];
    const providerTools = new Map<string, ToolSpec>();
    for (const tool of listedTools) {
      if (reserved.has(tool.name)) continue;
      reserved.add(tool.name);
      providerTools.set(tool.name, tool);
      mergedTools.push(tool);
    }
    for (const tool of options.tools ?? []) {
      if (reserved.has(tool.name)) continue;
      reserved.add(tool.name);
      mergedTools.push(tool);
    }
    return {
      baseReq: {
        system,
        ...(mergedTools.length > 0 ? { tools: mergedTools } : {}),
        ...(handoffTool ? { handoffTool: handoffTool.name } : {}),
      },
      providerTools,
    };
  };

  async function executeToolCall(
    provider: ToolProvider,
    providerTools: Map<string, ToolSpec>,
    call: ToolCall,
    turn: TurnInput,
    budgetSignal: AbortSignal,
  ): Promise<{ text: string; hints?: Omit<ToolResult, "text"> }> {
    const spec = providerTools.get(call.name);
    if (!spec) {
      return { text: truncateToolError(`Error: tool "${call.name}" is not available`) };
    }

    let parsedArgs: unknown = {};
    if (call.args.trim() !== "") {
      try {
        parsedArgs = JSON.parse(call.args);
      } catch (err) {
        const detail = logTruncatedError(turn.log, err);
        return { text: truncateToolError(`Error: invalid JSON arguments for tool "${call.name}": ${detail}`) };
      }
    }
    if (typeof parsedArgs !== "object" || parsedArgs === null || Array.isArray(parsedArgs)) {
      return { text: truncateToolError(`Error: invalid arguments for tool "${call.name}": expected a JSON object`) };
    }

    let validationError: string | null;
    try {
      validationError = validateArgsAgainstSchema(spec.parameters, parsedArgs);
    } catch (err) {
      const detail = logTruncatedError(turn.log, err);
      return { text: truncateToolError(`Error: tool "${call.name}" has an invalid parameter schema: ${detail}`) };
    }
    if (validationError) {
      return { text: truncateToolError(`Error: invalid arguments for tool "${call.name}": ${validationError}`) };
    }

    const callSignal = AbortSignal.any([turn.signal, budgetSignal]);
    const place = turn.placeCleared ? undefined : turn.place ?? turn.session.shared_location ?? undefined;
    const context: ToolCallContext = {
      sessionId: turn.session.id,
      channel: turn.session.channel ?? "web",
      locale: turn.language,
      ...(place ? { place } : {}),
    };
    const slot = turn.toolResult?.(call.name, parsedArgs);
    let result = slot?.cached;
    if (!result) {
      try {
        result = await provider.call(call.name, parsedArgs, context, callSignal);
      } catch (err) {
        if (turn.signal.aborted) throw err;
        if (budgetSignal.aborted) {
          return { text: "Error: tool execution time limit exceeded" };
        }
        const detail = logTruncatedError(turn.log, err);
        return { text: truncateToolError(`Error calling tool "${call.name}": ${detail}`) };
      }
      turn.lockSignal?.throwIfAborted();
      slot?.save(result);
    }
    const { text, action, staffNote, handoffLabel, handoff, connecting, clearPlace: clears } = result;
    // done at once: the site acted on it (for example an order was placed), whatever the turn's reply becomes
    if (clears) await clearPlace(turn);
    const hints: Omit<ToolResult, "text"> = {
      ...(action !== undefined ? { action } : {}),
      ...(staffNote !== undefined ? { staffNote } : {}),
      ...(handoffLabel !== undefined ? { handoffLabel } : {}),
      ...(handoff ? { handoff: true } : {}),
      ...(connecting !== undefined ? { connecting } : {}),
    };
    return { text, hints };
  }

  const finalReply = (text: string, handoff: boolean, hints: TurnHints, usage?: FinalReply["usage"]): FinalReply => ({
    text,
    status: "complete",
    handoff,
    ...(hints.action ? { action: hints.action } : {}),
    ...(hints.staffNote ? { staffNote: hints.staffNote } : {}),
    ...(hints.handoffLabel ? { label: hints.handoffLabel } : {}),
    ...(hints.connecting ? { connecting: hints.connecting } : {}),
    ...(handoff && hints.staffNote ? { note: hints.staffNote } : {}),
    ...(usage ? { usage } : {}),
  });

  const plugin: TurnPlugin = {
    locales,
    settings: resolveSettings,
    fixedSettings: typeof options.settings !== "function",
    languageOf: detectLocale,
    askedForPlace: options.askedForPlace ?? (() => false),
    formatStored: options.formatStored
      ?? ((content, place, locale) => formatStoredLocation(content, place, locale, options.text?.locationAccuracy)),
    historyContent: options.historyContent
      ?? ((content, role) => (role === "user" ? stripStoredLocation(content, options.text?.locationAccuracy) : content)),
    ...(options.countsTowardDailyLimit ? { countsTowardDailyLimit: options.countsTowardDailyLimit } : {}),
    text: {
      connecting,
      askContact,
      withoutHandoffAnnouncement:
        options.text?.withoutHandoffAnnouncement ??
        ((text, locale, extra = []) => stripHandoffAnnouncement(text, locale, [connecting[locale] ?? "", ...extra], options.handoffPhrases)),
    },
    rateLimit: {
      prefix: options.rateLimit?.prefix ?? "n2n-aidesk:limit:",
      timezoneOffsetMs: options.rateLimit?.timezoneOffsetMs ?? 0,
    },
    limitNotice: options.limitNotice ?? defaultLimitNotice,
    contact: options.contact ?? {},

    beforeModel: async (turn) => {
      if (options.beforeTurn) {
        let answer: ({ reply?: string; language?: string } & TurnHints) | undefined;
        try {
          answer = await options.beforeTurn(turn);
          if (answer?.language !== undefined && !locales.includes(answer.language)) {
            throw new Error("beforeTurn: language must be one of the configured locales");
          }
        } catch (err) {
          if (!turn.signal.aborted) turn.log.error(err);
          answer = { reply: options.toolError?.(turn) ?? localeText("toolError", turn.language) };
        }
        turn.lockSignal?.throwIfAborted();
        const { reply, language, clearPlace: clears, ...hints } = answer ?? {};
        if (language !== undefined) {
          turn.language = language;
          // the conversation's stored language follows (the next Telegram message starts from it; records show it)
          await turn.store.setSessionLocale(turn.session.id, language).catch((err) => turn.log.error(err));
        }
        if (clears) await clearPlace(turn);
        if (reply !== undefined) {
          siteReplies.set(turn, { reply, ...hints });
          return { state: null, withoutModel: true };
        }
      }
      return options.beforeModel ? await options.beforeModel(turn) : { state: null };
    },
    keepsPendingAction: options.keepsPendingAction ?? (() => false),

    modelRequest: async (turn, state) => {
      if (options.modelRequest) {
        const req = await options.modelRequest(turn, state);
        turnMeta.set(turn, { baseReq: req, providerTools: new Map() });
        return req;
      }
      const meta = await buildBaseModelRequest(turn, state);
      turnMeta.set(turn, meta);
      return meta.baseReq;
    },

    selectCalls,

    finalize:
      options.finalize ??
      (async (turn, state, draft) => {
        const siteReply = siteReplies.get(turn);
        if (siteReply) {
          const { reply, ...hints } = siteReply;
          return finalReply(reply, Boolean(hints.handoff), hints);
        }
        const provider = options.toolProvider;
        const toolCalls: TurnToolCall[] = [];
        let currentDraft = draft;
        let extraPrompt = 0;
        let extraCompletion = 0;
        let ranTools = false;
        let mergedAction: string | undefined;
        let mergedStaffNote: string | undefined;
        let mergedHandoffLabel: string | undefined;
        let mergedConnecting: string | undefined;
        let hintHandoff = false;

        if (provider && !currentDraft.handoff && currentDraft.calls.length > 0) {
          const meta = turnMeta.get(turn) ?? (await buildBaseModelRequest(turn, state));
          const { baseReq, providerTools } = meta;
          const messages: ChatMessage[] = [...turn.messages];
          const deadline = Date.now() + toolTimeoutMs;
          const budgetAc = new AbortController();
          const budgetTimer = setTimeout(
            () => budgetAc.abort(new Error("Tool execution time limit exceeded")),
            toolTimeoutMs,
          );

          try {
            for (let round = 0; round < maxToolRounds && currentDraft.calls.length > 0 && !currentDraft.handoff; round++) {
              if (turn.signal.aborted) break;
              ranTools = true;
              const normalizedCalls: ToolCall[] = currentDraft.calls.map((call, idx) => ({
                id: call.id || `call_${round + 1}_${idx + 1}`,
                name: call.name,
                args: call.args,
              }));
              messages.push({
                role: "assistant",
                content: currentDraft.text,
                tool_calls: normalizedCalls,
              });

              for (let i = 0; i < normalizedCalls.length; i++) {
                const call = normalizedCalls[i];
                let resultText: string;
                if (i >= maxToolCallsPerRound) {
                  resultText = `Error: exceeded maximum of ${maxToolCallsPerRound} tool calls in a single round`;
                } else if (budgetAc.signal.aborted || Date.now() >= deadline) {
                  resultText = "Error: tool execution time limit exceeded";
                } else {
                  const outcome = await executeToolCall(provider, providerTools, call, turn, budgetAc.signal);
                  resultText = outcome.text;
                  if (outcome.hints) {
                    if (outcome.hints.action !== undefined) mergedAction = outcome.hints.action;
                    if (outcome.hints.staffNote !== undefined) mergedStaffNote = outcome.hints.staffNote;
                    if (outcome.hints.handoffLabel !== undefined) mergedHandoffLabel = outcome.hints.handoffLabel;
                    if (outcome.hints.connecting !== undefined) mergedConnecting = outcome.hints.connecting;
                    if (outcome.hints.handoff) hintHandoff = true;
                  }
                }
                messages.push({
                  role: "tool",
                  tool_call_id: call.id,
                  content: resultText,
                });
                toolCalls.push({ name: call.name, arguments: parsedArguments(call.args), result: resultText });
              }

              // On the final allowed round, after tool-phase timeout, or once a tool requests handoff,
              // drop site tools so the model answers with the gathered tool results.
              const budgetExhausted = budgetAc.signal.aborted || Date.now() >= deadline;
              const isFinalRound = round === maxToolRounds - 1 || budgetExhausted || hintHandoff;
              const followUpReq: ModelRequest = isFinalRound
                ? {
                    system: baseReq.system,
                    messages,
                    ...(handoffTool ? { tools: [handoffTool], handoffTool: handoffTool.name } : {}),
                  }
                : { ...baseReq, messages };

              let roundText = "";
              let roundHandoff = false;
              let roundCalls: ToolCall[] = [];
              try {
                const stream = await turn.llm.stream(followUpReq, turn.signal);
                for await (const event of stream) {
                  if (event.type === "text") roundText += event.text;
                  else if (event.type === "handoff") roundHandoff = true;
                  else if (event.type === "tools") roundCalls.push(...selectCalls(state, event.calls));
                  else if (event.type === "usage") {
                    extraPrompt += event.prompt;
                    extraCompletion += event.completion;
                  }
                }
              } catch (err) {
                if (turn.signal.aborted) throw err;
                logTruncatedError(turn.log, err);
                currentDraft = { text: "", handoff: false, calls: [] };
                break;
              }
              currentDraft = { text: roundText, handoff: roundHandoff, calls: isFinalRound ? [] : roundCalls };
              if (isFinalRound) break;
            }
          } finally {
            clearTimeout(budgetTimer);
          }
        }

        const fallbackConnecting = connecting[turn.language] ?? connecting[locales[0]] ?? BASIC_TURN_TEXTS.en.connecting;
        const toolFallback = options.toolError?.(turn) ?? localeText("toolError", turn.language);

        let finalText = currentDraft.text.trim();
        let translationFallbackHandoff = false;

        if (
          finalText &&
          /\p{L}/u.test(finalText) &&
          !isReplyInLanguage(finalText, turn.language) &&
          turn.llm &&
          !turn.signal?.aborted
        ) {
          try {
            const translated = await translateReply(turn.llm, finalText, turn.language, turn.signal);
            if (translated.usage) {
              extraPrompt += translated.usage.prompt;
              extraCompletion += translated.usage.completion;
            }
            const translatedText = translated.text.trim();
            if (translatedText && (isReplyInLanguage(translatedText, turn.language) || isReplyMostlyInLanguage(translatedText, turn.language))) {
              finalText = translatedText;
            } else if (isReplyMostlyInLanguage(finalText, turn.language)) {
              // the reply itself is good enough: keep it
            } else if (handoffTool) {
              translationFallbackHandoff = true;
              finalText = fallbackConnecting;
              mergedAction = undefined;
            } else if (translatedText) {
              finalText = translatedText;
            }
          } catch (err) {
            if (turn.signal?.aborted) throw err;
            logTruncatedError(turn.log, err);
            if (handoffTool && !isReplyMostlyInLanguage(finalText, turn.language)) {
              translationFallbackHandoff = true;
              finalText = fallbackConnecting;
              mergedAction = undefined;
            }
          }
        }

        const announced =
          detectAnnounced &&
          !currentDraft.handoff &&
          !hintHandoff &&
          !translationFallbackHandoff &&
          announcesHandoff(finalText, turn.language, options.handoffPhrases);
        let handoff = currentDraft.handoff || hintHandoff || translationFallbackHandoff || announced;
        let text = finalText || (handoff ? fallbackConnecting : ranTools ? toolFallback : "");
        const hints: TurnHints = {
          ...(mergedAction ? { action: mergedAction } : {}),
          ...(mergedStaffNote ? { staffNote: mergedStaffNote } : {}),
          ...(mergedHandoffLabel ? { handoffLabel: mergedHandoffLabel } : {}),
          ...(mergedConnecting ? { connecting: mergedConnecting } : {}),
        };
        if (options.afterTurn) {
          const after = await options.afterTurn(turn, { reply: text, handoff, toolCalls });
          if (after) {
            const { reply, handoff: afterHandoff, clearPlace: clears, ...afterHints } = after;
            if (clears) await clearPlace(turn);
            if (reply !== undefined) {
              // a reply is the site's last word on the turn: only its own hints count, and it hands over only if it says so
              text = reply;
              handoff = Boolean(afterHandoff);
              for (const key of Object.keys(hints)) delete (hints as Record<string, unknown>)[key];
            } else {
              if (afterHandoff) handoff = true;
              // a handoff the model gave no text for is announced with the connecting text, as for a tool's handoff
              if (handoff && !finalText) text = fallbackConnecting;
            }
            for (const [key, value] of Object.entries(afterHints)) {
              if (value !== undefined) (hints as Record<string, unknown>)[key] = value;
            }
          }
        }
        return finalReply(text, handoff, hints, extraPrompt > 0 || extraCompletion > 0
          ? { prompt: extraPrompt, completion: extraCompletion }
          : undefined);
      }),

    failureNote:
      options.failureNote ??
      ((turn) => localeText("failureNote", turn.language)),
  };

  return plugin;
}

const DEFAULT_STAFF_EN: HandoffPlugin["staff"] = {
  languageName: { en: "English", zh: "Chinese" },
  historyLine: (role: Role, content: string) => {
    const speaker = role === "user" ? "Customer" : role === "assistant" ? "AI" : "Agent";
    return `${speaker}: ${content}`;
  },
  client: (channel) => (channel ? `${channel.charAt(0).toUpperCase()}${channel.slice(1)} customer` : "Customer"),
  heading: (channel) => (channel ? `${channel.charAt(0).toUpperCase()}${channel.slice(1)} support` : "Support"),
  source: {
    button: "Requested by customer",
    system: "Escalated by AI",
    customerRequest: "Customer request",
  },
  replyHint: "Reply in this thread to answer the customer. Send /close to return to AI.",
  contact: (contact) => `Contact: ${contact}`,
  label: (label) => `Topic: ${label}`,
  noteHasLabel: (note, label) => note.includes(label),
  history: "Conversation history:",
  noHistory: "(no messages yet)",
  customer: (text) => `Customer: ${text}`,
  customerLocation: (place) =>
    place.accuracy !== undefined
      ? `Customer shared location (within ~${Math.round(place.accuracy)} m)`
      : "Customer shared location",
  presence: {
    left: "Customer left the page. Replies are saved and will be shown when they return.",
    back: "Customer returned to the page.",
    notThere: "Customer is currently offline. Replies are saved for their next visit.",
    idle: (minutes) =>
      `No new messages for ${minutes} minutes; returning conversation to AI. Replying here will reopen human support.`,
  },
  deliveryFailed: "The message was saved, but it could not be delivered to the customer.",
};

const DEFAULT_STAFF_ZH: HandoffPlugin["staff"] = {
  languageName: { en: "英文", zh: "中文" },
  historyLine: (role: Role, content: string) => {
    const speaker = role === "user" ? "客户" : role === "assistant" ? "AI" : "客服";
    return `${speaker}：${content}`;
  },
  client: (channel) => (channel === "telegram" ? "TG客户" : channel === "web" || !channel ? "网站客户" : `${channel}客户`),
  heading: (channel) => (channel === "telegram" ? "Telegram 客服" : channel === "web" || !channel ? "网站客服" : `${channel} 客服`),
  source: {
    button: "客户点击转人工",
    system: "系统转接",
    customerRequest: "客户请求转人工",
  },
  replyHint: "在本话题回复客户，发送 /close 结束人工接待。",
  contact: (contact) => `联系方式：${contact}`,
  label: (label) => `主题：${label}`,
  noteHasLabel: (note, label) => note.includes(label),
  history: "对话记录：",
  noHistory: "（还没有消息）",
  customer: (text) => `客户：${text}`,
  customerLocation: (place) =>
    place.accuracy !== undefined
      ? `客户：分享了位置（精度约 ${Math.round(place.accuracy)} 米）`
      : "客户：分享了位置",
  presence: {
    left: "客户已离开，回复已保存，客户下次打开时会看到。",
    back: "客户回来了。",
    notThere: "客户不在线，回复已保存，客户下次打开时会看到。",
    idle: (minutes) =>
      `双方已 ${minutes} 分钟没有新消息，后续由 AI 回复。客服直接在本话题回复或客户再次转人工，都会自动回到人工接待。`,
  },
  deliveryFailed: "消息已保存，但未能送达客户。",
};

export type DefaultHandoffPluginOptions = {
  locale?: BuiltinLocale;
  handoffLabel?: HandoffPlugin["handoffLabel"];
  staff?: Partial<Omit<HandoffPlugin["staff"], "languageName" | "source" | "presence">> & {
    languageName?: Record<string, string>;
    source?: Partial<HandoffPlugin["staff"]["source"]>;
    presence?: Partial<HandoffPlugin["staff"]["presence"]>;
  };
};

// Creates a default HandoffPlugin with built-in en or zh staff copy where every field can be overridden.
export function createDefaultHandoffPlugin(options: DefaultHandoffPluginOptions = {}): HandoffPlugin {
  const base = options.locale === "zh" ? DEFAULT_STAFF_ZH : DEFAULT_STAFF_EN;
  const overrides = options.staff;
  return {
    handoffLabel: options.handoffLabel ?? (async (_history, _note, label) => label?.trim() || null),
    staff: {
      ...base,
      ...overrides,
      languageName: { ...base.languageName, ...overrides?.languageName },
      source: { ...base.source, ...overrides?.source },
      presence: { ...base.presence, ...overrides?.presence },
    },
  };
}
