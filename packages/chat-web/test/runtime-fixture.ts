// Test-only compatibility layer: one Chat per test process whose dependencies delegate to a swappable fixture,
// plus the module-style functions the tests call, bound to that Chat.
import { after, type TestContext } from "node:test";
import { createChat } from "@n2ns/chat-core";
import { chatContext } from "@n2ns/chat-core/internal";
import { createRateLimiter } from "@n2ns/chat-core/rate-limit";
import { createStore } from "@n2ns/chat-core/store";
import type { ChatDatabase, ChatRedis } from "@n2ns/chat-core/types";
import { webChannel } from "../dist/index.js";
import { tempDatabase } from "./temp-db.ts";

// the test-only internals of a web channel (not exported by the package)
const WEB_INTERNALS = Symbol.for("n2n-chat.web-internals");

// the swappable dependencies of the test Chat (the database is the Chat's own temporary SQLite file)
export type ChatRuntime = { redis?: any; llm: any; turn: any; handoff: any; channel?: any };
type Runtime = ChatRuntime;

// Each test file runs in a separate process with its own temporary SQLite file. Its sequential tests swap the fixture
// dependencies without replacing the Chat, so in-process state (queues, presence timers) carries over as before.
export const fixture = {} as Runtime;
// tests may pass a logger without warn
type TestLogger = { error(e: unknown): void; warn?(m: string): void };
let logger: TestLogger = console;

const delegate = (key: keyof Runtime) => new Proxy({}, {
  get: (_target, prop) => {
    const value = (fixture[key] as any)?.[prop];
    return typeof value === "function" ? value.bind(fixture[key]) : value;
  },
  has: (_target, prop) => prop in ((fixture[key] as object) ?? {}),
});

const database = tempDatabase();
export const chat = createChat({
  databasePath: database.path,
  redis: delegate("redis") as ChatRedis,
  llm: delegate("llm") as any,
  turn: delegate("turn") as any,
  handoff: delegate("handoff") as any,
  agent: () => delegate("channel") as any,
  customers: [webChannel()],
  logger: { error: (e) => logger.error(e), warn: (m) => logger.warn?.(m) },
});
export const ctx = chatContext(chat);
// the Chat's database, for test setup and assertions
export const db: ChatDatabase = ctx.db;
after(async () => {
  await chat.stop();
  database.remove();
});

// Empties every table, for tests that need a fresh database.
export function resetTables() {
  db.transaction(() => {
    for (const table of ["chat_web_streams", "chat_deliveries", "chat_messages", "chat_sessions"]) db.run(`DELETE FROM ${table}`);
  });
}

// Calls hook before every statement the Chat runs during the test t (a hook that throws fails the statement), and after
// with its result when given. outsideTransaction(fn) runs fn now, or right after the transaction in progress has ended (committed or rolled back),
// as a write of someone else that the transaction did not see.
export function interceptDb(
  t: TestContext,
  hook: (sql: string, params: unknown[]) => void,
  after?: (sql: string, params: unknown[], result: unknown) => void,
) {
  for (const method of ["all", "get", "run"] as const) {
    const original = db[method] as (sql: string, ...params: unknown[]) => unknown;
    t.mock.method(db, method, (sql: string, ...params: unknown[]) => {
      hook(sql, params);
      const result = original.call(db, sql, ...params);
      after?.(sql, params, result);
      return result;
    });
  }
  let depth = 0;
  const afterTransaction: (() => void)[] = [];
  const transaction = db.transaction;
  t.mock.method(db, "transaction", <T>(fn: () => T): T => {
    depth++;
    try {
      return transaction.call(db, fn) as T;
    } finally {
      depth--;
      if (depth === 0) for (const after of afterTransaction.splice(0)) after();
    }
  });
  return {
    outsideTransaction(fn: () => void) {
      if (depth === 0) fn();
      else afterTransaction.push(fn);
    },
  };
}
const web = (ctx.customers.get("web") as any)[WEB_INTERNALS] as { presence: any; routes: any };

// Sends the staff replies waiting in the outbox now.
export async function deliverNow() {
  ctx.outbox.start();
  await ctx.outbox.drained();
  await ctx.outbox.stop();
}

export function useFixture(runtime: Runtime) {
  Object.assign(fixture, runtime);
}

const s = ctx.store;
export const {
  ensureSession, getSession, invalidateDraft, setMode, closeHumanSession, addAgentReply, addAssistantMessageIfAi,
  hasSessionMovedPast, setPendingHandoff, clearExpiredPendingHandoff, claimPendingHandoff, setCustomerContact, setThread,
  addMessage, priorForward, rejectForward, releaseForwardKey, bindForward, confirmForward, listHandoffMessages, listMessages,
  listRecentMessages, listPublicMessages, lastCompletedReply, agentMessagesAfter,
} = s;
export const { publish, subscribe } = ctx.live;
export const { closeHumanMode, forwardToAgent, handoff, recordAgentReply, handoffSummaryMaxMessageId } = ctx.handoffs;
export const { agentReplied, streamClosed, streamOpened, watch } = web.presence;
// the idle handback of the core, then the web presence retries (one sweep, as before the split)
export async function returnIdle() {
  await ctx.idle.returnIdle();
  await web.presence.retryPending();
}
export async function stopPresence() {
  await web.presence.stop();
  await ctx.idle.stop();
}
export async function startPresence(log: typeof logger) {
  logger = log;
  await ctx.idle.start();
  await web.presence.start();
}
export const { runSerially, bumpSessionEpoch, sessionEpoch, pinSessionEpoch } = ctx.queue;
export const { runAiTurn } = ctx.turns;
export const chatRoutes = (app: any, options?: any) => web.routes.chatRoutes(app, options);
export const closeChatStreams = () => web.routes.closeStreams();

export async function purgeChat(purgeDb: ChatDatabase = db, channelPurges: ((db: any) => Promise<void>)[] = []) {
  await createStore(purgeDb, { bumpSessionEpoch: ctx.queue.bumpSessionEpoch, emit: () => {} })
    .purge(365, channelPurges.map((p) => (d: any) => p(d)));
}

// The old module-level limiter: counters in this process shared by every call, Redis passed per call.
let rateStore: ChatRedis | undefined;
const limiter = createRateLimiter({
  get isReady() { return rateStore?.isReady ?? false; },
  withCommandOptions: (o: any) => rateStore!.withCommandOptions(o),
} as ChatRedis);
export function admitChatRequest(request: any, limits: any, options: any, warn: (m: string) => void, store: ChatRedis = fixture.redis, now = Date.now()) {
  rateStore = store;
  return limiter.admit(request, limits, options, warn, now);
}
