import type { ChatContext } from "./context.js";
import { createLiveEvents } from "./events.js";
import { outsideSessionLock, routedDb, withJobLock, withSessionLock } from "./locks.js";
import { CORE_MIGRATIONS, migrate, type MigrationSet } from "./migrate.js";
import { createOutbox } from "./outbox.js";
import { createHandoffs } from "./handoff.js";
import { registerContext } from "./internal.js";
import { createIdleHandback } from "./idle.js";
import {
  createInbound, type AgentReplyResult, type CloseHumanResult, type CustomerMessageInput, type CustomerMessageResult, type HandoffRequestInput, type HandoffRequestResult,
} from "./inbound.js";
import { createSessionQueue } from "./queue.js";
import { createRateLimiter } from "./rate-limit.js";
import { createStore, type ChatStore } from "./store.js";
import { createTurns } from "./turn.js";
import type {
  AgentChannel, ChatDb, ChatEvent, ChatEventSink, ChatLogger, ChatRedis, ChatRoutes, CustomerChannel, HandoffPlugin, LlmClient, TurnPlugin,
} from "./types.js";

const DAY_MS = 86_400_000;
// the daily purge may delete many rows: it gets longer than the other jobs before it is stopped
const PURGE_TIMEOUT_MS = 30 * 60_000;

export type ChatOptions = {
  // a pg.Pool (query + connect), or createChatDb(pool), which host and plugin code should use for their own queries
  db: ChatDb;
  // optional: without it, rate limits count per process
  redis?: ChatRedis;
  llm: LlmClient;
  turn: TurnPlugin;
  // required when agent is set
  handoff?: HandoffPlugin;
  // the staff desk, built once for this Chat
  agent?: (chat: Chat) => AgentChannel;
  // the platforms customers write on, such as webChannel() from @n2ns/chat-web; ids must be unique
  customers?: ((chat: Chat) => CustomerChannel)[];
  // purge horizon for conversations and channel records (default 365)
  retentionDays?: number;
  // longest time one session's serialized work (one AI turn with its checks) may hold the session lock; past it the
  // lock and its connection are released and the request answers 502 (default 120000)
  sessionLockTimeoutMs?: number;
  // defaults to console
  logger?: ChatLogger;
  // called after each reported change is committed; a throwing handler is logged and never affects the conversation
  onEvent?: (event: ChatEvent) => void | Promise<void>;
};

export interface Chat {
  // the storage functions of this chat (also passed to plugin hooks as turn.store)
  readonly store: ChatStore;
  // a Fastify plugin: registers every channel's routes and ties start/stop to Fastify onReady/onClose
  readonly fastify: ChatRoutes;
  // a customer wrote (serialized per session)
  customerMessage(input: CustomerMessageInput): Promise<CustomerMessageResult>;
  // the customer asked for a person (serialized per session)
  requestHandoff(input: HandoffRequestInput): Promise<HandoffRequestResult>;
  // staff replied in a thread; a repeated idempotencyKey stores nothing (serialized per session)
  agentReply(thread: string, text: string, idempotencyKey?: string): Promise<AgentReplyResult>;
  // staff ended human support in a thread (serialized per session)
  closeHuman(thread: string): Promise<CloseHumanResult>;
  // applies the SQL files of the core and of every channel package not yet applied (see n2n_chat_migrations); returns
  // the files it applied. A host with its own migration tool applies the same files in the same order instead.
  migrate(): Promise<string[]>;
  // starts the idle handback sweep, the channels and the daily purge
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
    outsideSessionLock(() => {
      void Promise.resolve()
        .then(() => onEvent(event))
        .catch((err) => {
          try {
            logger.error(err);
          } catch {
            // a throwing logger must not reach the conversation either
          }
        });
    });
  };
  const lockTimeout = options.sessionLockTimeoutMs ?? 120_000;
  const db = routedDb(options.db);
  const queue = createSessionQueue((sessionId, fn) => withSessionLock(options.db, sessionId, lockTimeout, logger, fn));
  const ctx = {
    db,
    redis: options.redis,
    llm: options.llm,
    turn: options.turn,
    handoff: options.handoff as HandoffPlugin,
    logger,
    retentionDays,
    emit,
    queue,
    live: createLiveEvents(db, logger),
    store: createStore(db, { bumpSessionEpoch: queue.bumpSessionEpoch, emit }),
    rateLimit: createRateLimiter(options.redis),
    customers: new Map(),
  } as ChatContext;
  ctx.idle = createIdleHandback(ctx);
  ctx.handoffs = createHandoffs(ctx);
  ctx.turns = createTurns(ctx);
  ctx.inbound = createInbound(ctx);
  ctx.outbox = createOutbox(ctx);

  let purgeTimer: NodeJS.Timeout | undefined;
  let purging: Promise<void> | undefined;
  let started = false;

  const runPurge = () => {
    if (purging) return purging;
    const channelPurges = [ctx.agent, ...ctx.customers.values()]
      .flatMap((channel) => (channel?.purge ? [channel.purge.bind(channel)] : []));
    purging = withJobLock(options.db, "purge", logger, () => ctx.store.purge(retentionDays, channelPurges), PURGE_TIMEOUT_MS)
      .then(() => {}, (err) => logger.error(err))
      .finally(() => { purging = undefined; });
    return purging;
  };

  const chat: Chat = {
    store: ctx.store,
    customerMessage: (input) => ctx.inbound.customerMessage(input),
    requestHandoff: (input) => ctx.inbound.requestHandoff(input),
    agentReply: (thread, text, idempotencyKey) => ctx.inbound.agentReply(thread, text, idempotencyKey),
    closeHuman: (thread) => ctx.inbound.closeHuman(thread),
    migrate: async () => {
      const sets: MigrationSet[] = [CORE_MIGRATIONS];
      for (const channel of [...ctx.customers.values(), ctx.agent]) {
        const set = channel?.migrations;
        if (set && !sets.some((s) => s.package === set.package)) sets.push(set);
      }
      return migrate(options.db, sets, logger);
    },
    fastify: Object.assign(async (app: any) => {
      for (const customer of ctx.customers.values()) if (customer.routes) await app.register(customer.routes);
      if (ctx.agent?.routes) await app.register(ctx.agent.routes);
      app.addHook("onReady", async () => { await chat.start(); });
      app.addHook("onClose", async () => { await chat.stop(); });
    }, { [Symbol.for("skip-override")]: true }),
    async start() {
      if (started) return;
      started = true;
      await ctx.live.listen();
      await ctx.idle.start();
      ctx.outbox.start();
      for (const customer of ctx.customers.values()) await customer.start?.();
      void runPurge();
      purgeTimer = setInterval(() => void runPurge(), DAY_MS);
      purgeTimer.unref?.();
    },
    async stop() {
      if (!started) {
        for (const customer of ctx.customers.values()) await customer.stop?.();
        return;
      }
      started = false;
      if (purgeTimer) clearInterval(purgeTimer);
      purgeTimer = undefined;
      await ctx.outbox.stop();
      for (const customer of ctx.customers.values()) await customer.stop?.();
      await ctx.idle.stop();
      await ctx.live.unlisten();
      await purging;
    },
  };
  registerContext(chat, ctx);
  ctx.agent = options.agent?.(chat);
  for (const factory of options.customers ?? []) {
    const customer = factory(chat);
    if (ctx.customers.has(customer.id)) throw new Error(`createChat: two customer channels use the id "${customer.id}"`);
    ctx.customers.set(customer.id, customer);
  }
  return chat;
}
