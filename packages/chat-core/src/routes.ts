import type { FastifyInstance, FastifyReply } from "fastify";
import { extractCustomerContact } from "./contact.js";
import { subscribe, type ChatEvent } from "./events.js";
import { forwardToAgent, handoff } from "./handoff.js";
import { streamClosed, streamOpened } from "./presence.js";
import { admitChatRequest } from "./rate-limit.js";
import { chatRuntime } from "./runtime.js";
import { addMessage, agentMessagesAfter, claimPendingHandoff, ensureSession, getSession, isPendingHandoffActive, listMessages, listPublicMessages, setCustomerContact, type Place } from "./store.js";
import { runAiTurn } from "./turn.js";
import type { ChatMessage } from "./types.js";

const MAX_MESSAGES = 20;
const MAX_CHARS = 1000;
const HEARTBEAT_MS = 25_000;

// where the customer is, from the browser; accuracy in metres
type Body = { sessionId: string; locale: string; messages: (ChatMessage & { location?: Place })[] };

const sessionId = { type: "string", format: "uuid" } as const;

function markAction(reply: FastifyReply, action: string) {
  reply.header("X-Chat-Action", action);
  reply.header("Access-Control-Expose-Headers", "X-Chat-Action");
}

export async function chatRoutes(app: FastifyInstance) {
  const locale = { enum: [...chatRuntime().turn.locales] };
  // POST /chat - the conversation so far in. While the AI answers: its checked reply as plain text.
  // After a handoff to a person: the message is relayed to Telegram and the answer is {"mode":"human"} (JSON).
  app.post<{ Body: Body }>("/chat", {
    schema: {
      body: {
        type: "object",
        required: ["sessionId", "locale", "messages"],
        additionalProperties: false,
        properties: {
          sessionId,
          locale,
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
    const { sessionId: id, locale: lang } = request.body;
    const last = request.body.messages.at(-1)!;
    if (last.role !== "user") return reply.code(400).send({ error: "The last message must be from the user" });
    if (request.body.messages.slice(0, -1).some((m) => m.location)) return reply.code(400).send({ error: "Only the last message may carry a location" });
    const place = last.location && {
      ...last.location,
      latitude: Number(last.location.latitude.toFixed(6)),
      longitude: Number(last.location.longitude.toFixed(6)),
      timestamp: last.location.timestamp ?? Date.now(),
    };
    const { turn } = chatRuntime();
    // what is kept (back office, the history sent to staff): the customer's words plus a map link
    const stored = turn.formatStored(last.content, place, lang);
    const messages: ChatMessage[] = request.body.messages.map(({ role, content }) => ({ role, content }));

    let session = await getSession(id);
    const settings = await turn.settings();
    const language = turn.languageOf(last.content, lang);
    const countDaily = session?.mode !== "human" && !place && !isPendingHandoffActive(session, settings.idleMinutes);
    const limited = await admitChatRequest({ ip: request.ip, session: id, action: "message", countDaily },
      settings, turn.rateLimit, (message) => request.log.warn(message));
    if (limited) return reply.code(429).header("Retry-After", limited.retryAfter).send(turn.limitNotice(language, limited, settings));
    if (!session || session.locale !== lang) session = await ensureSession(id, lang, request.ip);

    // the visitor's message is stored only once it was passed on, so a retry after an error is not stored twice
    if (session.mode === "human") {
      try {
        await forwardToAgent(session.handoff_thread, place ? { place } : { text: last.content });
      } catch (err) {
        request.log.error(err);
        return reply.code(502).send({ error: "The message could not be passed on" });
      }
      await addMessage(id, "user", stored);
      return reply.send({ mode: "human" });
    }

    // stop the upstream request if the visitor closes the chat mid-reply
    const abort = new AbortController();
    reply.raw.on("close", () => { if (!reply.raw.writableFinished) abort.abort(); });

    const turnResult = await runAiTurn({
      session,
      siteLocale: lang,
      language: language,
      messages,
      lastContent: last.content,
      stored,
      place,
      settings: settings,
      signal: abort.signal,
      log: request.log,
    });
    if (turnResult.kind === "error") return reply.code(turnResult.statusCode).send({ error: turnResult.error });
    if (turnResult.kind === "forwarded") return reply.send({ mode: "human" });
    if (turnResult.action) markAction(reply, turnResult.action);
    return reply.type("text/plain; charset=utf-8").header("Cache-Control", "no-store").send(turnResult.text);
  });

  // POST /chat/handoff - the visitor asks for a person.
  app.post<{ Body: { sessionId: string; locale: string } }>("/chat/handoff", {
    schema: {
      body: { type: "object", required: ["sessionId", "locale"], additionalProperties: false, properties: { sessionId, locale } },
    },
  }, async (request, reply) => {
    const { turn, handoff: handoffPlugin } = chatRuntime();
    const { sessionId: id, locale: lang } = request.body;
    const settings = await turn.settings();
    const limited = await admitChatRequest({ ip: request.ip, session: id, action: "handoff", countDaily: false },
      settings, turn.rateLimit, (message) => request.log.warn(message));
    if (limited) return reply.code(429).header("Retry-After", limited.retryAfter).send(turn.limitNotice(lang, limited, settings));
    const session = await ensureSession(id, lang, request.ip);
    if (session.mode === "human") return reply.send({ mode: "human" });
    const activePending = isPendingHandoffActive(session, settings.idleMinutes) ? session.pending_handoff : null;
    if (session.channel !== "telegram" && !activePending) {
      const history = await listMessages(id);
      const userMessages = history.filter((m) => m.role === "user").map((m) => m.content);
      const contact = extractCustomerContact(userMessages, session.customer_contact, turn.contact);
      if (contact) {
        if (contact !== session.customer_contact) await setCustomerContact(id, contact);
      } else {
        const lastUser = userMessages.at(-1);
        const askLang = lastUser ? turn.languageOf(lastUser, lang) : lang;
        const claimed = await claimPendingHandoff(id, { locale: askLang, source: "button", createdAt: Date.now() }, settings.idleMinutes);
        if (claimed) {
          await addMessage(id, "assistant", turn.text.askContact[askLang], { status: "complete", model: "server" });
          return reply.send({ mode: "ai", prompt: turn.text.askContact[askLang] });
        }
        const latest = await getSession(id);
        if (latest?.mode === "human") return reply.send({ mode: "human" });
        if (isPendingHandoffActive(latest, settings.idleMinutes) && latest?.pending_handoff) {
          return reply.send({ mode: "ai", prompt: turn.text.askContact[latest.pending_handoff.locale] });
        }
      }
    }
    try {
      await handoff(
        id,
        activePending?.note,
        undefined,
        activePending?.label,
        handoffPlugin.staff.source.button,
      );
    } catch (err) {
      request.log.error(err);
      return reply.code(502).send({ error: "No agent could be reached" });
    }
    return reply.send({ mode: "human" });
  });

  // GET /chat/:sessionId/messages - returns recent non-error history and current mode for a browser session.
  // Authorized by possession of the random UUIDv4 sessionId (same model as /events); never exposes telegram sessions.
  app.get<{ Params: { sessionId: string } }>("/chat/:sessionId/messages", {
    config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    schema: {
      params: { type: "object", required: ["sessionId"], properties: { sessionId } },
    },
  }, async (request, reply) => {
    const id = request.params.sessionId.toLowerCase();
    const session = await getSession(id);
    if (!session || session.channel === "telegram") {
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

  // GET /chat/:sessionId/events - server-sent events for an open chat window:
  // "mode" (ai / human) on connect and on every change, "message" for each agent reply.
  // Agent replies carry their id, so a reconnect (Last-Event-ID, or ?after= on a fresh page) gets the ones it missed.
  app.get<{ Params: { sessionId: string }; Querystring: { after?: number } }>("/chat/:sessionId/events", {
    schema: {
      params: { type: "object", required: ["sessionId"], properties: { sessionId } },
      querystring: { type: "object", properties: { after: { type: "integer", minimum: 0 } } },
    },
  }, async (request, reply) => {
    const id = request.params.sessionId.toLowerCase();
    let lastSeen = Number(request.headers["last-event-id"]) || request.query.after || 0;
    const send = (e: ChatEvent) => {
      if (e.type === "message") {
        if (e.id <= lastSeen) return;
        reply.raw.write(`id: ${e.id}\nevent: message\ndata: ${JSON.stringify({ content: e.content })}\n\n`);
        lastSeen = e.id;
      } else reply.raw.write(`event: mode\ndata: ${JSON.stringify({ mode: e.mode })}\n\n`);
    };
    // Subscribe before the first snapshot so mode changes during lookup are not lost.
    let pending: ChatEvent[] | null = [];
    const unsubscribe = subscribe(id, (event) => {
      if (pending) pending.push(event);
      else send(event);
    });
    reply.raw.once("close", unsubscribe);
    let session;
    try {
      session = await getSession(id);
    } catch (error) {
      unsubscribe();
      throw error;
    }
    if (!session) {
      unsubscribe();
      return reply.code(404).send({ error: "Unknown chat session" });
    }
    if (reply.raw.destroyed) return reply;
    openEventStream(reply);
    streamOpened(session.id);
    const heartbeat = setInterval(() => reply.raw.write(": ping\n\n"), HEARTBEAT_MS);
    reply.raw.on("close", () => {
      clearInterval(heartbeat);
      streamClosed(session.id);
    });
    if (session.mode === "human") send({ type: "mode", mode: "human" });
    let missed;
    try {
      missed = await agentMessagesAfter(session.id, lastSeen);
    } catch (error) {
      // An open connection with an incomplete backlog would queue live replies forever.
      request.log.error(error);
      reply.raw.end();
      return;
    }
    if (reply.raw.destroyed) return;
    // A later committed row can be in the snapshot but not yet published.
    // Replay the offline prefix, queued events, then the unpublished tail in ID order.
    const firstLive = pending.find((event) => event.type === "message")?.id ?? Infinity;
    for (const m of missed) {
      if (m.id < firstLive) send({ type: "message", id: m.id, content: m.content });
    }
    if (session.mode === "ai") send({ type: "mode", mode: "ai" });
    for (const event of pending) send(event);
    for (const m of missed) {
      if (m.id > lastSeen) send({ type: "message", id: m.id, content: m.content });
    }
    pending = null;
  });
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
