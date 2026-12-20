// Built-in texts of the Telegram roles in English and Chinese; a site overrides any of them.

// Operational notices posted in the support group (forum topics and main area), in the staff's language.
export type TelegramSupportNotices = {
  closed: string;
  unknownCommand: string;
  humanNonText: string;
  closedNonText: string;
  reopenedWeb: string;
  reopenedTelegram: string;
  anonymousAdminReminder: string;
  mainAreaReminder: string;
};

export const TELEGRAM_NOTICES: Readonly<Record<"en" | "zh", Readonly<TelegramSupportNotices>>> = {
  en: {
    unknownCommand: "Unknown command. Send /close to return the conversation to AI. The customer did not receive this command.",
    closed: "Human support has ended. The AI assistant will handle future messages from this customer.",
    humanNonText: "Only text messages can be forwarded; the customer did not receive this message.",
    closedNonText: "Only text messages can be forwarded; the customer did not receive this message. Send a text reply to automatically reopen human support.",
    reopenedWeb: "Human support has been reopened. Your reply was saved and sent to the customer. Send /close to return to AI.",
    reopenedTelegram: "Human support has been reopened. Future messages will be handled by staff. Send /close to return to AI.",
    anonymousAdminReminder: "This reply was sent as an anonymous admin and has been forwarded to the customer. Consider replying under your personal account so the team can see who is handling the conversation.",
    mainAreaReminder: "Please reply inside the customer's topic. Messages in the main group chat are not sent to customers.",
  },
  zh: {
    unknownCommand: "未知命令，未转发给客户。发送 /close 将会话交还给 AI。",
    closed: "人工客服已结束，之后这位客户的消息由 AI 助手处理。",
    humanNonText: "只能转发文字消息，客户没有收到这条消息。",
    closedNonText: "只能转发文字消息，客户没有收到这条消息。发送文字回复会自动重新开启人工客服。",
    reopenedWeb: "人工客服已重新开启，你的回复已保存并发给客户。发送 /close 交还给 AI。",
    reopenedTelegram: "人工客服已重新开启，之后的消息由客服处理。发送 /close 交还给 AI。",
    anonymousAdminReminder: "这条回复是以匿名管理员身份发出的，已转给客户。建议用个人账号回复，方便团队看到是谁在处理。",
    mainAreaReminder: "请在客户对应的话题里回复，群组主区域的消息不会发给客户。",
  },
};

// Kept for existing imports: the English notices.
export const DEFAULT_TELEGRAM_NOTICES: Readonly<TelegramSupportNotices> = TELEGRAM_NOTICES.en;

export type TelegramBotTextKey = "welcome" | "unsupported" | "unavailable" | "humanActive" | "myLocation";
// Customer-facing texts of the private bot, per locale. noHuman answers /human when the chat has no staff desk; a
// locale without it uses the site's first locale's.
export type TelegramBotTexts = Record<TelegramBotTextKey, Record<string, string>> & { noHuman?: Record<string, string> };

export const TELEGRAM_BOT_TEXTS: Readonly<Required<TelegramBotTexts>> = {
  welcome: {
    en: "Hello! Ask me anything, share your location, or send /human to talk to a person.",
    zh: "你好！有什么问题都可以问我，也可以发送位置，或发送 /human 联系人工客服。",
  },
  unsupported: {
    en: "I can read text messages and locations only.",
    zh: "目前只能处理文字消息和位置。",
  },
  unavailable: {
    en: "Sorry, I cannot answer right now. Please try again in a moment.",
    zh: "抱歉，暂时无法回复，请稍后再试。",
  },
  humanActive: {
    en: "You are talking to our support team; they will reply here.",
    zh: "你正在和客服沟通，客服会在这里回复你。",
  },
  myLocation: { en: "My location", zh: "我的位置" },
  noHuman: {
    en: "Human support is not available in this chat.",
    zh: "当前暂未开启人工客服。",
  },
};

// A built-in text for a locale, or for its language (en-US uses en, zh-CN uses zh).
function builtInText(key: keyof TelegramBotTexts, locale: string): string | undefined {
  const texts: Record<string, string> = TELEGRAM_BOT_TEXTS[key];
  return texts[locale] ?? texts[locale.toLowerCase().split(/[-_]/)[0]];
}

// noHuman for every site locale: the site's text, the built-in one, then the first locale's (the built-in English one
// when the first locale has none either).
export function resolveNoHumanTexts(locales: readonly string[], overrides: Record<string, string> = {}): Record<string, string> {
  const own = (locale: string) => overrides[locale] ?? builtInText("noHuman", locale);
  const first = own(locales[0]) ?? TELEGRAM_BOT_TEXTS.noHuman.en;
  return Object.fromEntries(locales.map((locale) => [locale, own(locale) ?? first]));
}

const BOT_TEXT_KEYS: TelegramBotTextKey[] = ["welcome", "unsupported", "unavailable", "humanActive", "myLocation"];

// The staff notices: a built-in language with any notices replaced.
export function resolveNotices(language: "en" | "zh" = "en", overrides: Partial<TelegramSupportNotices> = {}): TelegramSupportNotices {
  const merged = { ...TELEGRAM_NOTICES[language] };
  for (const key of Object.keys(merged) as (keyof TelegramSupportNotices)[]) {
    const value = overrides[key];
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

// The bot texts for every site locale: the site's texts first, then the built-in en/zh ones (also for region locales
// such as en-US or zh-CN). A locale with neither throws, so a missing text is found when the chat is created; noHuman
// falls back to the first locale's instead.
export function resolveBotTexts(locales: readonly string[], overrides: Partial<TelegramBotTexts> = {}): TelegramBotTexts {
  if (!Array.isArray(locales) || locales.length === 0) throw new Error("Chat turn.locales must be a non-empty array");
  const resolved = {} as TelegramBotTexts;
  for (const key of BOT_TEXT_KEYS) {
    const group: Record<string, string> = {};
    for (const locale of locales) {
      const value = overrides[key]?.[locale] ?? builtInText(key, locale);
      if (typeof value !== "string" || value.trim().length === 0) {
        throw new Error(`Telegram bot text ${key} is missing a non-empty entry for locale "${locale}"`);
      }
      group[locale] = value;
    }
    resolved[key] = group;
  }
  resolved.noHuman = resolveNoHumanTexts(locales, overrides.noHuman);
  return resolved;
}
