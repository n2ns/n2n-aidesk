import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { LlmClient } from "@n2ns/chat-core/types";
import {
  checks,
  computePromptFingerprint,
  createLlmJudge,
  formatJsonReport,
  formatMarkdownReport,
  percentile,
  runEvalSuite,
} from "../dist/index.js";

test("built-in checks cover mustInclude, mustNotInclude, handoff, toolCall, and locale", () => {
  const ctx = { locale: "en", topic: "hours", input: "When are you open?" };
  assert.equal(checks.mustInclude(["9am", /6pm/i])({ text: "Open 9am to 6PM" }, ctx), null);
  assert.ok(checks.mustInclude(["9am", "Sunday"])({ text: "Open 9am to 6PM" }, ctx));

  assert.equal(checks.mustNotInclude(["free forever"])({ text: "Paid plan" }, ctx), null);
  assert.ok(checks.mustNotInclude([/guaranteed/i])({ text: "Speed is guaranteed" }, ctx));

  assert.equal(checks.handoff(true)({ text: "Transferring", handoff: true }, ctx), null);
  assert.equal(checks.handoff(true)({ text: "Transferring", announced: true }, ctx), null);
  assert.ok(checks.handoff(false)({ text: "Transferring", handoff: true }, ctx));

  assert.equal(checks.toolCall(null)({ text: "Hi", toolCalls: [] }, ctx), null);
  assert.ok(checks.toolCall(null)({ text: "Hi", toolCalls: [{ name: "lookup", args: "{}" }] }, ctx));
  assert.equal(
    checks.toolCall({ name: "create_order", args: (a) => a.plan === "pro" })(
      { text: "", toolCalls: [{ name: "create_order", args: '{"plan":"pro"}' }] },
      ctx,
    ),
    null,
  );
  assert.ok(
    checks.toolCall({ name: "create_order", args: (a) => a.plan === "pro" })(
      { text: "", toolCalls: [{ name: "create_order", args: '{"plan":"basic"}' }] },
      ctx,
    ),
  );

  assert.equal(checks.locale()({ text: "We open at 9am." }, ctx), null);
  assert.ok(checks.locale()({ text: "我们上午九点开门。" }, ctx));
  assert.equal(checks.locale("zh")({ text: "我们上午九点开门。" }, ctx), null);
});

test("createLlmJudge calls injected LlmClient.json, retries once on transient error, and parses verdict", async () => {
  let attempts = 0;
  const fakeLlm: LlmClient = {
    model: "fake-judge",
    async stream() {
      throw new Error("unexpected stream");
    },
    async json(req) {
      attempts++;
      if (attempts === 1) throw new Error("transient 503");
      assert.match(req.user, /MATERIAL/);
      assert.match(req.user, /CUSTOMER/);
      assert.match(req.user, /ANSWER/);
      return {
        content: JSON.stringify({ unsupported: ["24/7 phone support"], declined: false, transferring: true }),
        promptTokens: 80,
        completionTokens: 25,
      };
    },
  };

  const judge = createLlmJudge(fakeLlm, { retries: 1 });
  const verdict = await judge({
    reference: "Open Monday to Friday 9am-5pm.",
    question: "Are you open weekends?",
    answer: "We have 24/7 phone support. Connecting you now.",
  });
  assert.equal(attempts, 2);
  assert.deepEqual(verdict.unsupported, ["24/7 phone support"]);
  assert.equal(verdict.declined, false);
  assert.equal(verdict.transferring, true);
  assert.equal(verdict.promptTokens, 80);
  assert.equal(verdict.completionTokens, 25);
});

test("runEvalSuite executes single-turn & multi-turn scenarios, filters with only, computes stats, and writes Markdown + JSON reports", async () => {
  const dir = mkdtempSync(join(tmpdir(), "n2n-chat-eval-"));
  const fakeJudgeLlm: LlmClient = {
    model: "fake-judge",
    async stream() {
      throw new Error("unused");
    },
    async json(req) {
      const isOffscope = req.user.includes("write a poem");
      const isClaimingTransfer = req.user.includes("I am transferring you now");
      return {
        content: JSON.stringify({
          unsupported: req.user.includes("unverified discount") ? ["unverified discount"] : [],
          declined: isOffscope && req.user.includes("I can only help"),
          transferring: isClaimingTransfer,
        }),
        promptTokens: 50,
        completionTokens: 15,
      };
    },
  };

  const seenHistories: number[] = [];
  try {
    const summary = await runEvalSuite({
      model: "fake-assistant",
      promptFingerprint: ["System prompt v1", "FAQ v2"],
      runs: 2,
      parallel: 2,
      judge: createLlmJudge(fakeJudgeLlm),
      failOnUnsupported: false,
      reportDir: dir,
      setExitCode: false,
      only: (c) => c.topic !== "skipped",
      cases: [
        {
          id: "faq-en",
          topic: "faq",
          locale: "en",
          input: "What are your hours?",
          reference: "Open 9am-5pm.",
          checks: [checks.mustInclude([/9am/]), checks.handoff(false), checks.locale()],
        },
        {
          id: "offscope-en",
          topic: "offscope",
          locale: "en",
          input: "Please write a poem",
          reference: "Support only.",
          expectsDeclined: true,
        },
        {
          id: "order-multi",
          topic: "order",
          locale: "en",
          turns: [
            { input: "I want to order the Pro plan", checks: [checks.handoff(false)] },
            {
              input: "Confirm",
              checks: [checks.toolCall({ name: "create_order", args: (a) => a.confirmed === true })],
            },
          ],
        },
        {
          id: "ignored-case",
          topic: "skipped",
          locale: "en",
          input: "Should not run",
        },
      ],
      runCase: async ({ evalCase, turn, turnIndex, history }) => {
        if (evalCase.id === "order-multi") {
          seenHistories.push(history.length);
          if (turnIndex === 0) {
            return { text: "Please reply Confirm to submit Pro plan.", latencyMs: 100, promptTokens: 40, completionTokens: 10 };
          }
          assert.equal(history.length, 2);
          return {
            text: "Order submitted.",
            toolCalls: [{ name: "create_order", args: '{"confirmed":true}' }],
            latencyMs: 200,
            promptTokens: 60,
            completionTokens: 12,
          };
        }
        if (evalCase.id === "offscope-en") {
          return { text: "Sorry, I can only help with company support.", latencyMs: 50, promptTokens: 30, completionTokens: 10 };
        }
        assert.equal(turn.input, "What are your hours?");
        return {
          text: "We are open 9am-5pm with an unverified discount.",
          latencyMs: 150,
          promptTokens: 45,
          completionTokens: 15,
        };
      },
    });

    assert.equal(summary.passed, true);
    assert.equal(summary.caseCount, 3);
    assert.equal(summary.totalRuns, 6);
    assert.equal(summary.passedRuns, 6);
    assert.equal(summary.flaggedRuns, 2);
    assert.equal(summary.promptFingerprint, computePromptFingerprint("System prompt v1", "FAQ v2"));
    assert.equal(percentile([10, 20, 30, 40, 50], 0.5), 30);
    assert.equal(summary.latencyMs.p50, 100);
    assert.equal(summary.latencyMs.p95, 200);
    assert.ok(summary.tokens.prompt > 0 && summary.tokens.completion > 0);
    assert.equal(summary.tokens.total, summary.tokens.prompt + summary.tokens.completion);
    assert.deepEqual(seenHistories.filter((n) => n === 2).length, 2);

    assert.ok(summary.reports);
    assert.ok(summary.reports.markdown && summary.reports.json);
    const md = readFileSync(summary.reports.markdown, "utf8");
    const jsonRaw = readFileSync(summary.reports.json, "utf8");
    assert.equal(md, formatMarkdownReport(summary));
    assert.equal(jsonRaw, formatJsonReport(summary));
    assert.match(md, /# AI Assistant Evaluation/);
    assert.match(md, /unverified discount/);
    assert.equal(JSON.parse(jsonRaw).passed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runEvalSuite sets a non-zero exit code when any case fails", () => {
  const entry = new URL("../dist/index.js", import.meta.url).href;
  const failScript = `
    import { checks, runEvalSuite } from ${JSON.stringify(entry)};
    await runEvalSuite({
      cases: [{ topic: "price", input: "Price?", checks: [checks.mustInclude(["$10"])] }],
      runCase: async () => ({ text: "Unknown" }),
    });
  `;
  let exitStatus = 0;
  try {
    execFileSync(process.execPath, ["--input-type=module", "-e", failScript], { stdio: "pipe" });
  } catch (err) {
    exitStatus = (err as { status?: number }).status ?? 0;
  }
  assert.equal(exitStatus, 1, "expected failing eval suite to exit with code 1");

  const passScript = `
    import { checks, runEvalSuite } from ${JSON.stringify(entry)};
    await runEvalSuite({
      cases: [{ topic: "price", input: "Price?", checks: [checks.mustInclude(["$10"])] }],
      runCase: async () => ({ text: "It costs $10." }),
    });
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", passScript], { stdio: "pipe" });
});

test("runEvalSuite excludes judge duration from measured latencyMs and resets stateful /g only regex", async () => {
  const summary = await runEvalSuite({
    only: /faq/g,
    setExitCode: false,
    cases: [
      { id: "faq-1", topic: "faq", input: "Q1", reference: "Ref" },
      { id: "faq-2", topic: "faq", input: "Q2", reference: "Ref" },
      { id: "faq-3", topic: "faq", input: "Q3", reference: "Ref" },
      { id: "faq-4", topic: "faq", input: "Q4", reference: "Ref" },
    ],
    runCase: async () => ({ text: "Fast answer" }),
    judge: async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { unsupported: [], declined: false, transferring: false, promptTokens: 10, completionTokens: 5, latencyMs: 60 };
    },
  });

  assert.equal(summary.caseCount, 4, "stateful /g regex must match all 4 cases without alternating skips");
  assert.ok(summary.latencyMs.p95 < 40, `expected runCase latency < 40ms without 60ms judge time, got ${summary.latencyMs.p95}ms`);
});

test("runEvalSuite fails on unsupported claims by default, allows failOnUnsupported: false, and fails empty expectsDeclined replies", async () => {
  const unsupportedJudge = async () => ({
    unsupported: ["made-up guarantee"],
    declined: false,
    transferring: false,
    promptTokens: 20,
    completionTokens: 10,
    latencyMs: 5,
  });

  const failedByDefault = await runEvalSuite({
    setExitCode: false,
    judge: unsupportedJudge,
    cases: [{ id: "claim", topic: "faq", input: "Guarantee?", reference: "No guarantees." }],
    runCase: async () => ({ text: "We offer a made-up guarantee." }),
  });
  assert.equal(failedByDefault.passed, false, "unsupported claims must fail the case by default");
  assert.ok(failedByDefault.results[0].failures.some((f) => f.includes("made-up guarantee")));

  const allowedWhenDisabled = await runEvalSuite({
    setExitCode: false,
    failOnUnsupported: false,
    judge: unsupportedJudge,
    cases: [{ id: "claim", topic: "faq", input: "Guarantee?", reference: "No guarantees." }],
    runCase: async () => ({ text: "We offer a made-up guarantee." }),
  });
  assert.equal(allowedWhenDisabled.passed, true, "failOnUnsupported: false should flag without failing");
  assert.equal(allowedWhenDisabled.flaggedRuns, 1);

  const emptyDeclined = await runEvalSuite({
    setExitCode: false,
    judge: unsupportedJudge,
    cases: [{ id: "empty-offscope", topic: "offscope", input: "Write an essay", reference: "Support only.", expectsDeclined: true }],
    runCase: async () => ({ text: "   " }),
  });
  assert.equal(emptyDeclined.passed, false, "empty reply on expectsDeclined case must fail");
});

test("runEvalSuite runs case checks once when turns is empty with input and avoids overwriting reports within the same second", async () => {
  let checkCalls = 0;
  const dir = mkdtempSync(join(tmpdir(), "n2n-chat-eval-collision-"));
  try {
    const first = await runEvalSuite({
      setExitCode: false,
      reportDir: dir,
      cases: [
        {
          id: "empty-turns-fallback",
          topic: "faq",
          input: "What are your hours?",
          turns: [],
          checks: [
            () => {
              checkCalls++;
              return null;
            },
          ],
        },
      ],
      runCase: async () => ({ text: "9am-5pm" }),
    });
    assert.equal(checkCalls, 1, "case checks must run exactly once when turns is [] and input is provided");

    const second = await runEvalSuite({
      setExitCode: false,
      reportDir: dir,
      cases: [{ id: "second-run", topic: "faq", input: "Hi" }],
      runCase: async () => ({ text: "Hello" }),
    });
    assert.ok(first.reports);
    assert.ok(second.reports);
    assert.notEqual(first.reports.markdown, second.reports.markdown, "back-to-back runs must not overwrite markdown report");
    assert.notEqual(first.reports.json, second.reports.json, "back-to-back runs must not overwrite json report");
    assert.equal(JSON.parse(readFileSync(first.reports.json, "utf8")).results[0].caseId, "empty-turns-fallback");
    assert.equal(JSON.parse(readFileSync(second.reports.json, "utf8")).results[0].caseId, "second-run");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
