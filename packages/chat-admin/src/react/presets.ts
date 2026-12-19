export type ChatAdminStrings = {
  emptyList: string;
  emptyTranscript: string;
  noUserMessage: string;
  transcriptTitle: (count: number) => string;
  pagerSummary: (info: { total: number; page: number; pages: number }) => string;
  prevPage: string;
  nextPage: string;
  mode: {
    label: string;
    ai: string;
    human: string;
  };
  roles: {
    user: string;
    assistant: string;
    agent: string;
  };
  status: {
    complete: string;
    aborted: string;
    error: string;
  };
  columns: {
    lastMessage: string;
    started: string;
    channel: string;
    locale: string;
    mode: string;
    messages: string;
    firstMessage: string;
    tokens: string;
  };
  facts: {
    sessionId: string;
    channel: string;
    locale: string;
    ip: string;
    contact: string;
    mode: string;
    handoffThread: string;
    started: string;
    lastMessage: string;
    tokens: string;
    models: string;
  };
  tokensPrefix: string;
};

export type PartialChatAdminStrings = Partial<Omit<ChatAdminStrings, "mode" | "roles" | "status" | "columns" | "facts">> & {
  mode?: Partial<ChatAdminStrings["mode"]>;
  roles?: Partial<ChatAdminStrings["roles"]>;
  status?: Partial<ChatAdminStrings["status"]>;
  columns?: Partial<ChatAdminStrings["columns"]>;
  facts?: Partial<ChatAdminStrings["facts"]>;
};

const EN_STRINGS: ChatAdminStrings = {
  emptyList: "No conversations found.",
  emptyTranscript: "No messages in this conversation.",
  noUserMessage: "(no user message)",
  transcriptTitle: (count) => `Messages (${count})`,
  pagerSummary: ({ total, page, pages }) => `${total} total · Page ${page} of ${pages}`,
  prevPage: "Previous",
  nextPage: "Next",
  mode: { label: "Mode", ai: "AI", human: "Human" },
  roles: { user: "Customer", assistant: "AI", agent: "Agent" },
  status: { complete: "Complete", aborted: "Aborted", error: "Error" },
  columns: {
    lastMessage: "Last active",
    started: "Started",
    channel: "Channel",
    locale: "Locale",
    mode: "Mode",
    messages: "Messages",
    firstMessage: "First message",
    tokens: "Tokens",
  },
  facts: {
    sessionId: "Session ID",
    channel: "Channel",
    locale: "Locale",
    ip: "IP address",
    contact: "Contact",
    mode: "Mode",
    handoffThread: "Handoff thread",
    started: "Started",
    lastMessage: "Last active",
    tokens: "Tokens (in / out)",
    models: "Models",
  },
  tokensPrefix: "tokens",
};

const ZH_STRINGS: ChatAdminStrings = {
  emptyList: "暂无对话记录。",
  emptyTranscript: "该对话暂无消息。",
  noUserMessage: "（无客户消息）",
  transcriptTitle: (count) => `对话内容（${count} 条）`,
  pagerSummary: ({ total, page, pages }) => `共 ${total} 条 · 第 ${page} / ${pages} 页`,
  prevPage: "上一页",
  nextPage: "下一页",
  mode: { label: "模式", ai: "AI", human: "人工" },
  roles: { user: "客户", assistant: "AI", agent: "客服" },
  status: { complete: "完成", aborted: "中止", error: "错误" },
  columns: {
    lastMessage: "最后活跃",
    started: "开始时间",
    channel: "渠道",
    locale: "语言",
    mode: "模式",
    messages: "消息数",
    firstMessage: "首条消息",
    tokens: "Token",
  },
  facts: {
    sessionId: "会话 ID",
    channel: "渠道",
    locale: "语言",
    ip: "IP 地址",
    contact: "联系方式",
    mode: "模式",
    handoffThread: "转人工话题",
    started: "开始时间",
    lastMessage: "最后活跃",
    tokens: "Token（输入 / 输出）",
    models: "模型",
  },
  tokensPrefix: "tokens",
};

export function defaultAdminStrings(locale = "en"): ChatAdminStrings {
  return locale.toLowerCase().startsWith("zh") ? ZH_STRINGS : EN_STRINGS;
}

export function resolveAdminStrings(locale = "en", overrides?: PartialChatAdminStrings): ChatAdminStrings {
  const base = defaultAdminStrings(locale);
  if (!overrides) return base;
  return {
    ...base,
    ...overrides,
    mode: { ...base.mode, ...overrides.mode },
    roles: { ...base.roles, ...overrides.roles },
    status: { ...base.status, ...overrides.status },
    columns: { ...base.columns, ...overrides.columns },
    facts: { ...base.facts, ...overrides.facts },
  };
}

export function formatAdminTime(value: Date | string, locale = "en", withSeconds = false): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    ...(withSeconds ? { second: "2-digit" } : {}),
    hour12: false,
  };
  const normalized = locale.trim().replace(/_/g, "-") || "en";
  try {
    return new Intl.DateTimeFormat(normalized, options).format(date);
  } catch {
    return new Intl.DateTimeFormat("en", options).format(date);
  }
}
