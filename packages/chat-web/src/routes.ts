import type { FastifyInstance, FastifyReply } from "fastify";
import type { Chat, ChatMessage, Place } from "@n2ns/chat-core";
import type { ChatContext } from "@n2ns/chat-core/internal";
import type { LiveEvent } from "@n2ns/chat-core/events";
import { AGENT_PAGE_SIZE } from "@n2ns/chat-core/store";
import type { WebPresence } from "./presence.js";

const MAX_MESSAGES = 20;
const MAX_CHARS = 1000;
const DEFAULT_MAX_STREAMS = 3;
const DRAIN_TIMEOUT_MS = 1_000;
const HEARTBEAT_MS = 25_000;

// where the customer is, from the browser; accuracy in metres
type Body = { sessionId: string; clientMessageId?: string; locale: string; messages: (ChatMessage & { location?: Place })[] };

const sessionId = { type: "string", format: "uuid" } as const;

function markAction(reply: FastifyReply, action: string) {
  reply.header("X-Chat-Action", action);
  reply.header("Access-Control-Expose-Headers", "X-Chat-Action");
}

export type WebRoutesOptions = {
  // open GET /chat/:sessionId/events streams allowed per session; more get HTTP 429 (default 3)
  maxStreamsPerSession?: number;
};

export type WebRoutes = ReturnType<typeof createWebRoutes>;

// The web channel's HTTP and SSE routes for one Chat (protocol: docs/protocol.md).
export function createWebRoutes(chat: Chat, ctx: ChatContext, presence: WebPresence, channelId: string) {
  const streamsBySession = new Map<string, number>();
  const activeClosers = new Set<() => void>();
  const { agentMessagesAfter, getSession, listPublicMessages } = ctx.store;
  const { streamClosed, streamOpened } = presence;
  const subscribe = ctx.live.subscribe;

  // Ends all open SSE responses, rejects in-flight/new SSE openings on registered apps,
  // and clears heartbeat timers so app.close() can finish promptly.
  function closeStreams() {
    for (const close of [...activeClosers]) close();
  }


  async function chatRoutes(app: FastifyInstance, options: WebRoutesOptions = {}) {
    const maxStreams = options.maxStreamsPerSession ?? DEFAULT_MAX_STREAMS;
    const locale = { enum: [...ctx.turn.locales] };
    let closing = false;
    const instanceStreams = new Set<() => void>();
    const closeInstance = () => {
      closing = true;
      for (const close of [...instanceStreams]) close();
    };
    activeClosers.add(closeInstance);
    app.addHook("preClose", async () => {
      closeInstance();
    });
    app.addHook("onClose", async () => {
      closeInstance();
      activeClosers.delete(closeInstance);
    });
    // POST /chat - accepts the messages array for @n2ns/chat-widget compatibility, uses only the newest user message
    // (plus its optional location), and builds model context from server-stored history.
    // While the AI answers: its checked reply as plain text.
    // After a handoff to a person: the message is relayed to the handoff channel and the answer is {"mode":"human"} (JSON).
    app.post<{ Body: Body }>("/chat", {
      schema: {
        body: {
          type: "object",
          required: ["sessionId", "locale", "messages"],
          additionalProperties: false,
          properties: {
            sessionId,
            locale,
            clientMessageId: { type: "string", minLength: 1, maxLength: 128 },
            messages: {
              type: "array",
              minItems: 1,
              maxItems: MAX_MESSAGES,
              items: {
                type: "object",
                required: ["role", "content"],
                additionalProperties: false,
                properties: {
                  role: { enum: ["user", "assistant"] },
                  content: { type: "string", minLength: 1, maxLength: MAX_CHARS },
                  // "send my location" in the chat window; only on the newest message (checked below)
                  location: {
                    type: "object",
                    required: ["latitude", "longitude"],
                    additionalProperties: false,
                    properties: {
                      latitude: { type: "number", minimum: -90, maximum: 90 },
                      longitude: { type: "number", minimum: -180, maximum: 180 },
                      accuracy: { type: "number", minimum: 0 },
                      timestamp: { type: "number", minimum: 0, maximum: 253402300799999 },
                    },
                  },
                },
              },
            },
          },
        },
      },
    }, async (request, reply) => {
      const id = request.body.sessionId.toLowerCase();
      const lang = request.body.locale;
      const last = request.body.messages.at(-1)!;
      if (last.role !== "user") return reply.code(400).send({ error: "The last message must be from the user" });
      if (request.body.messages.slice(0, -1).some((m) => m.location)) return reply.code(400).send({ error: "Only the last message may carry a location" });
      const place = last.location && {
        ...last.location,
        latitude: Number(last.location.latitude.toFixed(6)),
        longitude: Number(last.location.longitude.toFixed(6)),
        timestamp: last.location.timestamp ?? Date.now(),
      };
      // stop the upstream request if the visitor closes the chat mid-reply or while queued
      const abort = new AbortController();
      reply.raw.on("close", () => { if (!reply.raw.writableFinished) abort.abort(); });

      // Read-only hint for plugins that tighten validation (e.g. stale confirmations); never sent to the model.
      const previousClientMessage = request.body.messages.at(-2);
      const clientPreviousReply = previousClientMessage?.role === "assistant" ? previousClientMessage.content : undefined;
      const result = await chat.customerMessage({
        channel: channelId,
        sessionId: id,
        locale: lang,
        content: last.content,
        place,
        clientMessageId: request.body.clientMessageId,
        clientPreviousReply,
        rateKey: request.ip,
        ip: request.ip,
        signal: abort.signal,
        log: request.log,
      });
      switch (result.kind) {
        case "aborted":
          return;
        case "limited":
          return reply.code(429).header("Retry-After", result.rejection.retryAfter).send(result.notice);
        case "error":
          return reply.code(result.statusCode).send({ error: result.error, ...(result.code ? { code: result.code } : {}) });
        case "forwarded":
          return reply.send({ mode: result.mode });
        default:
          if (result.action) markAction(reply, result.action);
          return reply.type("text/plain; charset=utf-8").header("Cache-Control", "no-store").send(result.text);
      }
    });

    // POST /chat/handoff - the visitor asks for a person.
    app.post<{ Body: { sessionId: string; locale: string } }>("/chat/handoff", {
      schema: {
        body: { type: "object", required: ["sessionId", "locale"], additionalProperties: false, properties: { sessionId, locale } },
      },
    }, async (request, reply) => {
      const result = await chat.requestHandoff({
        channel: channelId,
        sessionId: request.body.sessionId,
        locale: request.body.locale,
        rateKey: request.ip,
        ip: request.ip,
        log: request.log,
      });
      switch (result.kind) {
        case "limited":
          return reply.code(429).header("Retry-After", result.rejection.retryAfter).send(result.notice);
        case "error":
          return reply.code(result.statusCode).send({ error: result.error });
        case "ask-contact":
          return reply.send({ mode: "ai", prompt: result.prompt });
        default:
          return reply.send({ mode: "human" });
      }
    });

    // GET /chat/:sessionId/messages - returns recent non-error history and current mode for a web session.
    // Authorized by possession of the random UUIDv4 sessionId (same model as /events); rejects non-web sessions.
    app.get<{ Params: { sessionId: string } }>("/chat/:sessionId/messages", {
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
      schema: {
        params: { type: "object", required: ["sessionId"], properties: { sessionId } },
      },
    }, async (request, reply) => {
      const id = request.params.sessionId.toLowerCase();
      const session = await getSession(id);
      if (!session || session.channel !== channelId) {
        return reply.code(404).send({ error: "Unknown chat session" });
      }
      const rows = await listPublicMessages(session.id);
      const hasEverHuman = Boolean(
        session.handoff_thread !== null ||
        session.mode === "human" ||
        rows.some((m) => m.role === "agent"),
      );
      return reply.header("Cache-Control", "no-store").send({
        mode: session.mode,
        hasEverHuman,
        messages: rows.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          at: m.created_at.getTime(),
        })),
      });
    });

    // GET /chat/:sessionId/events - server-sent events for an open web chat window:
    // "mode" (ai / human) on connect and on every change, "message" for each agent reply.
    // Agent replies carry their id, so a reconnect (Last-Event-ID, or ?after= on a fresh page) gets the ones it missed.
    app.get<{ Params: { sessionId: string }; Querystring: { after?: number } }>("/chat/:sessionId/events", {
      schema: {
        params: { type: "object", required: ["sessionId"], properties: { sessionId } },
        querystring: { type: "object", properties: { after: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } } },
      },
    }, async (request, reply) => {
      if (closing) return reply.code(503).send({ error: "Server is shutting down" });
      const id = request.params.sessionId.toLowerCase();
      let lastSeen = parseLastEventId(request.headers["last-event-id"]) ?? request.query.after ?? 0;
      let streamClosedFlag = false;
      let draining: Promise<void> | undefined;
      let releaseDrain: (() => void) | undefined;
      const write = (chunk: string) => {
        if (streamClosedFlag || reply.raw.destroyed || reply.raw.writableEnded) return;
        // Live publishers cannot pause. Disconnect rather than grow an unbounded queue.
        if (draining) return reply.raw.destroy();
        if (reply.raw.write(chunk)) return;
        draining = new Promise<void>(resolve => {
          const timer = setTimeout(() => reply.raw.destroy(), DRAIN_TIMEOUT_MS);
          const release = () => {
            clearTimeout(timer);
            reply.raw.off("drain", release);
            draining = releaseDrain = undefined;
            resolve();
          };
          releaseDrain = release;
          reply.raw.once("drain", release);
        });
      };
      const send = (e: LiveEvent) => {
        if (e.type === "message") {
          if (e.id <= lastSeen) return;
          write(`id: ${e.id}\nevent: message\ndata: ${JSON.stringify({ content: e.content })}\n\n`);
          lastSeen = e.id;
        } else write(`event: mode\ndata: ${JSON.stringify({ mode: e.mode })}\n\n`);
      };
      // Subscribe before the first snapshot so mode changes during lookup are not lost.
      let pending: LiveEvent[] | null = [];
      const unsubscribe = subscribe(id, (event) => {
        if (pending && pending.length >= AGENT_PAGE_SIZE) reply.raw.destroy();
        else if (pending) pending.push(event);
        else send(event);
      }, () => lastSeen);
      reply.raw.once("close", unsubscribe);
      let session;
      try {
        session = await getSession(id);
      } catch (error) {
        unsubscribe();
        throw error;
      }
      if (closing) {
        unsubscribe();
        return reply.code(503).send({ error: "Server is shutting down" });
      }
      if (!session || session.channel !== channelId) {
        unsubscribe();
        return reply.code(404).send({ error: "Unknown chat session" });
      }
      if (reply.raw.destroyed) return reply;
      const count = streamsBySession.get(id) ?? 0;
      if (count >= maxStreams) {
        unsubscribe();
        return reply.code(429).send({ error: "Too many open chat streams" });
      }
      openEventStream(reply);
      streamsBySession.set(id, count + 1);
      streamOpened(session.id);
      const heartbeat = setInterval(() => {
        if (!streamClosedFlag && !reply.raw.destroyed && !reply.raw.writableEnded) {
          if (!draining) write(": ping\n\n");
        }
      }, HEARTBEAT_MS);
      const cleanup = () => {
        if (streamClosedFlag) return;
        streamClosedFlag = true;
        releaseDrain?.();
        const remaining = streamsBySession.get(id)! - 1;
        if (remaining) streamsBySession.set(id, remaining);
        else streamsBySession.delete(id);
        instanceStreams.delete(closeStream);
        clearInterval(heartbeat);
        unsubscribe();
        streamClosed(session.id);
      };
      const closeStream = () => {
        cleanup();
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.end();
        }
      };
      instanceStreams.add(closeStream);
      reply.raw.off("close", unsubscribe);
      reply.raw.once("close", cleanup);
      if (session.mode === "human") send({ type: "mode", mode: "human" });
      // Merge live events into the paged backlog without advancing the cursor
      // past an unread page. Announce AI mode after offline agent messages.
      let announceAi = session.mode === "ai";
      try {
        while (!streamClosedFlag && !reply.raw.destroyed) {
          const page = await agentMessagesAfter(session.id, lastSeen);
          for (const m of page) {
            if (streamClosedFlag || reply.raw.destroyed) return;
            const firstLive = pending.find(event => event.type === "message");
            if (firstLive && firstLive.id <= m.id) {
              if (draining) await draining;
              if (announceAi) send({ type: "mode", mode: "ai" });
              announceAi = false;
              while (pending.length) {
                const event = pending[0];
                if (event.type === "message" && event.id > m.id) break;
                if (draining) await draining;
                send(pending.shift()!);
              }
            }
            if (draining) await draining;
            send({ type: "message", id: m.id, content: m.content });
          }
          if (page.length < AGENT_PAGE_SIZE) break;
        }
        if (draining) await draining;
        if (streamClosedFlag || reply.raw.destroyed) return;
        if (announceAi) send({ type: "mode", mode: "ai" });
        while (pending.length || draining) {
          if (draining) await draining;
          if (streamClosedFlag || reply.raw.destroyed) return;
          if (pending.length) send(pending.shift()!);
        }
      } catch (error) {
        request.log.error(error);
        closeStream();
        return;
      }
      pending = null;
    });
  }

  return { chatRoutes, closeStreams };
}

function parseLastEventId(header: string | string[] | undefined): number | undefined {
  const raw = typeof header === "string" ? header.trim() : "";
  if (!/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

function openEventStream(reply: FastifyReply) {
  reply.hijack();
  reply.raw.writeHead(200, {
    ...(reply.getHeaders() as Record<string, string>), // CORS headers set by @fastify/cors
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
}
