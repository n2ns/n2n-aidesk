# `@n2ns/chat-eval`

Offline evaluation suite runner for assistants built on `@n2ns/chat-core`: deterministic checks, multi-turn scenarios, LLM-as-a-judge groundedness verification, prompt fingerprinting, latency percentiles, token totals, Markdown and JSON reports, and non-zero CI exit codes on failure.

## Installation

```bash
npm i -D @n2ns/chat-eval @n2ns/chat-core
```

## Usage

```ts
import { checks, createLlmJudge, runEvalSuite } from "@n2ns/chat-eval";

const summary = await runEvalSuite({
  model: llm.model,
  promptFingerprint: [systemPrompt],
  runs: 3,
  parallel: 4,
  judge: createLlmJudge(llm),
  reportDir: "./eval-reports",
  cases: [
    {
      topic: "hours",
      locale: "en",
      input: "What are your opening hours?",
      reference: systemPrompt,
      checks: [checks.mustInclude([/9\s*am/i]), checks.handoff(false), checks.locale()],
    },
    {
      topic: "order",
      locale: "en",
      turns: [
        { input: "I want to subscribe.", checks: [checks.handoff(false)] },
        { input: "Confirm", checks: [checks.toolCall("create_order")] },
      ],
    },
  ],
  runCase: async ({ turn, history }) => {
    // Call your site's assistant with `history` + `turn.input`
    return { text: "...", handoff: false, toolCalls: [], promptTokens: 100, completionTokens: 20 };
  },
});
```

When any case fails, `runEvalSuite` sets `process.exitCode = 1` (override with `setExitCode: false` when embedding in a custom harness). When a `judge` is configured, unsupported claims returned by the judge fail the case by default; pass `failOnUnsupported: false` to record them as flagged without failing. Cases marked `expectsDeclined: true` also fail if the assistant returns an empty reply.

## Testing

Run from the root of the [n2n-chat repository](https://github.com/n2ns/n2n-chat) after `npm ci`:

```bash
npm run build -w packages/chat-core -w packages/chat-eval
npm test -w packages/chat-eval
```

## License

[Apache-2.0](./LICENSE)
