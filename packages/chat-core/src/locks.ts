import { AsyncLocalStorage } from "node:async_hooks";
import type { ChatDb, ChatDbClient, ChatLogger } from "./types.js";

// While a session lock is held, every query of the work it guards runs on the locking connection (autocommit), so the
// writes are visible to other processes at once and a failure keeps what was already stored.
const sessionClient = new AsyncLocalStorage<{ client: ChatDbClient; db: ChatDb }>();

export class SessionLockTimeout extends Error {
  constructor(sessionId: string, ms: number) {
    super(`The work on session ${sessionId} did not finish within ${ms} ms`);
    this.name = "SessionLockTimeout";
  }
}

// The database of a Chat: the locking connection inside a session's serialized work, the pool everywhere else.
export function routedDb(pool: ChatDb): ChatDb {
  return {
    query: ((text: string, values?: unknown[]) => {
      const held = sessionClient.getStore();
      return held && held.db === pool ? held.client.query(text, values) : pool.query(text, values);
    }) as ChatDb["query"],
    connect: () => pool.connect(),
  };
}

const lockKey = (name: string) => `n2n-chat:${name}`;

// Runs fn holding pg_advisory_lock on a connection of its own. The lock is released in finally; when unlocking fails
// (or reports no lock) the connection is destroyed so it never returns to the pool holding the lock. Past timeoutMs the
// connection is destroyed, which also ends a wait for the lock, and SessionLockTimeout is thrown.
export async function withSessionLock<T>(
  pool: ChatDb,
  sessionId: string,
  timeoutMs: number,
  logger: ChatLogger,
  fn: () => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let destroyed = false;
  const destroy = (reason: unknown) => {
    if (destroyed) return;
    destroyed = true;
    try {
      client.release(reason instanceof Error ? reason : true);
    } catch (err) {
      logger.error(err);
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new SessionLockTimeout(sessionId, timeoutMs);
      destroy(err);
      reject(err);
    }, timeoutMs);
  });
  let locked = false;
  try {
    const run = (async () => {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [lockKey(sessionId)]);
      locked = true;
      return sessionClient.run({ client, db: pool }, fn);
    })();
    run.catch(() => {}); // after a timeout the work may still fail; its result is no longer wanted
    return await Promise.race([run, timeout]);
  } finally {
    clearTimeout(timer);
    if (!destroyed) {
      if (!locked) {
        client.release();
      } else {
        try {
          const { rows } = await client.query<{ unlocked: boolean }>(
            "SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked",
            [lockKey(sessionId)],
          );
          if (rows[0]?.unlocked === true) client.release();
          else destroy(new Error(`Session lock of ${sessionId} was not held at unlock`));
        } catch (err) {
          logger.error(err);
          destroy(err);
        }
      }
    }
  }
}

// Runs fn only when no other process runs the job of this name (pg_try_advisory_lock); returns false when it did not.
export async function withJobLock(pool: ChatDb, name: string, logger: ChatLogger, fn: () => Promise<void>): Promise<boolean> {
  const client = await pool.connect();
  let ok = false;
  try {
    const { rows } = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [lockKey(name)]);
    ok = rows[0]?.ok === true;
    if (ok) await fn();
    return ok;
  } finally {
    if (!ok) client.release();
    else {
      try {
        const { rows } = await client.query<{ unlocked: boolean }>("SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked", [lockKey(name)]);
        if (rows[0]?.unlocked === true) client.release();
        else client.release(true);
      } catch (err) {
        logger.error(err);
        client.release(true);
      }
    }
  }
}
