import { AsyncLocalStorage } from "node:async_hooks";
import type { ChatDb, ChatDbClient, ChatLogger } from "./types.js";

type SessionStore = { client: ChatDbClient; db: ChatDb; active: boolean; signal: AbortSignal };

// While a session lock is held, every query of the work it guards runs on the locking connection (autocommit), so the
// writes are visible to other processes at once and a failure keeps what was already stored.
const sessionClient = new AsyncLocalStorage<SessionStore>();
const rawPools = new WeakMap<ChatDb, ChatDb>();

type EventfulClient = ChatDbClient & {
  on?(event: string, fn: (...args: any[]) => void): void;
  off?(event: string, fn: (...args: any[]) => void): void;
  removeListener?(event: string, fn: (...args: any[]) => void): void;
};

export function unwrapDb(db: ChatDb): ChatDb {
  return rawPools.get(db) ?? db;
}

// Runs fn detached from any held session lock, so background work (outbox, NOTIFY, timers, event sinks) always uses
// the pool and never touches a locking connection that is about to unlock or be released.
export function outsideSessionLock<T>(fn: () => T): T {
  return sessionClient.exit(fn);
}

export class SessionLockTimeout extends Error {
  constructor(sessionId: string, ms: number) {
    super(`The work on session ${sessionId} did not finish within ${ms} ms`);
    this.name = "SessionLockTimeout";
  }
}

// The database of a Chat: the locking connection inside a session's serialized work, the pool everywhere else.
// connect() inside held work hands out the locking connection too (its release() does nothing), so a transaction
// of host or plugin code runs there instead of waiting for a second pool connection.
export function routedDb(pool: ChatDb): ChatDb {
  const raw = unwrapDb(pool);
  const heldClient = (): SessionStore | undefined => {
    const held = sessionClient.getStore();
    return held && held.db === raw ? held : undefined;
  };
  const onHeld = (held: SessionStore, text: string, values?: unknown[]) => {
    if (!held.active || held.signal.aborted) {
      return Promise.reject(held.signal.reason ?? new Error("The session lock is no longer held"));
    }
    return held.client.query(text, values);
  };
  const proxy: ChatDb = {
    query: ((text: string, values?: unknown[]) => {
      const held = heldClient();
      return held ? onHeld(held, text, values) : raw.query(text, values);
    }) as ChatDb["query"],
    connect: async () => {
      const held = heldClient();
      if (!held) return raw.connect();
      if (!held.active || held.signal.aborted) throw held.signal.reason ?? new Error("The session lock is no longer held");
      return {
        query: ((text: string, values?: unknown[]) => onHeld(held, text, values)) as ChatDb["query"],
        release() {},
      };
    },
  };
  rawPools.set(proxy, raw);
  return proxy;
}

// The database to give createChat() and to use in host and plugin code: inside a session's serialized work its
// queries and connect() run on the connection holding the session lock, elsewhere it is the pool.
export function createChatDb(pool: ChatDb): ChatDb {
  return routedDb(pool);
}

const lockKey = (name: string) => `n2n-chat:${name}`;

export function removeClientListener(client: EventfulClient, event: string, fn: (...args: any[]) => void) {
  if (typeof client.off === "function") client.off(event, fn);
  else if (typeof client.removeListener === "function") client.removeListener(event, fn);
}

// Longest wait for pg_advisory_unlock; past it the connection is destroyed, which releases the lock.
const UNLOCK_TIMEOUT_MS = 10_000;
// Default bound of one background job run (withJobLock).
export const JOB_TIMEOUT_MS = 120_000;

export class JobLockTimeout extends Error {
  constructor(name: string, ms: number) {
    super(`The job ${name} did not finish within ${ms} ms`);
    this.name = "JobLockTimeout";
  }
}

// Unlocks key on client and releases the connection; a failed, empty or slow unlock destroys it instead.
async function unlockAndRelease(
  client: ChatDbClient,
  key: string,
  ms: number,
  logger: ChatLogger,
  detachAndRelease: (destroy?: boolean | Error) => void,
) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const { rows } = await Promise.race([
      client.query<{ unlocked: boolean }>("SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked", [key]),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Unlocking ${key} did not finish within ${ms} ms`)), ms);
      }),
    ]);
    if (rows[0]?.unlocked === true) detachAndRelease();
    else detachAndRelease(new Error(`The lock ${key} was not held at unlock`));
  } catch (err) {
    logger.error(err);
    detachAndRelease(err instanceof Error ? err : true);
  } finally {
    clearTimeout(timer);
  }
}

// Runs fn holding pg_advisory_lock on a connection of its own. The lock is released in finally; when unlocking fails
// (or reports no lock) the connection is destroyed so it never returns to the pool holding the lock. Past timeoutMs
// (including waiting for pool.connect()) the connection is destroyed, the AbortSignal passed to fn is aborted, and
// SessionLockTimeout is thrown.
export async function withSessionLock<T>(
  pool: ChatDb,
  sessionId: string,
  timeoutMs: number,
  logger: ChatLogger,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const raw = unwrapDb(pool);
  const ac = new AbortController();
  let client: EventfulClient | undefined;
  let store: SessionStore | undefined;
  let released = false;
  let timedOut = false;

  const detachAndRelease = (destroy?: boolean | Error) => {
    if (released || !client) return;
    released = true;
    if (store) store.active = false;
    removeClientListener(client, "error", onClientError);
    try {
      client.release(destroy);
    } catch (err) {
      logger.error(err);
    }
  };

  const onClientError = (err: unknown) => {
    logger.error(err);
    if (!ac.signal.aborted) ac.abort(err instanceof Error ? err : new Error(String(err)));
    detachAndRelease(err instanceof Error ? err : true);
  };

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new SessionLockTimeout(sessionId, timeoutMs);
      if (!ac.signal.aborted) ac.abort(err);
      detachAndRelease(err);
      reject(err);
    }, timeoutMs);
  });

  let locked = false;
  try {
    const run = (async () => {
      const next = await raw.connect() as EventfulClient;
      if (timedOut) {
        try {
          next.release();
        } catch (err) {
          logger.error(err);
        }
        throw ac.signal.reason ?? new SessionLockTimeout(sessionId, timeoutMs);
      }
      client = next;
      next.on?.("error", onClientError);
      await next.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [lockKey(sessionId)]);
      locked = true;
      if (released || ac.signal.aborted) {
        throw ac.signal.reason ?? new SessionLockTimeout(sessionId, timeoutMs);
      }
      store = { client: next, db: raw, active: true, signal: ac.signal };
      return sessionClient.run(store, () => fn(ac.signal));
    })();
    run.catch(() => {}); // after a timeout the work may still fail; its result is no longer wanted
    return await Promise.race([run, timeout]);
  } finally {
    clearTimeout(timer);
    if (store) store.active = false;
    if (client && !released) {
      if (!locked) {
        detachAndRelease();
      } else {
        await unlockAndRelease(client, lockKey(sessionId), Math.min(timeoutMs, UNLOCK_TIMEOUT_MS), logger, detachAndRelease);
      }
    }
  }
}

// Runs fn only when no other process runs the job of this name (pg_try_advisory_lock); returns false when it did not.
// Past timeoutMs (including waiting for pool.connect()) the AbortSignal passed to fn is aborted, the connection is
// destroyed (which releases the lock) and JobLockTimeout is thrown, so a hanging job never holds up the other
// processes or a stop() waiting for it.
export async function withJobLock(
  pool: ChatDb,
  name: string,
  logger: ChatLogger,
  fn: (signal: AbortSignal) => Promise<void>,
  timeoutMs: number = JOB_TIMEOUT_MS,
): Promise<boolean> {
  const raw = unwrapDb(pool);
  const ac = new AbortController();
  let client: EventfulClient | undefined;
  let store: SessionStore | undefined;
  let released = false;
  let timedOut = false;
  let ok = false;

  const detachAndRelease = (destroy?: boolean | Error) => {
    if (released || !client) return;
    released = true;
    if (store) store.active = false;
    removeClientListener(client, "error", onClientError);
    try {
      client.release(destroy);
    } catch (err) {
      logger.error(err);
    }
  };

  const onClientError = (err: unknown) => {
    logger.error(err);
    if (!ac.signal.aborted) ac.abort(err instanceof Error ? err : new Error(String(err)));
    detachAndRelease(err instanceof Error ? err : true);
  };

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new JobLockTimeout(name, timeoutMs);
      if (!ac.signal.aborted) ac.abort(err);
      detachAndRelease(err);
      reject(err);
    }, timeoutMs);
  });

  try {
    const run = (async () => {
      const next = await raw.connect() as EventfulClient;
      if (timedOut) {
        try {
          next.release();
        } catch (err) {
          logger.error(err);
        }
        throw ac.signal.reason ?? new JobLockTimeout(name, timeoutMs);
      }
      client = next;
      next.on?.("error", onClientError);
      const { rows } = await next.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [lockKey(name)]);
      ok = rows[0]?.ok === true;
      if (!ok) return false;
      if (released || ac.signal.aborted) throw ac.signal.reason ?? new JobLockTimeout(name, timeoutMs);
      store = { client: next, db: raw, active: true, signal: ac.signal };
      await sessionClient.run(store, () => fn(ac.signal));
      return true;
    })();
    run.catch(() => {}); // after a timeout the job may still fail; its result is no longer wanted
    return await Promise.race([run, timeout]);
  } finally {
    clearTimeout(timer);
    if (store) store.active = false;
    if (client && !released) {
      if (!ok) detachAndRelease();
      else await unlockAndRelease(client, lockKey(name), Math.min(timeoutMs, UNLOCK_TIMEOUT_MS), logger, detachAndRelease);
    }
  }
}
