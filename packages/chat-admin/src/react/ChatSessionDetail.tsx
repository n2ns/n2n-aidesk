import type { ReactNode } from "react";
import type { AdminMessageRow, AdminSessionDetail } from "../queries.js";
import { ChatTranscript } from "./ChatTranscript.js";
import { formatAdminTime, resolveAdminStrings, type PartialChatAdminStrings } from "./presets.js";

export type AdminFactItem = {
  key: string;
  label: string;
  value: ReactNode;
};

export type ChatSessionDetailProps<TSession extends AdminSessionDetail = AdminSessionDetail> = {
  session: TSession;
  messages: AdminMessageRow[];
  locale?: string;
  strings?: PartialChatAdminStrings;
  extraFacts?: AdminFactItem[] | ((session: TSession) => AdminFactItem[]);
  formatTime?: (date: Date | string) => string;
  formatLocale?: (sessionLocale: string) => string;
};

export function ChatSessionDetail<TSession extends AdminSessionDetail = AdminSessionDetail>({
  session,
  messages,
  locale = "en",
  strings: overrides,
  extraFacts,
  formatTime,
  formatLocale,
}: ChatSessionDetailProps<TSession>) {
  const s = resolveAdminStrings(locale, overrides);
  const renderTime = formatTime ?? ((value: Date | string) => formatAdminTime(value, locale, true));
  const resolvedExtra = typeof extraFacts === "function" ? extraFacts(session) : (extraFacts ?? []);

  const facts: AdminFactItem[] = [
    { key: "sessionId", label: s.facts.sessionId, value: <span className="chat-admin-session-id">{session.id}</span> },
    { key: "channel", label: s.facts.channel, value: session.channel },
    { key: "locale", label: s.facts.locale, value: formatLocale ? formatLocale(session.locale) : session.locale },
    { key: "ip", label: s.facts.ip, value: session.ip ?? "—" },
    { key: "contact", label: s.facts.contact, value: session.customerContact ?? "—" },
    {
      key: "mode",
      label: s.facts.mode,
      value: (
        <span className={`chat-admin-badge ${session.mode === "human" ? "warn" : "info"}`}>
          {session.mode === "human" ? s.mode.human : s.mode.ai}
        </span>
      ),
    },
    { key: "handoffThread", label: s.facts.handoffThread, value: session.handoffThread ?? "—" },
    { key: "started", label: s.facts.started, value: renderTime(session.createdAt) },
    { key: "lastMessage", label: s.facts.lastMessage, value: renderTime(session.lastMessageAt) },
    {
      key: "tokens",
      label: s.facts.tokens,
      value: `${session.promptTokens.toLocaleString("en-US")} / ${session.completionTokens.toLocaleString("en-US")}`,
    },
    { key: "models", label: s.facts.models, value: session.models.length ? session.models.join(", ") : "—" },
    ...resolvedExtra,
  ];

  return (
    <div className="chat-admin-detail">
      <div className="chat-admin-card">
        <dl className="chat-admin-facts">
          {facts.map((item) => (
            <div key={item.key}>
              <dt>{item.label}</dt>
              <dd>{item.value}</dd>
            </div>
          ))}
        </dl>
      </div>
      <ChatTranscript messages={messages} locale={locale} strings={overrides} formatTime={formatTime} />
    </div>
  );
}
