import type { ChatStrings } from "./ChatWidget.js";

function isZh(locale: string): boolean {
  return locale.toLowerCase().startsWith("zh");
}

// Builds complete default UI strings for the given locale ("en" or "zh", falling back to "en").
export function defaultChatStrings(locale: string, assistantName?: string, phone?: string): ChatStrings {
  const cleanPhone = phone?.trim();
  if (isZh(locale)) {
    const name = assistantName?.trim() || "在线客服";
    return {
      open: "打开客服",
      openUnread: (count) => `打开客服（${count} 条未读）`,
      close: "关闭客服",
      title: name,
      sub: "AI 助手为您解答",
      subHuman: "人工客服接待中",
      greeting: `您好！我是${name}，请问有什么可以帮您？`,
      placeholder: "输入您的问题…",
      send: "发送",
      typing: "正在输入",
      error: cleanPhone ? `${name}暂时无法回复，请稍后再试或致电 ${cleanPhone}。` : `${name}暂时无法回复，请稍后再试。`,
      note: `由 ${name} 提供支持`,
      human: "转人工",
      humanJoined: "已接入人工客服",
      humanEnded: `人工客服已结束，继续由${name}为您服务`,
      agent: "客服",
      humanError: cleanPhone ? `暂时无法接通人工客服，请致电 ${cleanPhone}。` : "暂时无法接通人工客服，请稍后再试。",
      humanUnavailable: cleanPhone ? `当前暂不支持在线转人工，请致电 ${cleanPhone}。` : "当前暂不支持在线转人工。",
      sendLocation: "发送我的位置",
      myLocation: "我的位置",
      locating: "正在获取位置…",
      locationDenied: "未获取定位权限，请允许浏览器访问您的位置。",
      locationTimeout: "获取位置超时，请重试。",
      locationUnavailable: "暂时无法获取您的位置。",
      locationUnsupported: "当前浏览器不支持定位功能。",
    };
  }

  const name = assistantName?.trim() || "Online Support";
  return {
    open: "Open chat",
    openUnread: (count) => `Open chat (${count} unread)`,
    close: "Close chat",
    title: name,
    sub: "AI assistant",
    subHuman: "Connected to human support",
    greeting: `Hello! I'm ${name}. How can I help you today?`,
    placeholder: "Type your message…",
    send: "Send",
    typing: "Typing",
    error: cleanPhone
      ? `${name} is temporarily unavailable. Please try again or call ${cleanPhone}.`
      : `${name} is temporarily unavailable. Please try again shortly.`,
    note: `Powered by ${name}`,
    human: "Human agent",
    humanJoined: "Connected to a human agent",
    humanEnded: `Human support ended. ${name} will continue helping you.`,
    agent: "Agent",
    humanError: cleanPhone
      ? `Could not reach a human agent right now. Please call ${cleanPhone}.`
      : "Could not reach a human agent right now. Please try again shortly.",
    humanUnavailable: cleanPhone
      ? `Human support is not available in chat. Please call ${cleanPhone}.`
      : "Human support is not available in chat.",
    sendLocation: "Share my location",
    myLocation: "My location",
    locating: "Getting location…",
    locationDenied: "Location permission was denied.",
    locationTimeout: "Timed out while getting your location.",
    locationUnavailable: "Your location is currently unavailable.",
    locationUnsupported: "Location sharing is not supported in this browser.",
  };
}

// Merges optional partial overrides over the built-in locale preset.
export function resolveChatStrings(
  locale: string,
  overrides?: Partial<ChatStrings>,
  assistantName?: string,
  phone?: string,
): ChatStrings {
  const base = defaultChatStrings(locale, assistantName, phone);
  if (!overrides) return base;
  const merged: ChatStrings = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      (merged as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}
