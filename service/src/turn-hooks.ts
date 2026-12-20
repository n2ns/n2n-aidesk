import type { ToolCallContext, ToolProvider, TurnInput } from "@n2ns/aidesk-core";
import type { BasicTurnPluginOptions, TurnHints } from "@n2ns/aidesk-core/helpers";
import { failureReason, UnusableResult } from "./site-settings.js";

// The site tools called around the model in each turn: beforeTurnTool before it, afterTurnTool with its final reply.
// Each answers with a JSON object: {} (go on as usual) or { "reply": "…" } (this reply instead), and the before-turn tool
// may add { "language": "<a configured locale>" } (the turn's language from then on); the hints of the result
// (action, handoff, staffNote, handoffLabel, connecting) are read as for any tool. A call that fails or a result that
// cannot be used throws an error that names the tool and the reason only (never what the site answered).

// What the customer wrote this turn: nothing for a shared location (its words are the channel's own label).
const message = (turn: TurnInput) => (turn.place ? "" : turn.lastContent);

// The context site tools get, as for the model's tool calls.
function contextOf(turn: TurnInput): ToolCallContext {
  const place = turn.placeCleared ? undefined : turn.place ?? turn.session.shared_location ?? undefined;
  return { sessionId: turn.session.id, channel: turn.session.channel ?? "web", locale: turn.language, ...(place ? { place } : {}) };
}

// The reply the customer saw when they wrote: in the chat window the one it sent back (clientPreviousReply), elsewhere
// the message before theirs in the history when it is the assistant's.
function previousReply(turn: TurnInput): string | undefined {
  if ((turn.session.channel ?? "web") === "web") return turn.clientPreviousReply;
  const before = turn.messages.at(-2);
  return before?.role === "assistant" ? before.content : undefined;
}

// The site's language for a hook: in the chat window the page's language; elsewhere, before the model the conversation's
// language before this message, and with the final reply the turn's language as it ended.
function siteLocale(turn: TurnInput, stage: "before" | "after"): string {
  if ((turn.session.channel ?? "web") === "web") return turn.siteLocale;
  return stage === "before" ? turn.sessionLocale ?? turn.siteLocale : turn.language;
}

// The conversation the model gets, without this turn's message.
const history = (turn: TurnInput) => turn.messages.slice(0, -1).map(({ role, content }) => ({ role, content }));

// Reads { "reply"?: non-empty string, "language"?: one of languages (when languages is given) } and nothing else.
function parseResult(text: string, languages?: readonly string[]): { reply?: string; language?: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new UnusableResult("the result is not a JSON object");
  const keys = languages ? ["reply", "language"] : ["reply"];
  // the key is not named: it is the site's text
  if (Object.keys(raw).some((key) => !keys.includes(key))) throw new UnusableResult(`it has a key other than ${keys.join(" and ")}`);
  const { reply, language } = raw as { reply?: unknown; language?: unknown };
  if (reply !== undefined && (typeof reply !== "string" || !reply.trim())) throw new UnusableResult("reply must be a non-empty string");
  if (language !== undefined && (typeof language !== "string" || !languages?.includes(language))) {
    throw new UnusableResult("language must be one of the configured languages");
  }
  return { ...(reply !== undefined ? { reply: reply as string } : {}), ...(language !== undefined ? { language: language as string } : {}) };
}

async function callHook(provider: ToolProvider, kind: string, tool: string, args: Record<string, unknown>, turn: TurnInput, languages?: readonly string[]) {
  try {
    const { text, ...hints } = await provider.call(tool, args, contextOf(turn), turn.signal);
    return { ...parseResult(text, languages), hints: hints as TurnHints };
  } catch (err) {
    throw new Error(`The site's ${kind} tool "${tool}" ${failureReason(err)}`);
  }
}

// locales: the configured languages, the ones the before-turn tool may give
export function turnHooks(options: { provider: ToolProvider; locales: readonly string[]; beforeTurnTool?: string; afterTurnTool?: string }) {
  const { provider, locales, beforeTurnTool, afterTurnTool } = options;
  const hooks: Pick<BasicTurnPluginOptions, "beforeTurn" | "afterTurn"> = {};
  if (beforeTurnTool) {
    hooks.beforeTurn = async (turn) => {
      const shown = previousReply(turn);
      const { reply, language, hints } = await callHook(provider, "before-turn", beforeTurnTool, {
        message: message(turn),
        ...(shown !== undefined ? { previousReply: shown } : {}),
        ...(turn.previous !== null ? { lastReply: turn.previous } : {}),
        siteLocale: siteLocale(turn, "before"),
        history: history(turn),
      }, turn, locales);
      return {
        ...(language !== undefined ? { language } : {}),
        // Forgetting a place is independent of who answers the turn.
        ...(reply !== undefined ? { reply, ...hints } : hints.clearPlace ? { clearPlace: true } : {}),
      };
    };
  }
  if (afterTurnTool) {
    hooks.afterTurn = async (turn, final) => {
      const { reply, hints } = await callHook(provider, "after-turn", afterTurnTool, {
        message: message(turn), reply: final.reply, handoff: final.handoff, toolCalls: final.toolCalls,
        siteLocale: siteLocale(turn, "after"), history: history(turn),
      }, turn);
      return { ...hints, ...(reply !== undefined ? { reply } : {}) };
    };
  }
  return hooks;
}
