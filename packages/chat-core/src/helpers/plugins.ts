import type {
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
  ToolSpec,
  TurnInput,
  TurnPlugin,
  TurnResult,
} from "../types.js";
import { announcesHandoff, stripHandoffAnnouncement } from "./handoff.js";
import { createScriptLanguageDetector } from "./language.js";
import { formatStoredLocation, stripStoredLocation } from "./location.js";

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
};

export const BASIC_TURN_TEXTS: Record<BuiltinLocale, BasicTurnLocaleTexts> = {
  en: {
    connecting: "Connecting you to a human agent now.",
    askContact: "Could you share a phone number or contact handle? Our support team will reach out shortly.",
    minuteLimit: "You are sending messages too quickly. Please wait a minute and try again.",
    dayLimit: "You have reached today's chat limit. Please try again tomorrow.",
    failureNote: "AI reply generation failed",
  },
  zh: {
    connecting: "正在为您转接人工客服。",
    askContact: "方便留个电话或其他联系方式吗？客服会尽快联系您。",
    minuteLimit: "发送过于频繁，请过一分钟后再试。",
    dayLimit: "今天的对话次数已达上限，请明天再试。",
    failureNote: "AI 回复生成失败",
  },
};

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
  settings?: Partial<CoreChatSettings> | (() => Promise<CoreChatSettings> | CoreChatSettings);
  rateLimit?: Partial<RateLimitOptions>;
  contact?: ContactRules;
  // Additional tools offered alongside transfer_to_human.
  tools?: ToolSpec[];
  // Custom handoff tool, or false to disable model-initiated handoff (for AI-only sites without an agent channel).
  handoffTool?: ToolSpec | false;
  // Treat replies announcing a transfer without calling transfer_to_human as handoffs (defaults to true, or false when handoffTool is false).
  detectAnnouncedHandoff?: boolean;
  text?: {
    connecting?: Record<string, string>;
    askContact?: Record<string, string>;
    withoutHandoffAnnouncement?: (text: string, locale: string) => string;
  };
  limitNotice?: (locale: string, rejection: RateLimitRejection, settings: CoreChatSettings) => LimitNotice;
  languageOf?: (text: string, siteLocale: string) => string;
  askedForPlace?: (reply: string | null) => boolean;
  formatStored?: (content: string, place: Place | undefined, locale: string) => string;
  historyContent?: (content: string, role: "user" | "assistant") => string;
  countsTowardDailyLimit?: TurnPlugin["countsTowardDailyLimit"];
  beforeModel?: (turn: TurnInput) => Promise<{ result: TurnResult; userMessageId?: number } | { state: unknown }>;
  keepsPendingAction?: (turn: TurnInput, state: unknown) => boolean;
  modelRequest?: (turn: TurnInput, state: unknown) => Promise<Omit<ModelRequest, "messages">>;
  selectCalls?: (state: unknown, calls: ToolCall[]) => ToolCall[];
  finalize?: (turn: TurnInput, state: unknown, draft: ModelDraft, userMessageId: number) => Promise<FinalReply>;
  failureNote?: (turn: TurnInput) => string;
};

// Creates a ready-to-use TurnPlugin with built-in en/zh texts so a site can start with just a system prompt.
export function createBasicTurnPlugin(options: BasicTurnPluginOptions): TurnPlugin {
  if (options.tools?.length && !options.finalize) {
    throw new Error(
      "createBasicTurnPlugin: custom `tools` require a `finalize` handler to process tool calls (the default finalize ignores tool calls)",
    );
  }
  const locales = options.locales?.length ? [...options.locales] : ["en"];
  const detectLocale = options.languageOf ?? createScriptLanguageDetector(locales);
  const connecting = buildLocaleMap(locales, "connecting", options.text?.connecting);
  const askContact = buildLocaleMap(locales, "askContact", options.text?.askContact);
  const handoffTool = options.handoffTool === false ? undefined : (options.handoffTool ?? TRANSFER_TO_HUMAN_TOOL);
  const detectAnnounced = options.detectAnnouncedHandoff ?? handoffTool !== undefined;

  const resolveSettings = async (): Promise<CoreChatSettings> => {
    if (typeof options.settings === "function") return await options.settings();
    return { ...DEFAULT_CHAT_SETTINGS, ...options.settings };
  };

  const defaultLimitNotice = (locale: string, rejection: RateLimitRejection): LimitNotice => {
    const texts = BASIC_TURN_TEXTS[builtinLocale(locale)];
    return {
      code: "chat_rate_limit",
      message: rejection.window === "day" ? texts.dayLimit : texts.minuteLimit,
    };
  };

  const plugin: TurnPlugin = {
    locales,
    settings: resolveSettings,
    languageOf: detectLocale,
    askedForPlace: options.askedForPlace ?? (() => false),
    formatStored: options.formatStored ?? ((content, place, locale) => formatStoredLocation(content, place, locale)),
    historyContent: options.historyContent ?? ((content, role) => (role === "user" ? stripStoredLocation(content) : content)),
    ...(options.countsTowardDailyLimit ? { countsTowardDailyLimit: options.countsTowardDailyLimit } : {}),
    text: {
      connecting,
      askContact,
      withoutHandoffAnnouncement:
        options.text?.withoutHandoffAnnouncement ??
        ((text, locale) => stripHandoffAnnouncement(text, locale, [connecting[locale] ?? ""])),
    },
    rateLimit: {
      prefix: options.rateLimit?.prefix ?? "n2n-chat:limit:",
      timezoneOffsetMs: options.rateLimit?.timezoneOffsetMs ?? 0,
    },
    limitNotice: options.limitNotice ?? defaultLimitNotice,
    contact: options.contact ?? {},

    beforeModel: options.beforeModel ?? (async () => ({ state: null })),
    keepsPendingAction: options.keepsPendingAction ?? (() => false),

    modelRequest:
      options.modelRequest ??
      (async (turn, state) => {
        const system = typeof options.system === "function" ? await options.system(turn, state) : options.system;
        const tools = [...(handoffTool ? [handoffTool] : []), ...(options.tools ?? [])];
        return {
          system,
          ...(tools.length > 0 ? { tools } : {}),
          ...(handoffTool ? { handoffTool: handoffTool.name } : {}),
        };
      }),

    selectCalls: options.selectCalls ?? ((_state, calls) => calls),

    finalize:
      options.finalize ??
      (async (turn, _state, draft) => {
        const trimmed = draft.text.trim();
        const announced = detectAnnounced && !draft.handoff && announcesHandoff(trimmed, turn.language);
        const handoff = draft.handoff || announced;
        const fallbackConnecting = connecting[turn.language] ?? connecting[locales[0]] ?? BASIC_TURN_TEXTS.en.connecting;
        const text = trimmed || (handoff ? fallbackConnecting : "");
        return {
          text,
          status: "complete",
          handoff,
        };
      }),

    failureNote:
      options.failureNote ??
      ((turn) => BASIC_TURN_TEXTS[builtinLocale(turn.language)].failureNote),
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
