// Thrown when work runs past its time limit (see withTimeLimit).
export class TimeLimitExceeded extends Error {
  constructor(what: string, ms: number) {
    super(`${what} did not finish within ${ms} ms`);
    this.name = "TimeLimitExceeded";
  }
}

// Default bound of one background job run.
export const JOB_TIMEOUT_MS = 120_000;

// Runs fn with a time limit: past ms the AbortSignal passed to fn is aborted and TimeLimitExceeded is thrown
// (fn may still be running; its result is no longer wanted). what names the work in the error message.
export async function withTimeLimit<T>(what: string, ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new TimeLimitExceeded(what, ms);
      ac.abort(err);
      reject(err);
    }, ms);
  });
  try {
    const run = fn(ac.signal);
    run.catch(() => {}); // after a timeout the work may still fail; its result is no longer wanted
    return await Promise.race([run, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
