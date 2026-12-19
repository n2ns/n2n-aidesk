import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import pg from "pg";
import { routedDb, SessionLockTimeout, withJobLock, withSessionLock } from "../dist/locks.js";
import { migrate } from "../dist/migrate.js";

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

test("H3: checked-out lock and migrate clients handle client error events by logging and destroying", async () => {
  const errors: unknown[] = [];
  const logger = { error: (e: unknown) => { errors.push(e); }, warn: () => {} };
  const makeClient = () => {
    const emitter = new EventEmitter();
    const released: unknown[] = [];
    const client = Object.assign(emitter, {
      query: async (text: string) => {
        if (text.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }], rowCount: 1 };
        if (text.includes("pg_try_advisory_lock")) return { rows: [{ ok: true }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
      release: (destroy?: unknown) => { released.push(destroy); },
    });
    return { client, released };
  };

  // withSessionLock
  {
    const { client, released } = makeClient();
    const pool = { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => client };
    await withSessionLock(pool as any, "s-err", 1_000, logger, async () => {
      client.emit("error", new Error("pg disconnect during session lock"));
    });
    assert.ok(errors.some((e) => String(e).includes("pg disconnect during session lock")), "error should be logged");
    assert.ok(released.some((r) => Boolean(r)), "client should be destroyed on error");
    assert.equal(client.listenerCount("error"), 0, "error listener cleaned up");
  }

  // withJobLock
  {
    const { client, released } = makeClient();
    const pool = { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => client };
    await withJobLock(pool as any, "j-err", logger, async () => {
      client.emit("error", new Error("pg disconnect during job lock"));
    });
    assert.ok(errors.some((e) => String(e).includes("pg disconnect during job lock")), "error should be logged");
    assert.ok(released.some((r) => Boolean(r)), "client should be destroyed on error");
    assert.equal(client.listenerCount("error"), 0, "error listener cleaned up");
  }

  // migrate
  {
    const { client, released } = makeClient();
    const origQuery = client.query;
    client.query = async (text: string) => {
      if (text.includes("n2n_chat_migrations")) {
        client.emit("error", new Error("pg disconnect during migrate"));
      }
      return origQuery(text);
    };
    const pool = { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => client };
    await migrate(pool as any, [], logger).catch(() => {});
    assert.ok(errors.some((e) => String(e).includes("pg disconnect during migrate")), "error should be logged");
    assert.ok(released.some((r) => Boolean(r)), "client should be destroyed on error");
  }
});

test("H4: withSessionLock bounds pool.connect(), aborts fn signal on timeout, and rejects late routed queries", { timeout: 2_000 }, async () => {
  // 1. pool.connect() wait is bounded by timeoutMs, and a late client is released cleanly
  const lateRelease: unknown[] = [];
  const connectGate = Promise.withResolvers<any>();
  const hangingPool = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: () => connectGate.promise,
  };
  const started = Date.now();
  await assert.rejects(
    withSessionLock(hangingPool as any, "s-connect", 60, quiet, async () => "never"),
    SessionLockTimeout,
  );
  assert.ok(Date.now() - started < 500, "pool.connect() must not hang past timeoutMs");
  connectGate.resolve({
    query: async () => ({ rows: [], rowCount: 0 }),
    release: (d?: unknown) => { lateRelease.push(d); },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(lateRelease.length, 1, "late connection must be released instead of leaked");

  // 2. timeout aborts the AbortSignal passed to fn and rejects any new routedDb query from timed-out fn
  let capturedSignal: AbortSignal | undefined;
  let queryCallsAfterDestroy = 0;
  let destroyed = false;
  const fakePool = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => ({
      query: async () => {
        if (destroyed) queryCallsAfterDestroy++;
        return { rows: [], rowCount: 0 };
      },
      release: (d?: unknown) => { if (d) destroyed = true; },
    }),
  };
  const db = routedDb(fakePool as any);
  const proceedAfterTimeout = Promise.withResolvers<void>();
  let lateQueryErr: unknown;
  const workDone = Promise.withResolvers<void>();
  await assert.rejects(
    (withSessionLock as any)(fakePool, "s-abort", 50, quiet, async (signal?: AbortSignal) => {
      capturedSignal = signal;
      await proceedAfterTimeout.promise;
      try {
        await db.query("SELECT 1");
      } catch (err) {
        lateQueryErr = err;
      } finally {
        workDone.resolve();
      }
    }),
    SessionLockTimeout,
  );
  assert.ok(capturedSignal?.aborted, "signal passed to fn must abort on timeout");
  proceedAfterTimeout.resolve();
  await workDone.promise;
  assert.ok(lateQueryErr instanceof Error, "new routedDb query after timeout must reject");
  assert.equal(queryCallsAfterDestroy, 0, "destroyed client must not receive new queries");
});

test("L4: migrate rolls back a failing SQL file without recording it while keeping earlier applied files", { skip: !dbUrl }, async () => {
  const schema = `mig_rb_${randomUUID().replace(/-/g, "")}`;
  const dir = await mkdtemp(join(tmpdir(), "n2n-chat-mig-"));
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  try {
    await writeFile(join(dir, "0001_ok.sql"), "CREATE TABLE ok_tbl (id int PRIMARY KEY);");
    await writeFile(
      join(dir, "0002_fail.sql"),
      "CREATE TABLE half_tbl (id int PRIMARY KEY);\nTHIS IS INVALID SQL;",
    );
    await assert.rejects(
      migrate(pool, [{ package: "test-pkg", dir: pathToFileURL(dir + "/") }], quiet),
      /Migration test-pkg\/0002_fail\.sql failed/,
    );
    const { rows: applied } = await pool.query<{ name: string }>("SELECT name FROM n2n_chat_migrations WHERE package = 'test-pkg' ORDER BY name");
    assert.deepEqual(applied.map((r) => r.name), ["0001_ok.sql"]);
    const { rows: [tables] } = await pool.query<{ ok: boolean; half: boolean }>(
      "SELECT to_regclass('ok_tbl') IS NOT NULL AS ok, to_regclass('half_tbl') IS NOT NULL AS half",
    );
    assert.deepEqual(tables, { ok: true, half: false }, "failed migration must roll back its DDL");
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("createChatDb: queries and transactions of host code inside held session locks use the locking connection", { skip: !dbUrl, timeout: 10_000 }, async () => {
  const { createChatDb } = await import("../dist/index.js");
  const pool = new pg.Pool({ connectionString: dbUrl, max: 2 });
  const db = createChatDb(pool);
  try {
    const work = async (sessionId: string, holding: Promise<unknown>, ready: () => void) =>
      withSessionLock(db, sessionId, 3_000, quiet, async () => {
        ready();
        await holding; // both locks are held at once: the pool has no free connection
        const { rows } = await db.query<{ n: number }>("SELECT 1 AS n");
        const client = await db.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT 2");
          await client.query("COMMIT");
        } finally {
          client.release();
        }
        return rows[0].n;
      });
    const a = Promise.withResolvers<void>();
    const b = Promise.withResolvers<void>();
    const both = Promise.all([a.promise, b.promise]);
    const results = await Promise.all([work(randomUUID(), both, a.resolve), work(randomUUID(), both, b.resolve)]);
    assert.deepEqual(results, [1, 1]);
    assert.equal(pool.totalCount, 2);
    // outside a lock it is the pool
    const outside = await db.connect();
    outside.release();
    assert.equal((await db.query<{ n: number }>("SELECT 3 AS n")).rows[0].n, 3);
  } finally {
    await pool.end();
  }
});

test("a hanging unlock destroys the connection instead of holding the caller", { timeout: 5_000 }, async () => {
  const released: unknown[] = [];
  const fakePool = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => ({
      query: (text: string) => text.includes("pg_advisory_unlock")
        ? new Promise(() => {})
        : Promise.resolve({ rows: [{ ok: true }], rowCount: 1 }),
      release: (destroy?: unknown) => { released.push(destroy); },
    }),
  };
  const started = Date.now();
  assert.equal(await withSessionLock(fakePool as any, "s-unlock", 100, quiet, async () => "done"), "done");
  assert.ok(Date.now() - started < 2_000, "the unlock is bounded");
  assert.equal(released.length, 1);
  assert.ok(released[0], "the connection is destroyed, which releases the lock");
});

test("a job that runs past its timeout is aborted and its lock connection destroyed", { timeout: 5_000 }, async () => {
  const released: unknown[] = [];
  const fakePool = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => ({
      query: async () => ({ rows: [{ ok: true, unlocked: true }], rowCount: 1 }),
      release: (destroy?: unknown) => { released.push(destroy); },
    }),
  };
  let signal: AbortSignal | undefined;
  const started = Date.now();
  await assert.rejects(
    (withJobLock as any)(fakePool, "hanging-job", quiet, (s: AbortSignal) => { signal = s; return new Promise(() => {}); }, 100),
    /did not finish within 100 ms/,
  );
  assert.ok(Date.now() - started < 2_000);
  assert.ok(signal?.aborted, "the job's signal is aborted");
  assert.equal(released.length, 1);
  assert.ok(released[0], "the connection is destroyed, which releases the job lock");
});

test("two instances migrating at once apply each file exactly once", { skip: !dbUrl }, async () => {
  const schema = `mig_cc_${randomUUID().replace(/-/g, "")}`;
  const dir = await mkdtemp(join(tmpdir(), "n2n-chat-mig-cc-"));
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pools = [0, 1].map(() => new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` }));
  try {
    // without IF NOT EXISTS: a second application would fail, and the counter shows each run
    await writeFile(join(dir, "0001_a.sql"), "CREATE TABLE runs (name text); INSERT INTO runs VALUES ('0001'); SELECT pg_sleep(0.2);");
    await writeFile(join(dir, "0002_b.sql"), "CREATE TABLE b_tbl (id int); INSERT INTO runs VALUES ('0002');");
    const sets = [{ package: "cc-pkg", dir: pathToFileURL(dir + "/") }];
    const [first, second] = await Promise.all(pools.map((pool) => migrate(pool, sets, quiet)));
    assert.deepEqual([...first, ...second].sort(), ["cc-pkg/0001_a.sql", "cc-pkg/0002_b.sql"]);
    const { rows } = await pools[0].query<{ name: string }>("SELECT name FROM runs ORDER BY name");
    assert.deepEqual(rows.map((r) => r.name), ["0001", "0002"]);
    const { rows: recorded } = await pools[0].query<{ n: number }>("SELECT count(*)::int AS n FROM n2n_chat_migrations WHERE package = 'cc-pkg'");
    assert.equal(recorded[0].n, 2);
  } finally {
    for (const pool of pools) await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  }
});
