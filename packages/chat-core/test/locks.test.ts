import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionLockTimeout, withJobLock, withSessionLock } from "../dist/locks.js";

const quiet = { error: () => {}, warn: () => {} };

test("a session's work that runs past its timeout is aborted and rejects with SessionLockTimeout", { timeout: 2_000 }, async () => {
  let signal: AbortSignal | undefined;
  const hang = Promise.withResolvers<void>();
  await assert.rejects(withSessionLock("s1", 50, quiet, (s) => { signal = s; return hang.promise; }), SessionLockTimeout);
  assert.ok(signal?.aborted, "the signal passed to the work is aborted");
  hang.resolve();
  assert.equal(await withSessionLock("s1", 1_000, quiet, async () => "done"), "done");
  await assert.rejects(withSessionLock("s1", 1_000, quiet, async () => { throw new Error("work failed"); }), /work failed/);
});

test("a job runs once at a time per owner, and one past its timeout is aborted", { timeout: 5_000 }, async () => {
  const owner = {};
  const gate = Promise.withResolvers<void>();
  const first = withJobLock(owner, "job", quiet, () => gate.promise);
  assert.equal(await withJobLock(owner, "job", quiet, async () => {}), false, "the same job of the same owner does not run twice");
  assert.equal(await withJobLock({}, "job", quiet, async () => {}), true, "another owner's job runs");
  gate.resolve();
  assert.equal(await first, true);

  let signal: AbortSignal | undefined;
  const started = Date.now();
  await assert.rejects(
    withJobLock(owner, "hanging-job", quiet, (s) => { signal = s; return new Promise(() => {}); }, 100),
    /did not finish within 100 ms/,
  );
  assert.ok(Date.now() - started < 2_000);
  assert.ok(signal?.aborted, "the job's signal is aborted");
  assert.equal(await withJobLock(owner, "hanging-job", quiet, async () => {}), true, "a timed-out job does not block the next run");
});
