import type { ChatDb } from "@n2ns/chat-core/types";
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest, preHandlerHookHandler } from "fastify";
import {
  getSession,
  listSessions,
  MAX_PAGE_SIZE,
  type AdminSessionDetail,
  type AdminSessionSummary,
  type SessionMode,
} from "./queries.js";

export type ChatAdminRoutesOptions<
  TListRow extends AdminSessionSummary = AdminSessionSummary,
  TDetail extends AdminSessionDetail = AdminSessionDetail,
> = {
  db: ChatDb;
  prefix?: string;
  // Required host authorization guard; routes expose customer IPs, contacts, and full transcripts.
  preHandler: preHandlerHookHandler | preHandlerHookHandler[];
  enrichSessions?: (rows: AdminSessionSummary[], request: FastifyRequest) => Promise<TListRow[]> | TListRow[];
  enrichSession?: (session: AdminSessionDetail, request: FastifyRequest) => Promise<TDetail> | TDetail;
};

type ListQuery = {
  locale?: string;
  mode?: SessionMode;
  channel?: string;
  q?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
};

function joinPath(prefix: string | undefined, suffix: string): string {
  if (!prefix) return suffix;
  const clean = prefix.replace(/\/+$/, "");
  if (!clean) return suffix;
  return `${clean.startsWith("/") ? clean : `/${clean}`}${suffix}`;
}

// Registers read-only admin routes (GET /sessions and GET /sessions/:id) guarded by the host's preHandler.
export function chatAdminRoutes<
  TListRow extends AdminSessionSummary = AdminSessionSummary,
  TDetail extends AdminSessionDetail = AdminSessionDetail,
>(options: ChatAdminRoutesOptions<TListRow, TDetail>): FastifyPluginAsync {
  const { db, prefix, preHandler, enrichSessions, enrichSession } = options;
  const handlers = Array.isArray(preHandler) ? preHandler : [preHandler];
  if (handlers.length === 0 || handlers.some((handler) => typeof handler !== "function")) {
    throw new Error("chatAdminRoutes requires a preHandler function or non-empty array of preHandler functions");
  }

  return async function registerChatAdminRoutes(app: FastifyInstance) {
    const routeGuard = { preHandler: handlers };

    app.get<{ Querystring: ListQuery }>(
      joinPath(prefix, "/sessions"),
      {
        ...routeGuard,
        schema: {
          querystring: {
            type: "object",
            additionalProperties: false,
            properties: {
              locale: { type: "string", minLength: 1, maxLength: 32 },
              mode: { enum: ["ai", "human"] },
              channel: { type: "string", minLength: 1, maxLength: 32 },
              q: { type: "string", maxLength: 200 },
              from: { type: "string", minLength: 1, maxLength: 64 },
              to: { type: "string", minLength: 1, maxLength: 64 },
              page: { type: "integer", minimum: 1, maximum: 10000 },
              pageSize: { type: "integer", minimum: 1, maximum: MAX_PAGE_SIZE },
            },
          },
        },
      },
      async (request, reply) => {
        if (request.query.from !== undefined && Number.isNaN(Date.parse(request.query.from))) {
          return reply.code(400).send({ error: "Invalid 'from' date" });
        }
        if (request.query.to !== undefined && Number.isNaN(Date.parse(request.query.to))) {
          return reply.code(400).send({ error: "Invalid 'to' date" });
        }
        const result = await listSessions(db, request.query);
        const rows = enrichSessions ? await enrichSessions(result.rows, request) : result.rows;
        return reply.header("Cache-Control", "no-store").send({
          ...result,
          rows,
        });
      },
    );

    app.get<{ Params: { id: string } }>(
      joinPath(prefix, "/sessions/:id"),
      {
        ...routeGuard,
        schema: {
          params: {
            type: "object",
            required: ["id"],
            properties: {
              id: { type: "string", format: "uuid" },
            },
          },
        },
      },
      async (request, reply) => {
        const result = await getSession(db, request.params.id);
        if (!result) return reply.code(404).send({ error: "Chat session not found" });
        const session = enrichSession ? await enrichSession(result.session, request) : result.session;
        return reply.header("Cache-Control", "no-store").send({
          session,
          messages: result.messages,
        });
      },
    );
  };
}
