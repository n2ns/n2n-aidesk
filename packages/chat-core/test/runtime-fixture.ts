// Test-only compatibility layer: one Chat per test process whose dependencies delegate to a swappable fixture,
// plus the module-style functions the tests call, bound to that Chat.
import { createChat } from "../dist/chat.js";
import { chatContext } from "../dist/internal.js";
import { createRateLimiter } from "../dist/rate-limit.js";
import { createStore } from "../dist/store.js";
import type { ChatDb, ChatRedis } from "../dist/types.js";

type Runtime = { db: any; redis?: any; llm: any; turn: any; handoff: any; channel?: any };

// Each test file runs in a separate process. Its sequential tests swap the fixture dependencies without
// replacing the Chat, so in-process state (queues, presence timers) carries over as before.
export const fixture = {} as Runtime;
let logger: { error(e: unknown): void; warn(m: string): void } = console;

const db: ChatDb = {
  query: (text: string, values?: unknown[]) => fixture.db.query(text, values),
  connect: () => fixture.db.connect(),
} as ChatDb;
const delegate = (key: keyof Runtime) => new Proxy({}, {
  get: (_target, prop) => {
    const value = (fixture[key] as any)?.[prop];
    return typeof value === "function" ? value.bind(fixture[key]) : value;
  },
  has: (_target, prop) => prop in ((fixture[key] as object) ?? {}),
});

export const chat = createChat({
  db,
  redis: delegate("redis") as ChatRedis,
  llm: delegate("llm") as any,
  turn: delegate("turn") as any,
  handoff: delegate("handoff") as any,
  agent: () => delegate("channel") as any,
  logger: { error: (e) => logger.error(e), warn: (m) => logger.warn(m) },
});
export const ctx = chatContext(chat);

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
export const { agentReplied, returnIdle, streamClosed, streamOpened, watch } = ctx.presence;
export const stopPresence = ctx.presence.stop;
export async function startPresence(log: typeof logger) {
  logger = log;
  await ctx.presence.start();
}
export const { runSerially, bumpSessionEpoch, sessionEpoch, pinSessionEpoch } = ctx.queue;
export const { runAiTurn } = ctx.turns;
export const chatRoutes = (app: any, options?: any) => ctx.web.chatRoutes(app, options);
export const closeChatStreams = () => ctx.web.closeStreams();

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
