import type { ChatDatabase } from "./db.js";
import type { LiveEvents } from "./events.js";
import type { Handoffs } from "./handoff.js";
import type { IdleHandback } from "./idle.js";
import type { Inbound } from "./inbound.js";
import type { Outbox } from "./outbox.js";
import type { SessionQueue } from "./queue.js";
import type { ChatRateLimiter } from "./rate-limit.js";
import type { ChatStore } from "./store.js";
import type { Turns } from "./turn.js";
import type {
  AgentChannel, ChannelPresence, ChatEventSink, ChatLogger, ChatRedis, CustomerChannel, HandoffPlugin, LlmClient, TurnPlugin,
} from "./types.js";

// Everything one Chat instance holds. Modules receive it instead of reading a global runtime.
export type ChatContext = {
  db: ChatDatabase;
  redis?: ChatRedis;
  llm: LlmClient;
  turn: TurnPlugin;
  handoff: HandoffPlugin;
  agent?: AgentChannel;
  customers: Map<string, CustomerChannel>;
  logger: ChatLogger;
  retentionDays: number;
  emit: ChatEventSink;
  queue: SessionQueue;
  live: LiveEvents;
  store: ChatStore;
  rateLimit: ChatRateLimiter;
  idle: IdleHandback;
  handoffs: Handoffs;
  turns: Turns;
  inbound: Inbound;
  outbox: Outbox;
};

const NO_CAPABILITIES = { presence: false, asksContactBeforeHandoff: false } as const;

// The customer channel that owns a session's channel id, if this chat has it.
export function customerOf(ctx: ChatContext, channel: string | undefined): CustomerChannel | undefined {
  return ctx.customers.get(channel ?? "");
}

// What the core may do for sessions of a channel; a channel this chat does not have gets no capabilities.
export function capabilitiesOf(ctx: ChatContext, channel: string | undefined) {
  return customerOf(ctx, channel)?.capabilities ?? NO_CAPABILITIES;
}

// The presence hooks of a session's channel, when its capabilities ask the core to call them.
export function presenceOf(ctx: ChatContext, channel: string | undefined): ChannelPresence | undefined {
  const customer = customerOf(ctx, channel);
  return customer?.capabilities.presence ? customer.presence : undefined;
}

// The staff desk of a Chat; fails clearly when a site configured none.
export function agentOf(ctx: ChatContext): AgentChannel {
  if (!ctx.agent) throw new Error("This chat has no agent channel (createChat({ agent }))");
  return ctx.agent;
}
