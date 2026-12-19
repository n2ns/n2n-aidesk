import type { ChatContext } from "./context.js";

// For n2n-chat channel packages only: the internals of a Chat instance. Not a public API.
const contexts = new WeakMap<object, ChatContext>();

export function registerContext(chat: object, ctx: ChatContext) {
  contexts.set(chat, ctx);
}

export function chatContext(chat: object): ChatContext {
  const ctx = contexts.get(chat);
  if (!ctx) throw new Error("Not a Chat created by createChat()");
  return ctx;
}

export type { ChatContext };
export { agentOf, capabilitiesOf, customerOf, presenceOf } from "./context.js";
export { JobLockTimeout, outsideSessionLock, SessionLockTimeout, withJobLock, withSessionLock } from "./locks.js";
export { sessionFromRow, type SessionRow } from "./store.js";
