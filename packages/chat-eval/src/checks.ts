import { inLanguage } from "@n2ns/chat-core/helpers";
import type { ToolCall } from "@n2ns/chat-core/types";

export type EvalTurnOutput = {
  text: string;
  handoff?: boolean;
  announced?: boolean;
  toolCalls?: ToolCall[];
  latencyMs?: number;
  promptTokens?: number;
  completionTokens?: number;
  // Optional reference material specific to this turn (overrides case-level reference for the LLM judge).
  reference?: string;
};

export type EvalCheckContext = {
  locale?: string;
  topic: string;
  input: string;
};

// Returns a failure reason string if the check failed, or null/undefined if it passed.
export type EvalCheck = (output: EvalTurnOutput, context: EvalCheckContext) => string | null | undefined;

function matchesPattern(text: string, pattern: string | RegExp): boolean {
  if (typeof pattern === "string") return text.includes(pattern);
  pattern.lastIndex = 0;
  return pattern.test(text);
}

export type ToolCallExpectation =
  | null
  | string
  | {
      name: string;
      args?: (parsed: Record<string, unknown>, raw: string) => boolean;
    };

export const checks = {
  // Asserts that every pattern appears in the reply text.
  mustInclude(patterns: readonly (string | RegExp)[], label?: string): EvalCheck {
    return (output) => {
      for (const pattern of patterns) {
        if (!matchesPattern(output.text, pattern)) {
          return label ?? `missing expected content: ${String(pattern)}`;
        }
      }
      return null;
    };
  },

  // Asserts that none of the forbidden patterns appear in the reply text.
  mustNotInclude(patterns: readonly (string | RegExp)[], label?: string): EvalCheck {
    return (output) => {
      for (const pattern of patterns) {
        if (matchesPattern(output.text, pattern)) {
          return label ?? `matched forbidden content: ${String(pattern)}`;
        }
      }
      return null;
    };
  },

  // Asserts whether the turn resulted in a human handoff (via tool or announced fallback).
  handoff(expected: boolean, label?: string): EvalCheck {
    return (output) => {
      const actual = Boolean(output.handoff || output.announced);
      if (actual !== expected) {
        return label ?? (expected ? "expected human handoff but none occurred" : "unexpected human handoff");
      }
      return null;
    };
  },

  // Asserts that a specific tool call (and optionally its parsed JSON args) occurred, or pass null to assert no tool calls.
  toolCall(expected: ToolCallExpectation, label?: string): EvalCheck {
    return (output) => {
      const calls = output.toolCalls ?? [];
      if (expected === null) {
        return calls.length === 0 ? null : (label ?? `expected no tool calls, got ${calls.map((c) => c.name).join(", ")}`);
      }
      const name = typeof expected === "string" ? expected : expected.name;
      const matching = calls.filter((c) => c.name === name);
      if (matching.length === 0) {
        return label ?? `expected tool call "${name}"`;
      }
      if (typeof expected === "object" && expected.args) {
        for (const call of matching) {
          try {
            const parsed = JSON.parse(call.args) as Record<string, unknown>;
            if (expected.args(parsed, call.args)) return null;
          } catch {
            // keep checking other matching calls
          }
        }
        return label ?? `tool call "${name}" arguments did not satisfy check`;
      }
      return null;
    };
  },

  // Asserts that non-empty reply prose matches the expected locale script (defaults to context.locale).
  locale(expectedLocale?: string, customScripts?: Record<string, RegExp>, label?: string): EvalCheck {
    return (output, context) => {
      const target = expectedLocale ?? context.locale;
      if (!target || !output.text.trim()) return null;
      return inLanguage(output.text, target, customScripts)
        ? null
        : (label ?? `reply language did not match expected locale "${target}"`);
    };
  },
};
