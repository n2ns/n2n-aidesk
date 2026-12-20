import type { ToolCallContext, ToolProvider, TurnInput } from "@n2ns/chat-core";
import type { BasicTurnPluginOptions, TurnHints } from "@n2ns/chat-core/helpers";
import { failureReason, UnusableResult } from "./site-settings.js";

// The site tools called around the model in each turn: beforeTurnTool before it, afterTurnTool with its final reply.
// Each answers with a JSON object: {} (go on as usual) or { "reply": "…" } (this reply instead); the hints of the result
// (action, handoff, staffNote, handoffLabel, connecting) are read as for any tool. A call that fails or a result that
// cannot be used throws an error that names the tool and the reason only (never what the site answered).

// What the customer wrote this turn: nothing for a shared location (its words are the channel's own label).
const message = (turn: TurnInput) => (turn.place ? "" : turn.lastContent);

// The context site tools get, as for the model's tool calls.
function contextOf(turn: TurnInput): ToolCallContext {
  const place = turn.place ?? turn.session.shared_location ?? undefined;
  return { sessionId: turn.session.id, channel: turn.session.channel ?? "web", locale: turn.language, ...(place ? { place } : {}) };
}

// The reply the customer saw when they wrote: in the chat window the one it sent back (clientPreviousReply), elsewhere
// the message before theirs in the history when it is the assistant's.
function previousReply(turn: TurnInput): string | undefined {
  if ((turn.session.channel ?? "web") === "web") return turn.clientPreviousReply;
  const before = turn.messages.at(-2);
  return before?.role === "assistant" ? before.content : undefined;
}

// Reads { "reply"?: non-empty string } and nothing else.
function parseReply(text: string): string | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new UnusableResult("the result is not a JSON object");
  // the key is not named: it is the site's text
  if (Object.keys(raw).some((key) => key !== "reply")) throw new UnusableResult("it has a key other than reply");
  const { reply } = raw as { reply?: unknown };
  if (reply === undefined) return undefined;
  if (typeof reply !== "string" || !reply.trim()) throw new UnusableResult("reply must be a non-empty string");
  return reply;
}

async function callHook(provider: ToolProvider, kind: string, tool: string, args: Record<string, unknown>, turn: TurnInput) {
  try {
    const { text, ...hints } = await provider.call(tool, args, contextOf(turn), turn.signal);
    return { reply: parseReply(text), hints: hints as TurnHints };
  } catch (err) {
    throw new Error(`The site's ${kind} tool "${tool}" ${failureReason(err)}`);
  }
}

export function turnHooks(options: { provider: ToolProvider; beforeTurnTool?: string; afterTurnTool?: string }) {
  const { provider, beforeTurnTool, afterTurnTool } = options;
  const hooks: Pick<BasicTurnPluginOptions, "beforeTurn" | "afterTurn"> = {};
  if (beforeTurnTool) {
    hooks.beforeTurn = async (turn) => {
      const shown = previousReply(turn);
      const { reply, hints } = await callHook(provider, "before-turn", beforeTurnTool, {
        message: message(turn),
        ...(shown !== undefined ? { previousReply: shown } : {}),
        ...(turn.previous !== null ? { lastReply: turn.previous } : {}),
      }, turn);
      return reply === undefined ? undefined : { reply, ...hints };
    };
  }
  if (afterTurnTool) {
    hooks.afterTurn = async (turn, final) => {
      const { reply, hints } = await callHook(provider, "after-turn", afterTurnTool, {
        message: message(turn), reply: final.reply, handoff: final.handoff, toolCalls: final.toolCalls,
      }, turn);
      return { ...hints, ...(reply !== undefined ? { reply } : {}) };
    };
  }
  return hooks;
}
