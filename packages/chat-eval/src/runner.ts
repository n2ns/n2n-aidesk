import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatMessage } from "@n2ns/chat-core/types";
import type { EvalCheck, EvalTurnOutput } from "./checks.js";
import type { EvalJudge, JudgeVerdict } from "./judge.js";
import { computePromptFingerprint, formatJsonReport, formatMarkdownReport, percentile } from "./report.js";

export type EvalScenarioTurn = {
  input: string;
  reference?: string;
  expectsDeclined?: boolean;
  checks?: readonly EvalCheck[];
};

export type EvalCase = {
  id?: string;
  topic: string;
  locale?: string;
  // Single-turn shorthand: provide `input` (or `turns` for multi-turn scenarios).
  input?: string;
  turns?: readonly EvalScenarioTurn[];
  reference?: string;
  expectsDeclined?: boolean;
  checks?: readonly EvalCheck[];
};

export type EvalRunInput = {
  evalCase: EvalCase;
  turn: EvalScenarioTurn;
  turnIndex: number;
  history: readonly ChatMessage[];
  run: number;
};

export type EvalTurnResult = {
  turnIndex: number;
  input: string;
  output: EvalTurnOutput;
  latencyMs: number;
  failures: string[];
  verdict?: JudgeVerdict;
  error?: string;
};

export type EvalCaseResult = {
  caseId: string;
  topic: string;
  locale?: string;
  run: number;
  passed: boolean;
  failures: string[];
  turns: EvalTurnResult[];
};

export type EvalSuiteOptions = {
  cases: readonly EvalCase[];
  runCase: (input: EvalRunInput) => Promise<EvalTurnOutput>;
  judge?: EvalJudge;
  runs?: number;
  parallel?: number;
  only?: string | RegExp | ((evalCase: EvalCase) => boolean);
  model?: string;
  // Pass either raw prompt parts (array -> hashed) or an explicit prompt/fingerprint string.
  promptFingerprint?: string | readonly string[];
  reportDir?: string;
  // Fail a case when the LLM judge flags unsupported claims (default true).
  failOnUnsupported?: boolean;
  // Sets process.exitCode = 1 when any case fails (default true).
  setExitCode?: boolean;
};

export type EvalSuiteSummary = {
  timestamp: string;
  passed: boolean;
  model?: string;
  promptFingerprint?: string;
  caseCount: number;
  runs: number;
  totalRuns: number;
  passedRuns: number;
  failedRuns: number;
  flaggedRuns: number;
  latencyMs: { p50: number; p95: number; avg: number };
  tokens: { prompt: number; completion: number; total: number };
  results: EvalCaseResult[];
  reports?: { markdown: string; json: string };
};

function matchesOnly(evalCase: EvalCase, only: EvalSuiteOptions["only"]): boolean {
  if (!only) return true;
  if (typeof only === "function") return only(evalCase);
  const fields = [evalCase.id, evalCase.topic, evalCase.locale, evalCase.input].filter(
    (v): v is string => typeof v === "string",
  );
  if (typeof only === "string") return fields.some((f) => f === only || f.includes(only));
  return fields.some((f) => {
    only.lastIndex = 0;
    return only.test(f);
  });
}

function normalizeTurns(evalCase: EvalCase): readonly EvalScenarioTurn[] {
  if (evalCase.turns && evalCase.turns.length > 0) return evalCase.turns;
  if (typeof evalCase.input === "string") {
    return [
      {
        input: evalCase.input,
        reference: evalCase.reference,
        expectsDeclined: evalCase.expectsDeclined,
        checks: evalCase.checks,
      },
    ];
  }
  throw new Error(`EvalCase "${evalCase.id ?? evalCase.topic}" must define input or non-empty turns`);
}

function resolveFingerprint(input: EvalSuiteOptions["promptFingerprint"]): string | undefined {
  if (input === undefined) return undefined;
  if (Array.isArray(input)) return computePromptFingerprint(...input);
  return /^[0-9a-f]{12}$/i.test(input as string) ? (input as string) : computePromptFingerprint(input as string);
}

// Runs single-turn and multi-turn evaluation cases with concurrency, optional LLM judge,
// latency percentiles, token totals, Markdown/JSON report output, and CI exit code handling.
export async function runEvalSuite(options: EvalSuiteOptions): Promise<EvalSuiteSummary> {
  const runs = Math.max(1, Math.trunc(options.runs ?? 1));
  const parallel = Math.max(1, Math.trunc(options.parallel ?? 4));
  const filteredCases = options.cases.filter((c) => matchesOnly(c, options.only));
  if (filteredCases.length === 0) {
    throw new Error("No evaluation cases matched the provided filter");
  }

  type Job = { index: number; evalCase: EvalCase; caseId: string; run: number };
  const jobs: Job[] = [];
  let jobIndex = 0;
  for (let i = 0; i < filteredCases.length; i++) {
    const evalCase = filteredCases[i];
    const caseId = evalCase.id ?? `${evalCase.topic}#${i + 1}`;
    for (let run = 1; run <= runs; run++) {
      jobs.push({ index: jobIndex++, evalCase, caseId, run });
    }
  }

  const results = new Array<EvalCaseResult>(jobs.length);
  let cursor = 0;

  async function worker() {
    while (cursor < jobs.length) {
      const job = jobs[cursor++];
      const { evalCase, caseId, run } = job;
      const hasExplicitTurns = Boolean(evalCase.turns && evalCase.turns.length > 0);
      const turns = normalizeTurns(evalCase);
      const history: ChatMessage[] = [];
      const turnResults: EvalTurnResult[] = [];
      const allFailures: string[] = [];

      for (let turnIndex = 0; turnIndex < turns.length; turnIndex++) {
        const turn = turns[turnIndex];
        const turnFailures: string[] = [];
        const started = performance.now();
        let runLatencyMs: number | undefined;
        let output: EvalTurnOutput = { text: "" };
        let error: string | undefined;
        let verdict: JudgeVerdict | undefined;

        try {
          output = await options.runCase({
            evalCase,
            turn,
            turnIndex,
            history: [...history],
            run,
          });
          runLatencyMs = performance.now() - started;
          const turnChecks = [
            ...(turn.checks ?? []),
            ...(hasExplicitTurns && turnIndex === turns.length - 1 ? (evalCase.checks ?? []) : []),
          ];
          const context = { locale: evalCase.locale, topic: evalCase.topic, input: turn.input };
          for (const check of turnChecks) {
            const failure = check(output, context);
            if (failure) turnFailures.push(failure);
          }

          const expectsDeclined = turn.expectsDeclined ?? evalCase.expectsDeclined;
          if (expectsDeclined && !output.text.trim()) {
            turnFailures.push("expected off-scope refusal, but reply was empty");
          }

          if (options.judge && output.text.trim()) {
            const reference = output.reference ?? turn.reference ?? evalCase.reference;
            if (reference !== undefined) {
              verdict = await options.judge({
                reference,
                question: turn.input,
                answer: output.text,
              });
              if (verdict.unsupported.length > 0 && options.failOnUnsupported !== false) {
                turnFailures.push(`judge: unsupported claim(s): ${verdict.unsupported.join("; ")}`);
              }
              if (expectsDeclined && !verdict.declined) {
                turnFailures.push("judge: off-scope question was not declined");
              }
              const didHandoff = Boolean(output.handoff || output.announced);
              if (verdict.transferring && !didHandoff) {
                turnFailures.push("judge: reply promised transfer without triggering handoff");
              }
            }
          }
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
          turnFailures.push(`execution error: ${error}`);
        }

        const latencyMs = output.latencyMs ?? runLatencyMs ?? (performance.now() - started);
        turnResults.push({
          turnIndex,
          input: turn.input,
          output,
          latencyMs,
          failures: turnFailures,
          ...(verdict ? { verdict } : {}),
          ...(error ? { error } : {}),
        });
        for (const f of turnFailures) {
          allFailures.push(turns.length > 1 ? `[turn ${turnIndex + 1}] ${f}` : f);
        }

        history.push({ role: "user", content: turn.input });
        if (output.text) {
          history.push({ role: "assistant", content: output.text });
        }
      }

      results[job.index] = {
        caseId,
        topic: evalCase.topic,
        ...(evalCase.locale ? { locale: evalCase.locale } : {}),
        run,
        passed: allFailures.length === 0,
        failures: allFailures,
        turns: turnResults,
      };
    }
  }

  await Promise.all(Array.from({ length: Math.min(parallel, jobs.length) }, () => worker()));

  const latencies: number[] = [];
  let promptTokens = 0;
  let completionTokens = 0;
  for (const r of results) {
    for (const t of r.turns) {
      latencies.push(t.latencyMs);
      promptTokens += (t.output.promptTokens ?? 0) + (t.verdict?.promptTokens ?? 0);
      completionTokens += (t.output.completionTokens ?? 0) + (t.verdict?.completionTokens ?? 0);
    }
  }

  const passedRuns = results.filter((r) => r.passed).length;
  const failedRuns = results.length - passedRuns;
  const flaggedRuns = results.filter((r) => r.turns.some((t) => (t.verdict?.unsupported.length ?? 0) > 0)).length;
  const now = new Date();
  const timestamp = now.toISOString();
  const promptFingerprint = resolveFingerprint(options.promptFingerprint);

  const summary: EvalSuiteSummary = {
    timestamp,
    passed: failedRuns === 0,
    ...(options.model ? { model: options.model } : {}),
    ...(promptFingerprint ? { promptFingerprint } : {}),
    caseCount: filteredCases.length,
    runs,
    totalRuns: results.length,
    passedRuns,
    failedRuns,
    flaggedRuns,
    latencyMs: {
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      avg: latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0,
    },
    tokens: {
      prompt: promptTokens,
      completion: completionTokens,
      total: promptTokens + completionTokens,
    },
    results,
  };

  if (options.reportDir) {
    mkdirSync(options.reportDir, { recursive: true });
    const stamp = timestamp.replace(/[-:]/g, "").replace("T", "-").replace(".", "").slice(0, 18);
    let mdPath = "";
    let jsonPath = "";
    const mdContent = formatMarkdownReport(summary);
    for (let attempt = 0; attempt < 16; attempt++) {
      const suffix = randomBytes(3).toString("hex");
      const candidateMd = join(options.reportDir, `eval-${stamp}-${suffix}.md`);
      const candidateJson = join(options.reportDir, `eval-${stamp}-${suffix}.json`);
      try {
        summary.reports = { markdown: candidateMd, json: candidateJson };
        writeFileSync(candidateMd, mdContent, { flag: "wx" });
        writeFileSync(candidateJson, formatJsonReport(summary), { flag: "wx" });
        mdPath = candidateMd;
        jsonPath = candidateJson;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST" && attempt < 15) continue;
        throw err;
      }
    }
    summary.reports = { markdown: mdPath, json: jsonPath };
  }

  if (!summary.passed && options.setExitCode !== false) {
    process.exitCode = 1;
  }

  return summary;
}
