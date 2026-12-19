import type { ChatLogger } from "./types.js";

// Kept for the callers that still mark background work; with one process and SQLite there is no lock to leave.
export function outsideSessionLock<T>(fn: () => T): T {
  return fn();
}

export class SessionLockTimeout extends Error {
  constructor(sessionId: string, ms: number) {
    super(`The work on session ${sessionId} did not finish within ${ms} ms`);
    this.name = "SessionLockTimeout";
  }
}

// Default bound of one background job run (withJobLock).
export const JOB_TIMEOUT_MS = 120_000;

export class JobLockTimeout extends Error {
  constructor(name: string, ms: number) {
    super(`The job ${name} did not finish within ${ms} ms`);
    this.name = "JobLockTimeout";
  }
}

// Runs fn with a time limit: past timeoutMs the AbortSignal passed to fn is aborted and SessionLockTimeout is thrown
// (fn may still be running; its result is no longer wanted).
export async function withSessionLock<T>(
  sessionId: string,
  timeoutMs: number,
  _logger: ChatLogger,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ac = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new SessionLockTimeout(sessionId, timeoutMs);
      ac.abort(err);
      reject(err);
    }, timeoutMs);
  });
  try {
    const run = fn(ac.signal);
    run.catch(() => {}); // after a timeout the work may still fail; its result is no longer wanted
    return await Promise.race([run, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const runningJobs = new WeakMap<object, Set<string>>();

// Runs fn unless the job of this name of the same owner (a Chat's context) is already running; returns false when it
// did not run. Past timeoutMs the AbortSignal passed to fn is aborted and JobLockTimeout is thrown, so a hanging job
// never holds up the next run or a stop() waiting for it.
export async function withJobLock(
  owner: object,
  name: string,
  _logger: ChatLogger,
  fn: (signal: AbortSignal) => Promise<void>,
  timeoutMs: number = JOB_TIMEOUT_MS,
): Promise<boolean> {
  let running = runningJobs.get(owner);
  if (!running) runningJobs.set(owner, (running = new Set()));
  if (running.has(name)) return false;
  running.add(name);
  const ac = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new JobLockTimeout(name, timeoutMs);
      ac.abort(err);
      reject(err);
    }, timeoutMs);
  });
  try {
    const run = fn(ac.signal);
    run.catch(() => {}); // after a timeout the job may still fail; its result is no longer wanted
    await Promise.race([run, timeout]);
    return true;
  } finally {
    clearTimeout(timer);
    running.delete(name);
  }
}
