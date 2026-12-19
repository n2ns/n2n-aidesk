import { createHash } from "node:crypto";
import type { EvalCaseResult, EvalSuiteSummary } from "./runner.js";

// Computes a 12-character SHA-256 fingerprint across one or more prompt/reference strings.
export function computePromptFingerprint(...parts: string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

// Computes the nearest-rank percentile (fraction in (0, 1]) over a list of numbers.
export function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1));
  return sorted[idx];
}

function pct(n: number, of: number): string {
  return `${n}/${of} (${of ? Math.round((n / of) * 100) : 0}%)`;
}

function quote(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

function escapeCell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

export function formatMarkdownReport(summary: EvalSuiteSummary): string {
  const topics = [...new Set(summary.results.map((r) => r.topic))];
  const locales = [...new Set(summary.results.map((r) => r.locale).filter((l): l is string => Boolean(l)))];
  const failedResults = summary.results.filter((r) => !r.passed);
  const flaggedResults = summary.results.filter((r) => r.turns.some((t) => (t.verdict?.unsupported.length ?? 0) > 0));
  const failureCounts = new Map<string, number>();
  for (const r of summary.results) {
    for (const reason of r.failures) {
      failureCounts.set(reason, (failureCounts.get(reason) ?? 0) + 1);
    }
  }

  const lines: string[] = [
    `# AI Assistant Evaluation (${summary.timestamp})`,
    "",
    `- Status: ${summary.passed ? "PASS" : "FAIL"}`,
    ...(summary.model ? [`- Model: ${summary.model}`] : []),
    ...(summary.promptFingerprint ? [`- Prompt fingerprint: \`${summary.promptFingerprint}\``] : []),
    `- Runs: ${summary.caseCount} case(s) x ${summary.runs} run(s) = ${summary.totalRuns} total (${pct(summary.passedRuns, summary.totalRuns)} passed)`,
    `- Latency (ms): p50 ${summary.latencyMs.p50.toFixed(1)} / p95 ${summary.latencyMs.p95.toFixed(1)} (avg ${summary.latencyMs.avg.toFixed(1)})`,
    `- Tokens: prompt ${summary.tokens.prompt}, completion ${summary.tokens.completion}, total ${summary.tokens.total}`,
    `- Judge flagged unsupported claims: ${pct(flaggedResults.length, summary.totalRuns)}`,
    "",
    "## By Topic",
    "",
    "| Topic | Passed | Flagged |",
    "| --- | --- | ---: |",
    ...topics.map((topic) => {
      const subset = summary.results.filter((r) => r.topic === topic);
      const ok = subset.filter((r) => r.passed).length;
      const flagged = subset.filter((r) => r.turns.some((t) => (t.verdict?.unsupported.length ?? 0) > 0)).length;
      return `| ${escapeCell(topic)} | ${pct(ok, subset.length)} | ${flagged} |`;
    }),
  ];

  if (locales.length > 0) {
    lines.push(
      "",
      "## By Locale",
      "",
      "| Locale | Passed | Flagged |",
      "| --- | --- | ---: |",
      ...locales.map((locale) => {
        const subset = summary.results.filter((r) => r.locale === locale);
        const ok = subset.filter((r) => r.passed).length;
        const flagged = subset.filter((r) => r.turns.some((t) => (t.verdict?.unsupported.length ?? 0) > 0)).length;
        return `| ${escapeCell(locale)} | ${pct(ok, subset.length)} | ${flagged} |`;
      }),
    );
  }

  lines.push("", "## Failure Summary", "");
  if (failureCounts.size === 0) {
    lines.push("None.");
  } else {
    lines.push("| Failure | Count |", "| --- | ---: |");
    for (const [reason, count] of failureCounts) {
      lines.push(`| ${escapeCell(reason)} | ${count} |`);
    }
  }

  lines.push("", "## Failed Cases", "");
  if (failedResults.length === 0) {
    lines.push("None.");
  } else {
    for (const r of failedResults) {
      lines.push(...formatResultSection(r));
    }
  }

  lines.push("", "## Judge Flagged Claims", "");
  if (flaggedResults.length === 0) {
    lines.push("None.");
  } else {
    for (const r of flaggedResults) {
      lines.push(`### ${r.caseId} (run ${r.run})`, "");
      for (const turn of r.turns) {
        if (!turn.verdict?.unsupported.length) continue;
        for (const claim of turn.verdict.unsupported) {
          lines.push(`- [turn ${turn.turnIndex + 1}] ${claim}`);
        }
        lines.push("", quote(turn.output.text || "(empty)"), "");
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

function formatResultSection(r: EvalCaseResult): string[] {
  const header = `### ${r.caseId}${r.locale ? ` [${r.locale}]` : ""} (run ${r.run})`;
  const out = [header, "", `Failures: ${r.failures.join("; ")}`, ""];
  for (const turn of r.turns) {
    out.push(`**Turn ${turn.turnIndex + 1} input:** ${turn.input}`, "");
    out.push(quote(turn.output.text || "(empty)"), "");
  }
  return out;
}

export function formatJsonReport(summary: EvalSuiteSummary): string {
  return `${JSON.stringify(summary, null, 2)}\n`;
}
