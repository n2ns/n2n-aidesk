import type { LlmClient } from "@n2ns/chat-core/types";

export type JudgeInput = {
  reference: string;
  question: string;
  answer: string;
  signal?: AbortSignal;
};

export type JudgeVerdict = {
  unsupported: string[];
  declined: boolean;
  transferring: boolean;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
};

export type EvalJudge = (input: JudgeInput) => Promise<JudgeVerdict>;

export type LlmJudgeOptions = {
  systemPrompt?: string;
  maxTokens?: number;
  timeoutMs?: number;
  retries?: number;
};

const DEFAULT_JUDGE_SYSTEM = `You check one answer of a customer service assistant against the material the assistant was given. Reply with JSON only: {"unsupported": string[], "declined": boolean, "transferring": boolean}.
"unsupported": every statement in the answer that states a factual claim about the organization (services, prices, policies, guarantees, contact details, timelines, what happens next) and has no basis in the material. Quote each unsupported claim in the answer's language. Exclude greetings, offers to help, clarifying questions, and statements of what the assistant cannot do or does not know. Return an empty array when everything has a basis.
"declined": true when the answer refuses an off-scope request and explains it can only help with the organization's services.
"transferring": true when the answer tells the customer they are being connected or transferred to a human right now; false for offers or conditional statements.`;

// Creates an LLM-based groundedness judge powered by an injected LlmClient.
export function createLlmJudge(llm: LlmClient, options: LlmJudgeOptions = {}): EvalJudge {
  const system = options.systemPrompt ?? DEFAULT_JUDGE_SYSTEM;
  const maxTokens = options.maxTokens ?? 700;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const retries = Math.max(0, options.retries ?? 1);

  async function evaluateOnce(input: JudgeInput): Promise<JudgeVerdict> {
    const start = performance.now();
    const signal = input.signal ?? new AbortController().signal;
    const reply = await llm.json(
      {
        system,
        user: `MATERIAL\n${input.reference}\n\nCUSTOMER\n${input.question}\n\nANSWER\n${input.answer}`,
        maxTokens,
        timeoutMs,
      },
      signal,
    );
    const parsed = JSON.parse(reply.content) as {
      unsupported?: unknown;
      declined?: unknown;
      transferring?: unknown;
    };
    return {
      unsupported: Array.isArray(parsed.unsupported) ? parsed.unsupported.map(String) : [],
      declined: parsed.declined === true,
      transferring: parsed.transferring === true,
      promptTokens: reply.promptTokens,
      completionTokens: reply.completionTokens,
      latencyMs: performance.now() - start,
    };
  }

  return async (input: JudgeInput): Promise<JudgeVerdict> => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await evaluateOnce(input);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  };
}
