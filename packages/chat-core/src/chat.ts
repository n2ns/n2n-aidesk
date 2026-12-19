import type { ChatContext } from "./context.js";
import { createLiveEvents } from "./events.js";
import { createHandoffs } from "./handoff.js";
import { registerContext } from "./internal.js";
import { createPresence } from "./presence.js";
import { createSessionQueue } from "./queue.js";
import { createRateLimiter } from "./rate-limit.js";
import { createWebRoutes, type ChatRoutesOptions } from "./routes.js";
import { createStore, type ChatStore } from "./store.js";
import { createTurns } from "./turn.js";
import type {
  AgentChannel, ChatDb, ChatEvent, ChatEventSink, ChatLogger, ChatRedis, ChatRoutes, HandoffPlugin, LlmClient, TurnPlugin,
} from "./types.js";

const DAY_MS = 86_400_000;

export type ChatOptions = {
  // a pg.Pool (query + connect)
  db: ChatDb;
  // optional: without it, rate limits count per process
  redis?: ChatRedis;
  llm: LlmClient;
  turn: TurnPlugin;
  // required when agent is set
  handoff?: HandoffPlugin;
  // the staff desk, built once for this Chat
  agent?: (chat: Chat) => AgentChannel;
  // options of the web routes registered by chat.fastify
  web?: ChatRoutesOptions;
  // purge horizon for conversations and channel records (default 365)
  retentionDays?: number;
  // defaults to console
  logger?: ChatLogger;
  // called after each reported change is committed; a throwing handler is logged and never affects the conversation
  onEvent?: (event: ChatEvent) => void | Promise<void>;
};

export interface Chat {
  // the storage functions of this chat (also passed to plugin hooks as turn.store)
  readonly store: ChatStore;
  // a Fastify plugin: registers the chat routes and ties start/stop to Fastify onReady/onClose
  readonly fastify: ChatRoutes;
  // starts the presence sweep and the daily purge
  start(): Promise<void>;
  // ends open SSE streams, waits for in-flight background work and stops timers; does not close the pool or Redis
  stop(): Promise<void>;
}

export function createChat(options: ChatOptions): Chat {
  if (options.agent && !options.handoff) throw new Error("createChat: handoff is required when agent is set");
  const retentionDays = options.retentionDays ?? 365;
  if (!Number.isInteger(retentionDays) || retentionDays < 1) throw new Error("createChat: retentionDays must be a positive integer");
  const logger = options.logger ?? console;
  const onEvent = options.onEvent;
  const emit: ChatEventSink = (event) => {
    if (!onEvent) return;
    void Promise.resolve()
      .then(() => onEvent(event))
      .catch((err) => {
        try {
          logger.error(err);
        } catch {
          // a throwing logger must not reach the conversation either
        }
      });
  };
  const queue = createSessionQueue();
  const ctx = {
    db: options.db,
    redis: options.redis,
    llm: options.llm,
    turn: options.turn,
    handoff: options.handoff as HandoffPlugin,
    logger,
    retentionDays,
    emit,
    queue,
    live: createLiveEvents(),
    store: createStore(options.db, { bumpSessionEpoch: queue.bumpSessionEpoch, emit }),
    rateLimit: createRateLimiter(options.redis),
  } as ChatContext;
  ctx.presence = createPresence(ctx);
  ctx.handoffs = createHandoffs(ctx);
  ctx.turns = createTurns(ctx);
  const web = createWebRoutes(ctx);
  ctx.web = web;

  let purgeTimer: NodeJS.Timeout | undefined;
  let purging: Promise<void> | undefined;
  let started = false;

  const runPurge = () => {
    if (purging) return purging;
    const channelPurges = ctx.agent?.purge ? [ctx.agent.purge.bind(ctx.agent)] : [];
    purging = ctx.store.purge(retentionDays, channelPurges)
      .catch((err) => logger.error(err))
      .finally(() => { purging = undefined; });
    return purging;
  };

  const chat: Chat = {
    store: ctx.store,
    fastify: Object.assign(async (app: any) => {
      await app.register(web.chatRoutes, options.web ?? {});
      if (ctx.agent?.routes) await app.register(ctx.agent.routes);
      app.addHook("onReady", async () => { await chat.start(); });
      app.addHook("onClose", async () => { await chat.stop(); });
    }, { [Symbol.for("skip-override")]: true }),
    async start() {
      if (started) return;
      started = true;
      if (ctx.agent) await ctx.presence.start();
      void runPurge();
      purgeTimer = setInterval(() => void runPurge(), DAY_MS);
      purgeTimer.unref?.();
    },
    async stop() {
      if (!started) {
        web.closeStreams();
        return;
      }
      started = false;
      web.closeStreams();
      if (purgeTimer) clearInterval(purgeTimer);
      purgeTimer = undefined;
      await ctx.presence.stop();
      await purging;
    },
  };
  ctx.agent = options.agent?.(chat);
  registerContext(chat, ctx);
  return chat;
}
