import type { JsonReply, JsonRequest, LlmClient, ModelRequest, StreamEvent } from "./types.js";

// The model client of a Chat with at most max requests running at once; requests above it wait their turn, first come
// first served. A stream holds its place until it ends or is closed; a request whose signal aborts while it waits
// leaves the queue.
export function limitModelRequests(llm: LlmClient, max: number): LlmClient {
  let active = 0;
  const waiting: (() => void)[] = [];

  function acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (active < max) {
      active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const start = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const index = waiting.indexOf(start);
        if (index >= 0) waiting.splice(index, 1);
        reject(signal.reason);
      };
      waiting.push(start);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  // the place goes to the next waiting request, or is freed
  function release() {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }

  return {
    get model() {
      return llm.model;
    },

    async stream(request: ModelRequest, signal: AbortSignal): Promise<AsyncGenerator<StreamEvent>> {
      await acquire(signal);
      let inner: AsyncGenerator<StreamEvent>;
      try {
        inner = await llm.stream(request, signal);
      } catch (err) {
        release();
        throw err;
      }
      let released = false;
      const done = () => {
        if (released) return;
        released = true;
        release();
      };
      const generator: AsyncGenerator<StreamEvent> = {
        async next() {
          try {
            const next = await inner.next();
            if (next.done) done();
            return next;
          } catch (err) {
            done();
            throw err;
          }
        },
        async return(value) {
          try {
            return await inner.return(value);
          } finally {
            done();
          }
        },
        async throw(err) {
          try {
            return await inner.throw(err);
          } finally {
            done();
          }
        },
        [Symbol.asyncIterator]() {
          return this;
        },
        async [Symbol.asyncDispose]() {
          await generator.return(undefined);
        },
      };
      return generator;
    },

    async json(request: JsonRequest, signal: AbortSignal): Promise<JsonReply> {
      await acquire(signal);
      try {
        return await llm.json(request, signal);
      } finally {
        release();
      }
    },
  };
}
