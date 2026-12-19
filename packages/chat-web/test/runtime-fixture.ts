// Test-only compatibility layer: one Chat per test process whose dependencies delegate to a swappable fixture,
// plus the module-style functions the tests call, bound to that Chat.
import { createChat } from "@n2ns/chat-core";
import { chatContext } from "@n2ns/chat-core/internal";
import { createRateLimiter } from "@n2ns/chat-core/rate-limit";
import { createStore } from "@n2ns/chat-core/store";
import type { ChatDb, ChatRedis } from "@n2ns/chat-core/types";
import { webChannel } from "../dist/index.js";

// the test-only internals of a web channel (not exported by the package)
const WEB_INTERNALS = Symbol.for("n2n-chat.web-internals");

// the swappable dependencies of the test Chat
export type ChatRuntime = { db: any; redis?: any; llm: any; turn: any; handoff: any; channel?: any };
type Runtime = ChatRuntime;

// Each test file runs in a separate process. Its sequential tests swap the fixture dependencies without
// replacing the Chat, so in-process state (queues, presence timers) carries over as before.
export const fixture = {} as Runtime;
// tests may pass a logger without warn
type TestLogger = { error(e: unknown): void; warn?(m: string): void };
let logger: TestLogger = console;

const db: ChatDb = {
  query: (text: string, values?: unknown[]) => fixture.db.query(text, values),
  connect: () => connectTo(fixture.db),
} as ChatDb;
const delegate = (key: keyof Runtime) => new Proxy({}, {
  get: (_target, prop) => {
    const value = (fixture[key] as any)?.[prop];
    return typeof value === "function" ? value.bind(fixture[key]) : value;
  },
  has: (_target, prop) => prop in ((fixture[key] as object) ?? {}),
});

// Fake databases of the unit tests have no connect(): hand out a client that runs on them and holds no real lock.
function connectTo(target: any) {
  if (typeof target?.connect === "function") return target.connect();
  return Promise.resolve({
    query: async (text: string, values?: unknown[]) =>
      /pg_(try_)?advisory_(un)?lock/.test(text) ? { rows: [{ ok: true, unlocked: true }], rowCount: 1 } : target.query(text, values),
    release() {},
  });
}

export const chat = createChat({
  db,
  redis: delegate("redis") as ChatRedis,
  llm: delegate("llm") as any,
  turn: delegate("turn") as any,
  handoff: delegate("handoff") as any,
  agent: () => delegate("channel") as any,
  customers: [webChannel()],
  logger: { error: (e) => logger.error(e), warn: (m) => logger.warn?.(m) },
});
export const ctx = chatContext(chat);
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

export async function purgeChat(purgeDb: Pick<ChatDb, "query"> = db, channelPurges: ((db: any) => Promise<void>)[] = []) {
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
