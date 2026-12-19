import type { AdminMessageRow } from "../queries.js";
import { formatAdminTime, resolveAdminStrings, type PartialChatAdminStrings } from "./presets.js";

const MAP_LINK = /(https:\/\/www\.google\.com\/maps\?q=-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?)/;
const STATUS_CLASS = { complete: "ok", aborted: "warn", error: "err" } as const;

export type ChatTranscriptProps = {
  messages: AdminMessageRow[];
  locale?: string;
  strings?: PartialChatAdminStrings;
  formatTime?: (date: Date | string) => string;
};

export function ChatTranscript({ messages, locale = "en", strings: overrides, formatTime }: ChatTranscriptProps) {
  const s = resolveAdminStrings(locale, overrides);
  const renderTime = formatTime ?? ((value: Date | string) => formatAdminTime(value, locale, true));

  return (
    <div className="chat-admin-card">
      <h2 className="chat-admin-section-title">{s.transcriptTitle(messages.length)}</h2>
      {messages.length === 0 ? (
        <p className="chat-admin-empty">{s.emptyTranscript}</p>
      ) : (
        <div className="chat-admin-log">
          {messages.map((m) => (
            <article key={m.id} className={`chat-admin-msg ${m.role}`}>
              <header>
                <strong>{s.roles[m.role]}</strong>
                <time>{renderTime(m.createdAt)}</time>
                {m.role === "assistant" && m.status && (
                  <span className={`chat-admin-badge ${STATUS_CLASS[m.status] ?? ""}`}>
                    {s.status[m.status] ?? m.status}
                  </span>
                )}
                {m.role === "assistant" && (m.promptTokens !== null || m.completionTokens !== null) && (
                  <span>
                    {s.tokensPrefix} {m.promptTokens ?? "—"} / {m.completionTokens ?? "—"}
                  </span>
                )}
              </header>
              <p>
                {m.content.split(MAP_LINK).map((part, index) =>
                  index % 2 === 1 ? (
                    <a key={index} href={part} target="_blank" rel="noopener noreferrer">
                      {part}
                    </a>
                  ) : (
                    part
                  ),
                )}
              </p>
              {m.staffNote && <p className="chat-admin-staff-note">{m.staffNote}</p>}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
