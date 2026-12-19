import type { LiveEvents } from "./events.js";
import type { Handoffs } from "./handoff.js";
import type { Presence } from "./presence.js";
import type { SessionQueue } from "./queue.js";
import type { ChatRateLimiter } from "./rate-limit.js";
import type { ChatStore } from "./store.js";
import type { Turns } from "./turn.js";
import type { WebRoutes } from "./routes.js";
import type {
  AgentChannel, ChatDb, ChatEventSink, ChatLogger, ChatRedis, HandoffPlugin, LlmClient, TurnPlugin,
} from "./types.js";

// Everything one Chat instance holds. Modules receive it instead of reading a global runtime.
export type ChatContext = {
  db: ChatDb;
  redis?: ChatRedis;
  llm: LlmClient;
  turn: TurnPlugin;
  handoff: HandoffPlugin;
  agent?: AgentChannel;
  logger: ChatLogger;
  retentionDays: number;
  emit: ChatEventSink;
  queue: SessionQueue;
  live: LiveEvents;
  store: ChatStore;
  rateLimit: ChatRateLimiter;
  presence: Presence;
  handoffs: Handoffs;
  turns: Turns;
  web: WebRoutes;
};

// The staff desk of a Chat; fails clearly when a site configured none.
export function agentOf(ctx: ChatContext): AgentChannel {
  if (!ctx.agent) throw new Error("This chat has no agent channel (createChat({ agent }))");
  return ctx.agent;
}
