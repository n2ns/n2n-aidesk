import assert from "node:assert/strict";
import { test } from "node:test";
import { TimeLimitExceeded, withTimeLimit } from "../dist/time-limit.js";

test("work that runs past its time limit is aborted and rejects with TimeLimitExceeded", { timeout: 2_000 }, async () => {
  let signal: AbortSignal | undefined;
  const hang = Promise.withResolvers<void>();
  await assert.rejects(withTimeLimit("The work on session s1", 50, (s) => { signal = s; return hang.promise; }), (err) => {
    assert.ok(err instanceof TimeLimitExceeded);
    assert.match((err as Error).message, /The work on session s1 did not finish within 50 ms/);
    return true;
  });
  assert.ok(signal?.aborted, "the signal passed to the work is aborted");
  hang.resolve();
  assert.equal(await withTimeLimit("s1", 1_000, async () => "done"), "done");
  await assert.rejects(withTimeLimit("s1", 1_000, async () => { throw new Error("work failed"); }), /work failed/);
});
