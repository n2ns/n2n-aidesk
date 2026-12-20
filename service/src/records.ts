import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Chat } from "@n2ns/aidesk-core";

// The read-only records API for the site's admin pages: GET /admin/sessions (filters locale, mode, q; limit up to
// 200, default 50; offset; each item with its first visitor message and tokens) and GET /admin/sessions/:id (with
// the visitor's address and the models that answered), with Authorization: Bearer <adminToken>.
export function recordsRoutes(chat: Chat, adminToken: string) {
  const expected = Buffer.from(adminToken);
  const authorized = (header: string | undefined) => {
    const match = /^Bearer (.+)$/.exec(header ?? "");
    if (!match) return false;
    const given = Buffer.from(match[1]);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  return async (app: FastifyInstance) => {
    app.addHook("onRequest", async (request, reply) => {
      if (!authorized(request.headers.authorization)) return reply.code(401).send({ error: "Unauthorized" });
    });
    app.get<{ Querystring: { locale?: string; mode?: "ai" | "human"; q?: string; limit?: number; offset?: number } }>("/admin/sessions", {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            locale: { type: "string", minLength: 1, maxLength: 32 },
            mode: { type: "string", enum: ["ai", "human"] },
            q: { type: "string", minLength: 1, maxLength: 200 },
            limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
            offset: { type: "integer", minimum: 0, default: 0 },
          },
        },
      },
    }, async (request) => {
      const { locale, mode, q, limit = 50, offset = 0 } = request.query;
      return chat.store.listConversations({ ...(locale ? { locale } : {}), ...(mode ? { mode } : {}), ...(q ? { q } : {}), limit, offset });
    });
    app.get<{ Params: { id: string } }>("/admin/sessions/:id", async (request, reply) => {
      const record = await chat.store.conversationRecord(request.params.id);
      if (!record) return reply.code(404).send({ error: "Unknown chat session" });
      return record;
    });
  };
}
