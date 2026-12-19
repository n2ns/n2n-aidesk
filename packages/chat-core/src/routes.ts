import type { FastifyInstance, FastifyReply } from "fastify";
import { extractCustomerContact } from "./contact.js";
import type { ChatContext } from "./context.js";
import type { LiveEvent } from "./events.js";
import { isNotDelivered } from "./handoff.js";
import { AGENT_PAGE_SIZE, isPendingHandoffActive, type Place } from "./store.js";
import type { ChatMessage } from "./types.js";

const MAX_MESSAGES = 20;
const MAX_HISTORY = 19;
const MAX_CHARS = 1000;
const DEFAULT_MAX_STREAMS = 3;
const DRAIN_TIMEOUT_MS = 1_000;
const NOT_PASSED_ON = "The message could not be passed on";
// The message may have reached staff: a client resends it under a new clientMessageId (see README).
const DELIVERY_UNKNOWN = "chat_delivery_unknown";
const HEARTBEAT_MS = 25_000;

// where the customer is, from the browser; accuracy in metres
type Body = { sessionId: string; clientMessageId?: string; locale: string; messages: (ChatMessage & { location?: Place })[] };

const sessionId = { type: "string", format: "uuid" } as const;

function markAction(reply: FastifyReply, action: string) {
  reply.header("X-Chat-Action", action);
  reply.header("Access-Control-Expose-Headers", "X-Chat-Action");
}

export type ChatRoutesOptions = {
  // open GET /chat/:sessionId/events streams allowed per session; more get HTTP 429 (default 3)
  maxStreamsPerSession?: number;
};

export type WebRoutes = ReturnType<typeof createWebRoutes>;

// The web channel's HTTP and SSE routes for one Chat instance (protocol: docs/protocol.md).
export function createWebRoutes(ctx: ChatContext) {
  const streamsBySession = new Map<string, number>();
  const activeClosers = new Set<() => void>();
  const {
    addMessage, agentMessagesAfter, claimPendingHandoff, confirmForward, ensureSession, getSession,
    listHandoffMessages, listPublicMessages, listRecentMessages, priorForward, rejectForward, releaseForwardKey, setCustomerContact,
  } = ctx.store;
  const { forwardToAgent, handoff, handoffSummaryMaxMessageId } = ctx.handoffs;
  const { streamClosed, streamOpened } = ctx.presence;
  const { runSerially } = ctx.queue;
  const { runAiTurn } = ctx.turns;
  const subscribe = ctx.live.subscribe;

  // Ends all open SSE responses, rejects in-flight/new SSE openings on registered apps,
  // and clears heartbeat timers so app.close() can finish promptly.
  function closeStreams() {
    for (const close of [...activeClosers]) close();
  }


  async function chatRoutes(app: FastifyInstance, options: ChatRoutesOptions = {}) {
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
      const { turn } = ctx;
      // what is kept (back office, the history sent to staff): the customer's words plus a map link
      const stored = turn.formatStored(last.content, place, lang);

      // stop the upstream request if the visitor closes the chat mid-reply or while queued
      const abort = new AbortController();
      reply.raw.on("close", () => { if (!reply.raw.writableFinished) abort.abort(); });

      return runSerially(id, async () => {
        if (abort.signal.aborted) return;

        let session = await getSession(id);
        if (session && session.channel !== "web") {
          return reply.code(404).send({ error: "Unknown chat session" });
        }
        const settings = await turn.settings();
        const language = turn.languageOf(last.content, lang);
        const countDaily = session?.mode !== "human" && !isPendingHandoffActive(session, settings.idleMinutes) &&
          (turn.countsTowardDailyLimit?.({ content: last.content, place, language }) ?? true);
        const limited = await ctx.rateLimit.admit({ ip: request.ip, session: id, action: "message", countDaily },
          settings, turn.rateLimit, (message) => request.log.warn(message));
        if (limited) {
          ctx.emit({ type: "rate_limited", sessionId: id, channel: "web", window: limited.window });
          return reply.code(429).header("Retry-After", limited.retryAfter).send(turn.limitNotice(language, limited, settings));
        }
        if (!session || session.locale !== lang) {
          session = await ensureSession(id, lang, request.ip);
          if (!session) return reply.code(404).send({ error: "Unknown chat session" });
        }

        const key = request.body.clientMessageId;
        let rejectedId: number | undefined;
        if (key) {
          const prior = await priorForward(id, key);
          if (prior?.delivered) return reply.send({ mode: session.mode });
          if (prior && !prior.rejected) return reply.code(502).send({ error: NOT_PASSED_ON, code: DELIVERY_UNKNOWN });
          if (prior && session.mode === "human") rejectedId = prior.id;
          else if (prior) await releaseForwardKey(prior.id);
        }
        if (session.mode === "human") {
          let messageId = rejectedId;
          try {
            messageId ??= await addMessage(id, "user", stored, undefined, false, undefined, key);
          } catch (err) {
            request.log.error(err);
            return reply.code(502).send({ error: NOT_PASSED_ON });
          }
          try {
            // a rejected message that a later handoff summary already showed staff is not posted again
            if (rejectedId === undefined || rejectedId > handoffSummaryMaxMessageId(id)) {
              await forwardToAgent(session.handoff_thread, place ? { place } : { text: last.content });
            }
          } catch (err) {
            request.log.error(err);
            if (isNotDelivered(err)) {
              try {
                if (key) await rejectForward(messageId);
                return reply.code(502).send({ error: NOT_PASSED_ON });
              } catch (markError) {
                request.log.error(markError);
              }
            }
            return reply.code(502).send({ error: NOT_PASSED_ON, code: DELIVERY_UNKNOWN });
          }
          if (key) {
            try {
              await confirmForward(messageId);
            } catch (err) {
              request.log.error(err);
              return reply.code(502).send({ error: NOT_PASSED_ON, code: DELIVERY_UNKNOWN });
            }
          }
          return reply.send({ mode: "human" });
        }

        const recent = place ? [] : await listRecentMessages(id, MAX_HISTORY);
        const messages: ChatMessage[] = [
          ...recent.map((m) => {
            const role: ChatMessage["role"] = m.role === "user" ? "user" : "assistant";
            const content = turn.historyContent ? turn.historyContent(m.content, role) : m.content;
            return { role, content: content.slice(0, MAX_CHARS) };
          }),
          { role: "user", content: last.content },
        ];

        // Read-only hint for plugins that tighten validation (e.g. stale confirmations); never sent to the model.
        const previousClientMessage = request.body.messages.at(-2);
        const clientPreviousReply = previousClientMessage?.role === "assistant" ? previousClientMessage.content : undefined;
        const turnResult = await runAiTurn({
          session,
          siteLocale: lang,
          language,
          messages,
          clientPreviousReply,
          clientMessageId: key,
          lastContent: last.content,
          stored,
          place,
          settings,
          signal: abort.signal,
          log: request.log,
        });
        if (turnResult.kind === "error") {
          // A keyed message stored during this turn but not confirmed may already have reached staff.
          const unknown = turnResult.statusCode === 502 && key !== undefined &&
            await priorForward(id, key).then((prior) => prior !== undefined && !prior.delivered, () => true);
          return reply.code(turnResult.statusCode).send({ error: turnResult.error, ...(unknown ? { code: DELIVERY_UNKNOWN } : {}) });
        }
        if (turnResult.kind === "forwarded") return reply.send({ mode: "human" });
        if (turnResult.action) markAction(reply, turnResult.action);
        return reply.type("text/plain; charset=utf-8").header("Cache-Control", "no-store").send(turnResult.text);
      });
    });

    // POST /chat/handoff - the visitor asks for a person.
    app.post<{ Body: { sessionId: string; locale: string } }>("/chat/handoff", {
      schema: {
        body: { type: "object", required: ["sessionId", "locale"], additionalProperties: false, properties: { sessionId, locale } },
      },
    }, async (request, reply) => {
      const { turn, handoff: handoffPlugin } = ctx;
      const id = request.body.sessionId.toLowerCase();
      const lang = request.body.locale;

      return runSerially(id, async () => {
        const existing = await getSession(id);
        if (existing && existing.channel !== "web") {
          return reply.code(404).send({ error: "Unknown chat session" });
        }
        const settings = await turn.settings();
        const limited = await ctx.rateLimit.admit({ ip: request.ip, session: id, action: "handoff", countDaily: false },
          settings, turn.rateLimit, (message) => request.log.warn(message));
        if (limited) {
          ctx.emit({ type: "rate_limited", sessionId: id, channel: "web", window: limited.window });
          return reply.code(429).header("Retry-After", limited.retryAfter).send(turn.limitNotice(lang, limited, settings));
        }
        const session = await ensureSession(id, lang, request.ip);
        if (!session) return reply.code(404).send({ error: "Unknown chat session" });
        if (session.mode === "human") return reply.send({ mode: "human" });
        const activePending = isPendingHandoffActive(session, settings.idleMinutes) ? session.pending_handoff : null;
        if (!activePending) {
          const history = await listHandoffMessages(id);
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
      if (!session || session.channel !== "web") {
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
      });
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
      if (!session || session.channel !== "web") {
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
