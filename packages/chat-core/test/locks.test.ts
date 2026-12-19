import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { SessionLockTimeout, withJobLock, withSessionLock } from "../dist/locks.js";

const dbUrl = process.env.CHAT_CORE_TEST_DATABASE_URL;
const quiet = { error: () => {}, warn: () => {} };

async function isFree(pool: pg.Pool, name: string) {
  const client = await pool.connect();
  try {
    const { rows } = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [`n2n-chat:${name}`]);
    if (rows[0].ok) await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`n2n-chat:${name}`]);
    return rows[0].ok as boolean;
  } finally {
    client.release();
  }
}

test("the session lock is released when the work throws, and a timeout frees it and its connection", { skip: !dbUrl }, async () => {
  const pool = new pg.Pool({ connectionString: dbUrl, max: 3 });
  try {
    const id = randomUUID();
    await assert.rejects(withSessionLock(pool, id, 5_000, quiet, async () => {
      assert.equal(await isFree(pool, id), false, "held while the work runs");
      throw new Error("work failed");
    }), /work failed/);
    assert.equal(await isFree(pool, id), true);

    const hang = Promise.withResolvers<void>();
    await assert.rejects(withSessionLock(pool, id, 100, quiet, () => hang.promise), SessionLockTimeout);
    hang.resolve();
    assert.equal(await isFree(pool, id), true, "the destroyed connection gave the lock back");
    assert.equal(pool.totalCount <= 3, true);
  } finally {
    await pool.end();
  }
});

test("a connection whose unlock fails or finds no lock is destroyed instead of returning to the pool", async () => {
  const released: unknown[] = [];
  let unlockFails = true;
  const fakePool = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => ({
      query: async (text: string) => {
        if (text.includes("pg_advisory_unlock")) {
          if (unlockFails) throw new Error("connection lost");
          return { rows: [{ unlocked: false }], rowCount: 1 };
        }
        return { rows: [{ ok: true }], rowCount: 1 };
      },
      release: (destroy?: unknown) => { released.push(destroy); },
    }),
  };
  assert.equal(await withSessionLock(fakePool as any, "s1", 1_000, quiet, async () => "done"), "done");
  unlockFails = false;
  await withSessionLock(fakePool as any, "s1", 1_000, quiet, async () => "done");
  await withJobLock(fakePool as any, "job", quiet, async () => {});
  assert.equal(released.length, 3);
  assert.ok(released.every((r) => r), `every release destroys the connection: ${JSON.stringify(released)}`);
});
