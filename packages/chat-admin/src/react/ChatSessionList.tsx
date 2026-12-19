import type { ReactNode } from "react";
import type { AdminSessionSummary } from "../queries.js";
import { formatAdminTime, resolveAdminStrings, type PartialChatAdminStrings } from "./presets.js";

export type AdminExtraColumn<TRow extends AdminSessionSummary = AdminSessionSummary> = {
  key: string;
  header: ReactNode;
  align?: "left" | "right";
  render: (row: TRow) => ReactNode;
};

export type ChatSessionListProps<TRow extends AdminSessionSummary = AdminSessionSummary> = {
  rows: TRow[];
  total: number;
  page: number;
  pageSize: number;
  locale?: string;
  strings?: PartialChatAdminStrings;
  extraColumns?: AdminExtraColumn<TRow>[];
  onSelectSession?: (row: TRow) => void;
  renderSessionLink?: (row: TRow, label: ReactNode) => ReactNode;
  onPageChange?: (nextPage: number) => void;
  formatTime?: (date: Date | string) => string;
  formatLocale?: (sessionLocale: string) => string;
};

export function ChatSessionList<TRow extends AdminSessionSummary = AdminSessionSummary>({
  rows,
  total,
  page,
  pageSize,
  locale = "en",
  strings: overrides,
  extraColumns = [],
  onSelectSession,
  renderSessionLink,
  onPageChange,
  formatTime,
  formatLocale,
}: ChatSessionListProps<TRow>) {
  const s = resolveAdminStrings(locale, overrides);
  const renderTime = formatTime ?? ((value: Date | string) => formatAdminTime(value, locale, false));
  const pages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)));

  const wrapSelect = (row: TRow, label: ReactNode) => {
    if (renderSessionLink) return renderSessionLink(row, label);
    if (onSelectSession) {
      return (
        <button type="button" className="chat-admin-link-btn" onClick={() => onSelectSession(row)}>
          {label}
        </button>
      );
    }
    return label;
  };

  return (
    <div className="chat-admin-list">
      <div className="chat-admin-card chat-admin-table-card">
        {rows.length === 0 ? (
          <p className="chat-admin-empty">{s.emptyList}</p>
        ) : (
          <table className="chat-admin-table">
            <thead>
              <tr>
                <th>{s.columns.lastMessage}</th>
                <th>{s.columns.started}</th>
                <th>{s.columns.channel}</th>
                <th>{s.columns.locale}</th>
                <th>{s.columns.mode}</th>
                <th className="num">{s.columns.messages}</th>
                <th>{s.columns.firstMessage}</th>
                <th className="num">{s.columns.tokens}</th>
                {extraColumns.map((col) => (
                  <th key={col.key} className={col.align === "right" ? "num" : undefined}>
                    {col.header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td className="chat-admin-nowrap">{wrapSelect(row, renderTime(row.lastMessageAt))}</td>
                  <td className="chat-admin-nowrap">{renderTime(row.createdAt)}</td>
                  <td>{row.channel}</td>
                  <td>{formatLocale ? formatLocale(row.locale) : row.locale}</td>
                  <td>
                    <span className={`chat-admin-badge ${row.mode === "human" ? "warn" : "info"}`}>
                      {row.mode === "human" ? s.mode.human : s.mode.ai}
                    </span>
                  </td>
                  <td className="num">{row.messageCount}</td>
                  <td className="chat-admin-first">
                    {wrapSelect(row, row.firstUserMessage ?? s.noUserMessage)}
                  </td>
                  <td className="num">
                    {row.promptTokens.toLocaleString("en-US")} / {row.completionTokens.toLocaleString("en-US")}
                  </td>
                  {extraColumns.map((col) => (
                    <td key={col.key} className={col.align === "right" ? "num" : undefined}>
                      {col.render(row)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="chat-admin-pager">
        <span>{s.pagerSummary({ total, page: Math.min(page, pages), pages })}</span>
        {onPageChange && (
          <span className="chat-admin-pagelinks">
            {page > 1 && (
              <button type="button" onClick={() => onPageChange(Math.min(page - 1, pages))}>
                {s.prevPage}
              </button>
            )}
            {page < pages && (
              <button type="button" onClick={() => onPageChange(page + 1)}>
                {s.nextPage}
              </button>
            )}
          </span>
        )}
      </div>
    </div>
  );
}
