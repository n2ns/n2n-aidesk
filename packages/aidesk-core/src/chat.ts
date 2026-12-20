import type { ChatContext } from "./context.js";
import { CORE_MIGRATIONS, openDatabase, type ChatDatabase } from "./db.js";
import { createLiveEvents } from "./events.js";
import { limitModelRequests } from "./model-limit.js";
import { createSiteEvents, type SiteEvents, type SiteEventsOptions } from "./site-events.js";
import { withTimeLimit } from "./time-limit.js";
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
  AgentChannel, ChatEvent, ChatEventSink, ChatLogger, ChatRoutes, CustomerChannel, HandoffPlugin, LlmClient, TurnPlugin,
} from "./types.js";

const DAY_MS = 86_400_000;
// the daily purge may delete many rows: it gets longer than the other jobs before it is stopped
const PURGE_TIMEOUT_MS = 30 * 60_000;

export type ChatOptions = {
  // the SQLite database file (created with its directory when missing; ":memory:" for a database in memory). The schema
  // is created and upgraded by createChat.
  databasePath: string;
  // the SQL migration directories of channel packages (such as TELEGRAM_MIGRATIONS from @n2ns/aidesk-telegram/migrations),
  // numbered after the core's; give every directory the program can use, whether or not its channel is configured
  migrations?: readonly URL[];
  llm: LlmClient;
  turn: TurnPlugin;
  // required when agent is set
  handoff?: HandoffPlugin;
  // the staff desk, built once for this Chat
  agent?: (chat: Chat) => AgentChannel;
  // the platforms customers write on, such as webChannel() from @n2ns/aidesk-web; ids must be unique
  customers?: ((chat: Chat) => CustomerChannel)[];
  // purge horizon for conversations and channel records (default 365)
  retentionDays?: number;
  // the most model requests (streams and JSON requests, plugins' included) running at once; more wait their turn,
  // first come first served (default 4)
  maxConcurrentModelRequests?: number;
  // longest time one session's serialized work (one AI turn with its checks) may take; past it the next work of the
  // session may start and the request answers 502 (default 120000)
  sessionLockTimeoutMs?: number;
  // defaults to console
  logger?: ChatLogger;
  // sends the site session_started, handoff_started, handoff_thread_changed and handoff_closed events, signed with secret (see site-events.ts)
  siteEvents?: SiteEventsOptions;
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
  // starts the idle handback sweep, the channels and the daily purge
  start(): Promise<void>;
  // ends open SSE streams, waits for in-flight background work, stops timers and closes the database
  stop(): Promise<void>;
}

export function createChat(options: ChatOptions): Chat {
  if (options.agent && !options.handoff) throw new Error("createChat: handoff is required when agent is set");
  const retentionDays = options.retentionDays ?? 365;
  if (!Number.isInteger(retentionDays) || retentionDays < 1) throw new Error("createChat: retentionDays must be a positive integer");
  const maxModelRequests = options.maxConcurrentModelRequests ?? 4;
  if (!Number.isInteger(maxModelRequests) || maxModelRequests < 1) {
    throw new Error("createChat: maxConcurrentModelRequests must be a positive integer");
  }
  const logger = options.logger ?? console;
  const onEvent = options.onEvent;
  let siteEvents: SiteEvents | undefined;
  const emit: ChatEventSink = (event) => {
    siteEvents?.record(event);
    if (!onEvent) return;
    db.afterCommit(async () => {
      try {
        await onEvent(event);
      } catch (err) {
        try {
          logger.error(err);
        } catch {
          // a throwing logger must not reach the conversation either
        }
      }
    });
  };
  const lockTimeout = options.sessionLockTimeoutMs ?? 120_000;
  const db = openDatabase(options.databasePath);
  try {
    db.migrate([CORE_MIGRATIONS, ...(options.migrations ?? [])]);
    if (options.siteEvents) siteEvents = createSiteEvents(db, options.siteEvents, logger);
  } catch (err) {
    db.close();
    throw err;
  }
  const queue = createSessionQueue((_sessionId, fn) => withTimeLimit("The session work", lockTimeout, fn));
  const ctx = {
    db: db as ChatDatabase,
    llm: limitModelRequests(options.llm, maxModelRequests),
    turn: options.turn,
    handoff: options.handoff as HandoffPlugin,
    logger,
    retentionDays,
    emit,
    queue,
    live: createLiveEvents(logger),
    store: createStore(db, { bumpSessionEpoch: queue.bumpSessionEpoch, emit }),
    rateLimit: createRateLimiter(),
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
    purging = withTimeLimit("The job purge", PURGE_TIMEOUT_MS, () => ctx.store.purge(retentionDays, channelPurges))
      .then(() => {}, (err) => logger.error(err))
      .finally(() => { purging = undefined; });
    return purging;
  };

  // Staff calls look up a thread before they enter the session queue.
  const staffCalls = new Set<Promise<unknown>>();
  async function trackStaff<T>(call: Promise<T>) {
    staffCalls.add(call);
    try {
      return await call;
    } finally {
      staffCalls.delete(call);
    }
  }

  const chat: Chat = {
    store: ctx.store,
    customerMessage: (input) => ctx.inbound.customerMessage(input),
    requestHandoff: (input) => ctx.inbound.requestHandoff(input),
    agentReply: (thread, text, idempotencyKey) => trackStaff(ctx.inbound.agentReply(thread, text, idempotencyKey)),
    closeHuman: (thread) => trackStaff(ctx.inbound.closeHuman(thread)),
    fastify: Object.assign(async (app: any) => {
      // Fastify runs close hooks in reverse order. Channel sweeps need the database until they stop.
      app.addHook("onClose", async () => { await chat.stop(); });
      for (const customer of ctx.customers.values()) if (customer.routes) await app.register(customer.routes);
      if (ctx.agent?.routes) await app.register(ctx.agent.routes);
      app.addHook("onReady", async () => { await chat.start(); });
    }, { [Symbol.for("skip-override")]: true }),
    async start() {
      if (started) return;
      ctx.agent?.prepareThreads?.();
      if (!ctx.agent || ctx.agent.acceptsThread) {
        const sessions = db.all<{ id: string; thread: string | null }>(
          "SELECT id, handoff_thread AS thread FROM chat_sessions WHERE mode = 'human'",
        );
        for (const { id, thread } of sessions) {
          if (thread && ctx.agent?.acceptsThread?.(thread)) continue;
          await ctx.store.closeHumanSession(id, ctx.agent ? "unreachable" : "disabled");
        }
      }
      started = true;
      await ctx.idle.start();
      ctx.outbox.start();
      siteEvents?.start();
      for (const customer of ctx.customers.values()) await customer.start?.();
      void runPurge();
      purgeTimer = setInterval(() => void runPurge(), DAY_MS);
      purgeTimer.unref?.();
    },
    async stop() {
      await Promise.allSettled(staffCalls);
      await queue.drained();
      if (!started) {
        for (const customer of ctx.customers.values()) await customer.stop?.();
        db.close();
        return;
      }
      started = false;
      if (purgeTimer) clearInterval(purgeTimer);
      purgeTimer = undefined;
      await ctx.outbox.stop();
      for (const customer of ctx.customers.values()) await customer.stop?.();
      await ctx.idle.stop();
      await siteEvents?.stop();
      await purging;
      db.close();
    },
  };
  registerContext(chat, ctx);
  try {
    ctx.agent = options.agent?.(chat);
    for (const factory of options.customers ?? []) {
      const customer = factory(chat);
      if (ctx.customers.has(customer.id)) throw new Error(`createChat: two customer channels use the id "${customer.id}"`);
      ctx.customers.set(customer.id, customer);
    }
  } catch (err) {
    db.close();
    throw err;
  }
  return chat;
}
