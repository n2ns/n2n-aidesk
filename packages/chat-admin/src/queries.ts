import type { ChatDb, Role } from "@n2ns/chat-core/types";

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;
const MAX_PAGE = 10_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SessionMode = "ai" | "human";

export type SessionFilters = {
  locale?: string | null;
  mode?: SessionMode | null;
  channel?: string | null;
  q?: string | null;
  from?: Date | string | null;
  to?: Date | string | null;
  page?: number;
  pageSize?: number;
};

export type AdminSessionSummary = {
  id: string;
  channel: string;
  locale: string;
  mode: SessionMode;
  customerContact: string | null;
  createdAt: Date;
  lastMessageAt: Date;
  messageCount: number;
  firstUserMessage: string | null;
  promptTokens: number;
  completionTokens: number;
};

export type SessionListResult = {
  rows: AdminSessionSummary[];
  total: number;
  page: number;
  pageSize: number;
};

export type AdminSessionDetail = {
  id: string;
  channel: string;
  locale: string;
  mode: SessionMode;
  handoffThread: string | null;
  ip: string | null;
  customerContact: string | null;
  createdAt: Date;
  lastMessageAt: Date;
  promptTokens: number;
  completionTokens: number;
  models: string[];
};

export type AdminMessageRow = {
  id: number;
  role: Role;
  content: string;
  status: "complete" | "aborted" | "error" | null;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  staffNote: string | null;
  createdAt: Date;
};

export type SessionDetailResult = {
  session: AdminSessionDetail;
  messages: AdminMessageRow[];
};

function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, "\\$&")}%`;
}

function parseDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

const WHERE_CLAUSE = `
  ($1::text IS NULL OR s.locale = $1)
  AND ($2::text IS NULL OR s.mode = $2)
  AND ($3::text IS NULL OR s.channel = $3)
  AND ($4::timestamptz IS NULL OR s.last_message_at >= $4)
  AND ($5::timestamptz IS NULL OR s.last_message_at <= $5)
  AND (
    $6::text IS NULL
    OR s.customer_contact ILIKE $6 ESCAPE '\\'
    OR EXISTS (
      SELECT 1 FROM chat_messages m
      WHERE m.session_id = s.id AND m.content ILIKE $6 ESCAPE '\\'
    )
  )
`;

type RawListRow = {
  id: string;
  channel: string;
  locale: string;
  mode: SessionMode;
  customer_contact: string | null;
  created_at: Date | string;
  last_message_at: Date | string;
  message_count: number | string;
  first_user_message: string | null;
  prompt_tokens: number | string;
  completion_tokens: number | string;
};

// Queries paginated conversation summaries with optional locale, mode, channel, date range, and text search filters.
export async function listSessions(db: ChatDb, filters: SessionFilters = {}): Promise<SessionListResult> {
  const page = Math.max(1, Math.min(MAX_PAGE, Math.trunc(filters.page ?? 1) || 1));
  const pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(filters.pageSize ?? DEFAULT_PAGE_SIZE) || DEFAULT_PAGE_SIZE));
  const locale = filters.locale?.trim() || null;
  const mode = filters.mode === "ai" || filters.mode === "human" ? filters.mode : null;
  const channel = filters.channel?.trim() || null;
  const from = parseDate(filters.from);
  const to = parseDate(filters.to);
  const queryText = filters.q?.trim().slice(0, 200) || null;

  const filterParams: unknown[] = [locale, mode, channel, from, to, queryText ? likePattern(queryText) : null];
  const offset = (page - 1) * pageSize;

  const [listRes, countRes] = await Promise.all([
    db.query<RawListRow>(
      `SELECT s.id,
              s.channel,
              s.locale,
              s.mode,
              s.customer_contact,
              s.created_at,
              s.last_message_at,
              st.message_count,
              st.prompt_tokens,
              st.completion_tokens,
              fu.first_user_message
       FROM chat_sessions s
       CROSS JOIN LATERAL (
         SELECT count(*)::int AS message_count,
                coalesce(sum(prompt_tokens), 0)::int AS prompt_tokens,
                coalesce(sum(completion_tokens), 0)::int AS completion_tokens
         FROM chat_messages
         WHERE session_id = s.id
       ) st
       LEFT JOIN LATERAL (
         SELECT CASE WHEN length(content) > 80 THEN left(content, 80) || '…' ELSE content END AS first_user_message
         FROM chat_messages
         WHERE session_id = s.id AND role = 'user'
         ORDER BY id ASC
         LIMIT 1
       ) fu ON true
       WHERE ${WHERE_CLAUSE}
       ORDER BY s.last_message_at DESC, s.id
       LIMIT $7 OFFSET $8`,
      [...filterParams, pageSize, offset],
    ),
    db.query<{ total: number | string }>(
      `SELECT count(*)::int AS total FROM chat_sessions s WHERE ${WHERE_CLAUSE}`,
      filterParams,
    ),
  ]);

  return {
    rows: listRes.rows.map((r) => ({
      id: r.id,
      channel: r.channel,
      locale: r.locale,
      mode: r.mode,
      customerContact: r.customer_contact,
      createdAt: toDate(r.created_at),
      lastMessageAt: toDate(r.last_message_at),
      messageCount: Number(r.message_count),
      firstUserMessage: r.first_user_message,
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
    })),
    total: Number(countRes.rows[0]?.total ?? 0),
    page,
    pageSize,
  };
}

type RawDetailRow = {
  id: string;
  channel: string;
  locale: string;
  mode: SessionMode;
  handoff_thread: string | null;
  ip: string | null;
  customer_contact: string | null;
  created_at: Date | string;
  last_message_at: Date | string;
  prompt_tokens: number | string;
  completion_tokens: number | string;
  models: string[] | null;
};

type RawMessageRow = {
  id: string | number;
  role: Role;
  content: string;
  status: "complete" | "aborted" | "error" | null;
  model: string | null;
  prompt_tokens: number | string | null;
  completion_tokens: number | string | null;
  staff_note: string | null;
  created_at: Date | string;
};

// Queries one conversation's metadata, token/model totals, and chronological transcript.
export async function getSession(db: ChatDb, id: string): Promise<SessionDetailResult | null> {
  if (!UUID_RE.test(id)) return null;
  const normalizedId = id.toLowerCase();

  const [sessionRes, messageRes] = await Promise.all([
    db.query<RawDetailRow>(
      `SELECT s.id,
              s.channel,
              s.locale,
              s.mode,
              s.handoff_thread,
              host(s.ip) AS ip,
              s.customer_contact,
              s.created_at,
              s.last_message_at,
              coalesce(sum(m.prompt_tokens), 0)::int AS prompt_tokens,
              coalesce(sum(m.completion_tokens), 0)::int AS completion_tokens,
              array_remove(array_agg(DISTINCT m.model ORDER BY m.model), NULL) AS models
       FROM chat_sessions s
       LEFT JOIN chat_messages m ON m.session_id = s.id
       WHERE s.id = $1
       GROUP BY s.id`,
      [normalizedId],
    ),
    db.query<RawMessageRow>(
      `SELECT id::bigint AS id,
              role,
              content,
              status,
              model,
              prompt_tokens,
              completion_tokens,
              staff_note,
              created_at
       FROM chat_messages
       WHERE session_id = $1
       ORDER BY id ASC`,
      [normalizedId],
    ),
  ]);

  const row = sessionRes.rows[0];
  if (!row) return null;

  return {
    session: {
      id: row.id,
      channel: row.channel,
      locale: row.locale,
      mode: row.mode,
      handoffThread: row.handoff_thread,
      ip: row.ip,
      customerContact: row.customer_contact,
      createdAt: toDate(row.created_at),
      lastMessageAt: toDate(row.last_message_at),
      promptTokens: Number(row.prompt_tokens),
      completionTokens: Number(row.completion_tokens),
      models: Array.isArray(row.models) ? row.models : [],
    },
    messages: messageRes.rows.map((m) => ({
      id: Number(m.id),
      role: m.role,
      content: m.content,
      status: m.status,
      model: m.model,
      promptTokens: m.prompt_tokens === null ? null : Number(m.prompt_tokens),
      completionTokens: m.completion_tokens === null ? null : Number(m.completion_tokens),
      staffNote: m.staff_note,
      createdAt: toDate(m.created_at),
    })),
  };
}
