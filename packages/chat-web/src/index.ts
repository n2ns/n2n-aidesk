import type { Chat, CustomerChannel } from "@n2ns/chat-core";
import { chatContext } from "@n2ns/chat-core/internal";
import { createWebPresence, type WebPresence } from "./presence.js";
import { createWebRoutes, type WebRoutes, type WebRoutesOptions } from "./routes.js";

export type WebChannelOptions = WebRoutesOptions;

// For this package's tests only: the presence and routes objects behind a web channel, under
// Symbol.for("n2n-chat.web-internals"). Not exported and not part of the channel's type.
const WEB_INTERNALS = Symbol.for("n2n-chat.web-internals");

// The web customer channel: POST /chat, POST /chat/handoff, GET /chat/:sessionId/messages and the SSE stream
// GET /chat/:sessionId/events (protocol: docs/protocol.md), plus "customer left / is back / is not there" notices
// for handed-over web conversations. Sessions are stored with channel "web".
export function webChannel(options: WebChannelOptions = {}) {
  return (chat: Chat): CustomerChannel => {
    const ctx = chatContext(chat);
    const id = "web";
    const presence = createWebPresence(ctx, id);
    const routes = createWebRoutes(chat, ctx, presence, id);
    const internals: { presence: WebPresence; routes: WebRoutes } = { presence, routes };
    const channel: CustomerChannel = {
      id,
      capabilities: { presence: true, asksContactBeforeHandoff: true },
      // the message is already stored: tell the open chat windows of every process, which read it from the database
      // (the others get it when they reconnect); a failed NOTIFY leaves the row pending, so the outbox retries
      deliver: async (target, message) => {
        await ctx.live.notify(target.sessionId, { type: "message", id: message.id });
      },
      presence: { handedOver: presence.watch, agentReplied: presence.agentReplied, handedBack: presence.handedBack },
      routes: (app) => routes.chatRoutes(app, options),
      start: () => presence.start(),
      stop: async () => {
        routes.closeStreams();
        await presence.stop();
      },
    };
    return Object.assign(channel, { [WEB_INTERNALS]: internals });
  };
}
